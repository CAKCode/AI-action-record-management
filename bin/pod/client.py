#!/usr/bin/env python3
"""Control-side Codex launcher. The outer runner retains the audit PTY and rollout."""
import asyncio
import fcntl
import json
import os
from pathlib import Path
import signal
import struct
import sys
import termios
import tty
import uuid
import hmac
import ipaddress
import secrets
from urllib.parse import urlsplit
import transport

from agent import receive, send, io_ready
import engine
import latest

HERE = Path(__file__).resolve().parent


async def hook(reader, writer, context, token=None):
    # The socket is per Turn. The caller cannot select a Task, Attempt or Pod.
    try:
        tag, body = await asyncio.wait_for(receive(reader), 10)
        if tag != b"J":
            raise ValueError("Invalid Skill request")
        if token is not None:
            envelope = json.loads(body)
            if not hmac.compare_digest(envelope.get("token", ""), token):
                raise ValueError("Stale callback")
            body = json.dumps(envelope["request"]).encode()
        child = await asyncio.create_subprocess_exec("node", str(HERE / "hook.js"),
                  stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                  stderr=asyncio.subprocess.PIPE, env={**os.environ, **context})
        output, errors = await child.communicate(body)
        if child.returncode:
            raise ValueError(errors.decode()[-2000:] or "Skill registration failed")
        await send(writer, b"J", output)
    except Exception as exc:
        await send(writer, b"E", str(exc).encode())
    finally:
        writer.close()


async def terminal(reader, writer):
    loop = asyncio.get_running_loop()
    signals = asyncio.Queue()
    def size():
        return fcntl.ioctl(0, termios.TIOCGWINSZ, bytes(8))
    async def input_loop():
        while True:
            await io_ready(0)
            data = os.read(0, 32768)
            if not data:
                return
            await send(writer, b"I", data)
    async def signal_loop():
        while True:
            sig = await signals.get()
            if sig == signal.SIGWINCH:
                rows, cols, _, _ = struct.unpack("HHHH", size())
                await send(writer, b"W", struct.pack("!HH", rows, cols))
            else:
                await send(writer, b"S", {signal.SIGTERM: b"TERM", signal.SIGINT: b"INT", signal.SIGHUP: b"HUP"}[sig])
    for sig in [signal.SIGTERM, signal.SIGINT, signal.SIGHUP, signal.SIGWINCH]:
        loop.add_signal_handler(sig, signals.put_nowait, sig)
    saved = termios.tcgetattr(0)
    tty.setraw(0)
    tasks = [asyncio.create_task(input_loop()), asyncio.create_task(signal_loop())]
    try:
        while True:
            tag, data = await receive(reader)
            if tag == b"A" and os.environ.get("CONNECT2CLI_READY_FILE"):
                Path(os.environ["CONNECT2CLI_READY_FILE"]).touch(mode=0o600, exist_ok=False)
                continue
            if tag == b"X":
                return int(data)
            if tag == b"E":
                raise RuntimeError(data.decode())
            if tag != b"O":
                raise ValueError("Invalid PTY response")
            while data:
                data = data[os.write(1, data):]
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        termios.tcsetattr(0, termios.TCSANOW, saved)


async def run():
    cfg = engine.settings()
    if sys.argv[1:][-2:] == ["exec", "--help"]:
        # Bridge probes help while constructing argv, before Session env is available.
        binary = Path(cfg["releases"]) / "current/codex"
        os.execv(str(binary), [str(binary), "exec", "--help"])
    cli = await asyncio.to_thread(latest.latest, cfg["releases"])
    key = os.environ["WECOM_BRIDGE_CHAT_KEY"]
    home = os.environ["CODEX_HOME"]
    cwd = os.getcwd()
    chat = os.environ["TMPDIR"]
    source = os.environ["CODEX_POD_WORKSPACE"]
    snapshot = os.environ["CODEX_TASK_SKILL_SNAPSHOT"]
    mounts = {p: True for p in cfg["tools"]}
    mounts.update({cwd: False, chat: False, source: False, snapshot: True})
    remote = cfg.get("backend") == "kubernetes"
    generation = await asyncio.to_thread(engine.ensure, key, mounts, snapshot, home)
    root = engine.directory(cfg, key)
    endpoint = root / "agent.sock"
    if remote:
        import kube
        ip = kube.endpoint(cfg, engine.handle(key), generation)
        if not ip:
            raise RuntimeError("Session Pod disappeared before terminal connection")
        tls = transport.context(root / "tls")
    for attempt in range(100):
        try:
            if remote:
                reader, writer = await asyncio.wait_for(asyncio.open_connection(ip, transport.PORT, ssl=tls), 5)
            else:
                reader, writer = await asyncio.open_unix_connection(endpoint)
            break
        except (FileNotFoundError, ConnectionRefusedError):
            if attempt == 99:
                raise RuntimeError("Session Pod agent did not become ready")
            await asyncio.sleep(.1)
    socket_path = root / ("h-" + uuid.uuid4().hex[:12])
    env = {k: v for k,v in os.environ.items() if k.startswith(("WECOM_BRIDGE_", "CODEX_TASK_"))
           and k not in {"CODEX_TASK_REAL_CODEX_BIN", "CODEX_TASK_WORKSPACE_ROOTS", "CODEX_TASK_API_USER",
                         "CODEX_TASK_API_PASSWORD"}}
    env.update({"CODEX_HOME": home, "TMPDIR": chat, "TMP": chat, "TEMP": chat, "TERM": "xterm-256color",
                "COLORTERM": "truecolor", "CODEX_POD_HOOK": str(socket_path),
                "PATH": str(HERE.parent / "full-access") + ":/usr/local/bin:/usr/bin:/bin",
                "CODEX_TASK_REAL_CODEX_BIN": cli, "CODEX_TASK_API_URL": cfg["apiUrl"], "CODEX_POD_API_ORIGIN": cfg["apiUrl"]})
    rows, cols, _, _ = struct.unpack("HHHH", fcntl.ioctl(0, termios.TIOCGWINSZ, bytes(8)))
    context = {"CODEX_POD_IDENTITY": engine.handle(key) + "." + generation}
    if remote:
        address = ipaddress.ip_address(os.environ["CONNECT2CLI_CONTROL_IP"])
        token = secrets.token_urlsafe(32)
        server = await asyncio.start_server(lambda r,w: hook(r,w,context,token), str(address), 0,
            ssl=transport.context(root / "tls", server=True))
        port = server.sockets[0].getsockname()[1]
        host = f"[{address}]" if address.version == 6 else str(address)
        env.update({"CODEX_POD_HOOK": f"tls://{host}:{port}", "CODEX_POD_HOOK_TOKEN": token})
    else:
        server = await asyncio.start_unix_server(lambda r,w: hook(r,w,context), path=socket_path)
    try:
        await send(writer, b"J", json.dumps({"op":"run", "generation":generation, "env":env, "cwd":cwd,
                   "program":cli, "args":sys.argv[1:], "confirmExec":bool(os.environ.get("CONNECT2CLI_READY_FILE")), "size":[rows or 40, cols or 120]}).encode())
        return await terminal(reader, writer)
    finally:
        writer.close()
        server.close()
        await server.wait_closed()
        socket_path.unlink(missing_ok=True)


async def rpc(endpoint, req, tls_dir=None):
    if tls_dir:
        host, port = endpoint
        reader, writer = await asyncio.open_connection(host, port, ssl=transport.context(tls_dir))
    else:
        reader, writer = await asyncio.open_unix_connection(endpoint)
    try:
        await send(writer, b"J", json.dumps(req).encode())
        tag, body = await receive(reader)
        if tag != b"J":
            raise RuntimeError(body.decode())
        return json.loads(body)
    finally:
        writer.close()


async def process_rpc():
    req = json.load(sys.stdin)
    handle, generation = req.pop("runtime").split(".")
    if any(len(x) != 32 or any(c not in "0123456789abcdef" for c in x) for x in [handle,generation]):
        raise ValueError("Invalid Pod identity")
    cfg = engine.settings()
    root = Path(cfg["io"]) / handle
    if cfg.get("backend") == "kubernetes":
        import kube
        ip = kube.endpoint(cfg, handle, generation)
        if not ip:
            print("null" if req["op"] == "inspect" else "false")
            return
        result = await asyncio.wait_for(rpc((ip, transport.PORT), {**req, "generation":generation}, root/"tls"), 3)
        print(json.dumps(result))
        return
    target = root / "agent.sock"
    req["generation"] = generation
    try:
        result = await asyncio.wait_for(rpc(target, req), 2)
    except (OSError, RuntimeError):
        if engine.exists(handle, generation):
            raise
        result = None if req["op"] == "inspect" else False
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--process-rpc"]:
            asyncio.run(process_rpc())
        elif sys.argv[1:] == ["--hook-rpc"]:
            endpoint = os.environ["CODEX_POD_HOOK"]
            body = json.load(sys.stdin)
            if endpoint.startswith("tls://"):
                url = urlsplit(endpoint)
                result = asyncio.run(rpc((url.hostname, url.port),
                    {"request":body, "token":os.environ["CODEX_POD_HOOK_TOKEN"]}, transport.MOUNT))
            else:
                result = asyncio.run(rpc(endpoint, body))
            print(json.dumps(result))
        else:
            sys.exit(asyncio.run(run()))
    except Exception as exc:
        sys.exit(f"Session Pod: {exc}")
