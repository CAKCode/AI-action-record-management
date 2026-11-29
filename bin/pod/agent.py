"""Local PTY and process supervision inside one Session Pod."""
import asyncio
import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import signal
import shutil
import tempfile
import struct
import subprocess
import sys
import termios

MAX_FRAME = 1024 * 1024 * 2


async def receive(reader):
    size = int.from_bytes(await reader.readexactly(4), "big")
    if not 1 <= size <= MAX_FRAME:
        raise ValueError("Invalid session frame")
    data = await reader.readexactly(size)
    return data[:1], data[1:]


async def send(writer, tag, data=b""):
    writer.write(struct.pack("!I", len(data) + 1) + tag + data)
    await writer.drain()


def identity(pid):
    if not isinstance(pid, int) or pid < 2:
        return None
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()
    except (FileNotFoundError, ProcessLookupError):
        return None
    return {"pid": pid, "state": fields[0], "processGroupId": int(fields[2]),
            "sessionId": int(fields[3]), "startTicks": fields[19]}


def process_action(req):
    pid = req["pid"]
    current = identity(pid)
    if req["op"] == "inspect":
        return current
    ticks = str(req.get("startTicks", ""))
    if not ticks.isdigit() or pid < 2:
        return False
    if current and current["state"] != "Z":
        active = (current["processGroupId"] == current["sessionId"] == pid and current["startTicks"] == ticks)
    else:
        active = any(m and m["state"] != "Z" and m["sessionId"] == m["processGroupId"] == pid
                     for m in (identity(int(p.name)) for p in Path("/proc").iterdir() if p.name.isdigit()))
    if active and req["op"] == "signal":
        try:
            os.killpg(pid, {"SIGTERM": signal.SIGTERM, "SIGKILL": signal.SIGKILL}[req["signal"]])
        except ProcessLookupError:
            return False
    return active


def set_size(fd, data):
    rows, cols = struct.unpack("!HH", data)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


async def io_ready(fd, write=False):
    loop = asyncio.get_running_loop()
    ready = loop.create_future()
    add = loop.add_writer if write else loop.add_reader
    remove = loop.remove_writer if write else loop.remove_reader
    add(fd, lambda: None if ready.done() else ready.set_result(None))
    try:
        await ready
    finally:
        remove(fd)


async def run_cli(reader, writer, req):
    # Install the selected daemon package into this Session only, inside its Pod.
    def prepare_daemon():
        home = Path(req["env"]["CODEX_HOME"])
        for name in ("auth.json", "config.toml"):
            source = Path("/run/connect2cli-config") / name
            if source.is_file():
                with tempfile.NamedTemporaryFile(dir=home, delete=False) as tmp:
                    try:
                        with source.open("rb") as src:
                            shutil.copyfileobj(src, tmp)
                        tmp.flush()
                        os.replace(tmp.name, home / name)
                    finally:
                        Path(tmp.name).unlink(missing_ok=True)
            else:
                (home / name).unlink(missing_ok=True)
        cli = Path(req["program"])
        version = json.loads((cli.parent / "codex-package.json").read_text())["version"]
        manifest = Path(req["env"]["CODEX_HOME"]) / "packages/app-server-daemon/current/codex-package.json"
        if manifest.is_file() and json.loads(manifest.read_text()).get("version") == version:
            return
        env = {**os.environ, **req["env"]}
        if manifest.is_file():
            subprocess.run([cli, "app-server", "daemon", "stop"], env=env, check=True,
                           stdout=subprocess.DEVNULL, timeout=30)
        package_dir = manifest.parent.parent
        package_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        # The immutable release is mounted read-only at the same path in every new Pod.
        pending = package_dir / ".pending-current"
        pending.unlink(missing_ok=True)
        pending.symlink_to(cli.parent)
        pending.replace(package_dir / "current")
    await asyncio.to_thread(prepare_daemon)
    # The close-on-exec pipe distinguishes a started native CLI from a PTY
    # launcher that printed an error and exited.
    started, confirm = os.pipe2(os.O_CLOEXEC)
    pid, fd = pty.fork()
    if pid == 0:
        os.close(started)
        try:
            os.chdir(req["cwd"])
            os.execve(req["program"], [req["program"], *req["args"]], {**os.environ, **req["env"]})
        except BaseException as exc:
            os.write(confirm, b"failed")
            os.write(2, f"Codex startup failed: {exc}\n".encode())
        os._exit(126)
    os.close(confirm)
    try:
        exec_failed = await asyncio.to_thread(os.read, started, 16)
    finally:
        os.close(started)
    os.set_blocking(fd, False)
    set_size(fd, struct.pack("!HH", *req["size"]))

    async def output():
        while True:
            await io_ready(fd)
            try:
                chunk = os.read(fd, 32768)
            except BlockingIOError:
                continue
            except OSError as exc:
                if exc.errno == errno.EIO:
                    return
                raise
            if not chunk:
                return
            await send(writer, b"O", chunk)

    async def control():
        while True:
            tag, data = await receive(reader)
            if tag == b"W":
                set_size(fd, data)
            elif tag == b"S":
                os.killpg(pid, {"TERM": signal.SIGTERM, "INT": signal.SIGINT, "HUP": signal.SIGHUP}[data.decode()])
            elif tag == b"I":
                while data:
                    await io_ready(fd, write=True)
                    try:
                        data = data[os.write(fd, data):]
                    except BlockingIOError:
                        pass
            else:
                raise ValueError("Invalid terminal control")
    stream = asyncio.create_task(output())
    input_task = asyncio.create_task(control())
    child = asyncio.create_task(asyncio.to_thread(os.waitpid, pid, 0))
    try:
        if req.get("confirmExec") and not exec_failed:
            await send(writer, b"A")
        done, _ = await asyncio.wait([input_task, child, stream], return_when=asyncio.FIRST_COMPLETED)
        if input_task in done:
            await input_task
        if stream in done:
            await stream
        if not child.done():
            done, _ = await asyncio.wait([input_task, child], return_when=asyncio.FIRST_COMPLETED)
            if input_task in done:
                await input_task
        _, status = await child
        await asyncio.wait_for(stream, 2)
        code = os.waitstatus_to_exitcode(status)
        await send(writer, b"X", str(code if code >= 0 else 128 - code).encode())
    finally:
        if not child.done():
            try:
                os.killpg(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            await child
        for task in [stream, input_task]:
            task.cancel()
        await asyncio.gather(stream, input_task, return_exceptions=True)
        os.close(fd)


async def serve(root, generation):
    # Login shells reset PATH. Install the public command names in the image's
    # normal bin directory as well, with the module tree at its canonical path.
    bindings = {name: Path(__file__).resolve().parents[1] / "full-access" / name
                for name in ("codex-skill-use", "codex-skill-report", "codex-background-track", "codex-test-round")}
    bindings["codex"] = Path(sys.argv[3]) / "current/codex"
    for name, target in bindings.items():
        entry = Path("/usr/local/bin") / name
        entry.unlink(missing_ok=True)
        entry.symlink_to(target)
    endpoint = root / "agent.sock"
    endpoint.unlink(missing_ok=True)
    async def connection(reader, writer):
        try:
            tag, payload = await asyncio.wait_for(receive(reader), 10)
            req = json.loads(payload)
            if tag != b"J" or req["generation"] != generation:
                raise ValueError("Stale Session Pod")
            if req["op"] == "run":
                await run_cli(reader, writer, req)
            elif req["op"] == "ping":
                await send(writer, b"J", b"true")
            else:
                await send(writer, b"J", json.dumps(process_action(req)).encode())
        except (asyncio.IncompleteReadError, BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:
            try:
                await send(writer, b"E", str(exc).encode())
            except OSError:
                pass
        finally:
            writer.close()
    if os.environ.get("CODEX_POD_TRANSPORT") == "tls":
        import transport
        server = await asyncio.start_server(connection, port=transport.PORT,
            ssl=transport.context(transport.MOUNT, server=True))
    else:
        server = await asyncio.start_unix_server(connection, path=endpoint)
        os.chmod(endpoint, 0o600)
    stopping = asyncio.Event()
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, stopping.set)
    async with server:
        await stopping.wait()


async def probe(generation):
    import transport
    reader, writer = await asyncio.open_connection("127.0.0.1", transport.PORT, ssl=transport.context(transport.MOUNT))
    try:
        await send(writer, b"J", json.dumps({"generation": generation, "op": "ping"}).encode())
        if await receive(reader) != (b"J", b"true"):
            raise RuntimeError("Agent readiness check failed")
    finally:
        writer.close()


if __name__ == "__main__":
    if sys.argv[1] == "--ready":
        asyncio.run(asyncio.wait_for(probe(sys.argv[2]), 2))
    else:
        asyncio.run(serve(Path(sys.argv[1]), sys.argv[2]))
