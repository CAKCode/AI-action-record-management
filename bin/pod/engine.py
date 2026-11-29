"""Single-node Session Pod provisioning over the rootless Podman API."""
import contextlib
import fcntl
import hashlib
import http.client
import shutil
import tempfile
import json
import os
from pathlib import Path
import socket
import stat
import sys
import uuid


class Engine(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect("/run/connect2cli-engine.sock")


def request(method, route, body=None, *, missing=False):
    connection = Engine("localhost", timeout=45)
    try:
        connection.request(method, "/v4.0.0/libpod/" + route,
                           None if body is None else json.dumps(body),
                           {"Content-Type": "application/json"})
        response = connection.getresponse()
        raw = response.read()
        if missing and response.status == 404:
            return None
        if not 200 <= response.status < 300:
            raise RuntimeError(f"Podman {method} {route}: {response.status} {raw[:512].decode(errors='replace')}")
        return json.loads(raw) if raw else {}
    finally:
        connection.close()


def settings():
    return json.loads(Path(os.environ["CODEX_SESSION_POD_CONFIG"]).read_text())


def handle(key):
    return hashlib.sha256(key.encode()).hexdigest()[:32]


def directory(cfg, key):
    return Path(cfg["io"]) / handle(key)


@contextlib.contextmanager
def locked(cfg, key):
    root = directory(cfg, key)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Keep the lock outside the directory visible to the execution container.
    with open(root.with_suffix(".lock"), "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield root


def mapped(cfg, value):
    path = Path(value)
    if not path.is_absolute() or path.resolve(strict=True) != path:
        raise ValueError(f"Invalid Pod mount: {path}")
    for prefix, host in sorted(cfg["paths"].items(), key=lambda item: -len(item[0])):
        if path.is_relative_to(prefix):
            return str(Path(host) / path.relative_to(prefix))
    raise ValueError(f"No host mapping for {path}")


def owned(pod, key, cfg):
    if pod and pod.get("Labels", {}).get("io.connect2cli.owner") != cfg["instance"] + "/" + handle(key):
        raise RuntimeError("Session Pod ownership mismatch")
    return pod


def name(cfg, key):
    return "c2c-" + cfg["instance"] + "-" + handle(key)


def session_home_mounts(home):
    # Bridge writes trusted configuration on the controller. The CLI gets its own
    # writable Home. Share only the rollout directory used for live auditing.
    home = Path(home)
    private = home / ".pod-home"
    seed = home / ".pod-config"
    sessions = home / "sessions"
    if not private.exists():
        # Existing Session Homes may predate the split. Copy the thread indexes
        # and their WALs together before publishing the new private directory.
        with tempfile.TemporaryDirectory(dir=home) as stage:
            migrated = Path(stage) / "home"
            migrated.mkdir(mode=0o700)
            for item in home.iterdir():
                if (item.name in {"session_index.jsonl", "history.jsonl", "installation_id"}
                        or item.name.endswith((".sqlite", ".sqlite-wal"))):
                    if stat.S_ISREG(item.lstat().st_mode):
                        shutil.copy2(item, migrated / item.name, follow_symlinks=False)
            migrated.rename(private)
    for directory in [private, seed, sessions]:
        directory.mkdir(mode=0o700, exist_ok=True)
        if directory.resolve(strict=True) != directory:
            raise ValueError("Invalid Session home directory")
    for name in ("auth.json", "config.toml"):
        target = seed / name
        if (home / name).is_file():
            with tempfile.NamedTemporaryFile(dir=seed, delete=False) as tmp:
                try:
                    with (home / name).open("rb") as src:
                        shutil.copyfileobj(src, tmp)
                    tmp.flush()
                    os.replace(tmp.name, target)
                finally:
                    Path(tmp.name).unlink(missing_ok=True)
        else:
            target.unlink(missing_ok=True)
    lifecycle = home/"task-cli"
    lifecycle.mkdir(mode=0o700, exist_ok=True)
    if lifecycle.resolve(strict=True) != lifecycle:
        raise ValueError("Invalid Session lifecycle directory")
    return [(str(private), str(home), False), (str(lifecycle), str(lifecycle), False), (str(sessions), str(sessions), False),
            (str(seed), "/run/connect2cli-config", True)]


def ensure(key, mounts, snapshot, home):
    cfg = settings()
    with locked(cfg, key) as root:
        podname = name(cfg, key)
        owner = cfg["instance"] + "/" + handle(key)
        home_mounts = session_home_mounts(home)
        if cfg.get("backend") == "kubernetes":
            import kube
            import transport
            bindings = [(p, p, ro) for p, ro in mounts.items()] + home_mounts
            bindings.append((str(transport.provision(root)), transport.MOUNT, True))
            targets = {str(Path(home) / "skills"), "/home/jenkins/.codex/skills"}
            if not cfg.get("globalSkills"):
                targets.add("/root/.codex/skills")
            for target in targets:
                bindings.append((snapshot, target, True))
            if cfg.get("slotSessions"):
                for target in ("/root/.codex/sessions", "/.codex/sessions"):
                    bindings.append((str(Path(home) / "sessions"), target, False))
            return kube.ensure(cfg, handle(key), bindings, home)
        pod = owned(request("GET", f"pods/{podname}/json", missing=True), key, cfg)
        if pod:
            for entry in pod.get("Containers") or []:
                if entry.get("Name") == podname + "-cli" and entry.get("State") == "running":
                    return pod["Labels"]["io.connect2cli.generation"]
            request("DELETE", f"pods/{pod['Id']}?force=true")
        generation = uuid.uuid4().hex
        labels = {"io.connect2cli.owner": owner, "io.connect2cli.generation": generation}
        pod_id = request("POST", "pods/create", {"name": podname, "no_infra": True, "labels": labels})["Id"]
        try:
            binds = {**mounts, str(root): False}
            bindings = [(path, path, readonly) for path, readonly in binds.items()] + home_mounts
            volumes = [{"Source": mapped(cfg, path), "Destination": target, "Type": "bind",
                        "Options": ["rbind", "ro" if readonly else "rw", "rprivate"]}
                       for path, target, readonly in bindings]
            for target in {str(Path(home) / "skills"), "/root/.codex/skills", "/home/jenkins/.codex/skills"}:
                volumes.append({"Source": mapped(cfg, snapshot), "Destination": target, "Type": "bind",
                                "Options": ["rbind", "ro", "rprivate"]})
            container = request("POST", "containers/create", {
                "name": podname + "-cli", "pod": pod_id, "image": cfg["image"], "labels": labels,
                "netns": {"nsmode": "bridge"}, "networks": {cfg["network"]: {}},
                "entrypoint": ["python3"], "command": [cfg["agent"], str(root), generation, cfg["releases"]],
                "mounts": volumes, "cap_drop": ["ALL"], "no_new_privileges": True,
                "env": {"PYTHONDONTWRITEBYTECODE": "1"}, "pidns": {"nsmode": "private"}
            })
            request("POST", f"containers/{container['Id']}/start")
            return generation
        except BaseException:
            request("DELETE", f"pods/{pod_id}?force=true", missing=True)
            raise


def release(key, reservation_id=None):
    cfg = settings()
    if cfg.get("backend") == "kubernetes":
        import kube
        if not kube.reservation(handle(key)):
            return
    elif not directory(cfg, key).exists():
        return
    with locked(cfg, key):
        if cfg.get("backend") == "kubernetes":
            import kube
            if not reservation_id or not kube.release(cfg, handle(key), reservation_id):
                return
            shutil.rmtree(directory(cfg, key) / "tls", ignore_errors=True)
        else:
            pod = owned(request("GET", f"pods/{name(cfg, key)}/json", missing=True), key, cfg)
            if pod:
                request("DELETE", f"pods/{pod['Id']}?force=true")
        # Keep the controller lock inode stable across concurrent callers.
        root = directory(cfg, key)
        for item in root.iterdir():
            if item.is_socket():
                item.unlink(missing_ok=True)
        try:
            root.rmdir()
        except OSError:
            pass


def exists(key_hash, generation):
    if len(key_hash) != 32 or any(c not in "0123456789abcdef" for c in key_hash):
        raise ValueError("Invalid Session Pod handle")
    cfg = settings()
    pod = request("GET", f"pods/c2c-{cfg['instance']}-{key_hash}/json", missing=True)
    return bool(pod and pod.get("Labels", {}).get("io.connect2cli.generation") == generation
                and any(c.get("State") == "running" for c in pod.get("Containers") or []))


if __name__ == "__main__":
    if sys.argv[1] == "release":
        release(sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else None)
    elif sys.argv[1] == "recover-releases":
        import kube
        kube.recover_releases(settings())
    elif sys.argv[1] == "check":
        cfg = settings()
        if cfg.get("backend") == "kubernetes":
            import kube
            print(json.dumps(kube.inventory(cfg)))
        else:
            request("GET", f"images/{cfg['image']}/json")
