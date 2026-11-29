#!/usr/bin/env python3
"""Start an independent rootless Podman control plane from the existing service image."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tempfile

REPO = Path(__file__).resolve().parents[1]
APP = "/opt/connect2cli"
SOURCE_APP = "/home/jenkins/connect2cli-web-management"
PROJECT = "/home/jenkins/premium_robot"
SKILLS = "/home/jenkins/.codex/skills"
BRIDGE = "/home/jenkins/connect2cli-bridge"


def podman(*args):
    return subprocess.check_output(["podman", *map(str, args)])


def source_mount(container, target):
    for m in sorted(container["Mounts"], key=lambda m: -len(m["Destination"])):
        if Path(target).is_relative_to(m["Destination"]):
            return Path(m["Source"]) / Path(target).relative_to(m["Destination"])
    raise SystemExit(f"{target} needs a host bind mount on the source container")


def bootstrap(args, app_dir=None):
    if args.port == 8091 or not 1 <= args.port <= 65535:
        raise SystemExit("Choose an available port other than 8091")
    state = args.state.resolve()
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    container = json.loads(podman("inspect", args.source))[0] if args.source else None
    image = args.image or container["Image"]
    name = f"connect2cli-pods-{args.port}"
    if not args.prepare_only and subprocess.run(["podman", "container", "exists", name]).returncode == 0:
        print(f"Instance {name} already exists. Use podman start {name} to start a stopped instance.")
        return
    registry_socket = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")) / "podman/podman.sock"
    if not args.prepare_only:
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((args.bind, args.port))
        with socket.socket(socket.AF_UNIX) as sock:
            sock.connect(str(registry_socket))
    for part in ["app", "config", "runtime", "data", "sessions", "io", "releases", "workspace"]:
        (state / part).mkdir(mode=0o700, exist_ok=True)
    app_dir = app_dir or state / "app"
    app_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    for file in ["package.json","package-lock.json","server.js","worker.js","start.sh","start-supervised.sh"]:
        shutil.copy2(REPO / file, app_dir / file)
    for part in ["bin","src","public","skills","assets"]:
        shutil.copytree(REPO / part, app_dir / part, dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns("__pycache__", *(["frontend"] if part == "public" and args.prepared_workbench else [])))
    if args.prepared_workbench:
        public = app_dir/"public/frontend"
        (public/".vite").mkdir(parents=True, exist_ok=True)
        (public/"assets").mkdir(exist_ok=True)
        for relative in ("index.html", ".vite/manifest.json"):
            shutil.copy2(args.prepared_workbench/relative, public/relative)
    source_app = state/"app"
    if not (source_app/"node_modules").is_dir() and container:
        source_app = source_mount(container, SOURCE_APP)
    if ((source_app / "package-lock.json").is_file() and (source_app / "package-lock.json").read_bytes() == (REPO / "package-lock.json").read_bytes()
            and (source_app / "node_modules").is_dir()):
        subprocess.run(["rsync", "-a", "--delete", str(source_app / "node_modules") + "/", str(app_dir / "node_modules") + "/"], check=True)
    else:
        podman("run","--rm","--pull=never","-v",f"{app_dir}:{APP}","-w",APP,
               "--entrypoint","npm",image,"ci","--omit=dev")
    # Only the seed configuration is imported from the original service.
    for filename in ["config.toml", "auth.json"]:
        dest = state / "config" / filename
        if not dest.exists():
            if not args.source:
                raise SystemExit(f"Missing private instance configuration: {dest}")
            with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as temp:
                try:
                    subprocess.run(["podman","exec",args.source,"cat",f"{args.source_home}/{filename}"],
                                   stdout=temp, check=True)
                    os.replace(temp.name, dest)
                finally:
                    Path(temp.name).unlink(missing_ok=True)
    network = name + "-net"
    if not args.prepare_only and subprocess.run(["podman", "network", "exists", network]).returncode != 0:
        podman("network", "create", network)
    # The signing key stays on the control plane even when the CLI has full
    # access to its own Session. Running API Skill invocations receive a token.
    key_file = state / "runtime" / "pod-api.key"
    if not key_file.exists():
        with key_file.open("xb") as f:
            f.write(secrets.token_bytes(32))
    auth_file = state/"web.env"
    if not auth_file.exists():
        with auth_file.open("x") as f:
            f.write("CODEX_DESK_AUTH_USER=operator\nCODEX_DESK_AUTH_PASSWORD="+secrets.token_urlsafe(24)+"\n")
    # Resolve latest before advertising readiness.
    podman("run","--rm","--pull=never","-v",f"{app_dir}:{APP}:ro","-v",f"{state}/releases:/srv/c2c/releases",
           "-e","NO_PROXY=registry.npmjs.org","-e","no_proxy=registry.npmjs.org","--entrypoint","python3",image,APP+"/bin/pod/latest.py","/srv/c2c/releases")
    if args.prepare_only:
        return
    skills = args.skills.resolve() if args.skills else source_mount(container, SKILLS)
    project = source_mount(container, PROJECT)
    bridge = source_mount(container, BRIDGE)
    paths = {APP:str(state/"app"), "/srv/c2c/runtime":str(state/"runtime"), "/srv/c2c/io":str(state/"io"),
             "/srv/c2c/releases":str(state/"releases"), "/srv/c2c/workspace":str(state/"workspace"),
             "/home/jenkins/codex-task-sessions":str(state/"sessions"), PROJECT:str(project)}
    config = {
        "instance":hashlib.sha256(str(state).encode()).hexdigest()[:12], "image":image,
        "agent":APP+"/bin/pod/agent.py", "io":"/srv/c2c/io", "paths":paths,
        "tools":[APP,"/srv/c2c/releases"], "releases":"/srv/c2c/releases",
        "network": network, "apiUrl":f"http://{name}:8091",
    }
    if not args.prepare_only:
        (state/"pod.json").write_text(json.dumps(config,indent=2))
    volumes = []
    def bind(src, dst, mode="ro"):
        volumes.extend(["-v",f"{src}:{dst}:{mode}"])
    for dst, src in paths.items():
        bind(src,dst,"ro" if dst == APP else "rw")
    bind(state/"config","/srv/c2c/config")
    bind(skills,"/srv/c2c/config/skills")
    bind(bridge,BRIDGE)
    bind(state/"data","/srv/c2c/data","rw")
    bind(state/"pod.json","/etc/connect2cli-pod.json")
    bind(registry_socket,"/run/connect2cli-engine.sock")
    env = {
        "HOST":"0.0.0.0","PORT":"8091","CODEX_ALLOW_ROOT_EXECUTION":"1",
        "CODEX_DESK_DATA_DIR":"/srv/c2c/data","CODEX_DESK_RUNTIME_DIR":"/srv/c2c/runtime",
        "CODEX_SOURCE_HOME":"/srv/c2c/config","SOURCE_CODEX_HOME":"/srv/c2c/config",
        "CODEX_TASK_BRIDGE_ROOT":BRIDGE,"CODEX_TASK_WORKSPACE_ROOTS":"/srv/c2c/workspace:"+PROJECT,
        "CODEX_TASK_SESSIONS_DIR":"/home/jenkins/codex-task-sessions",
        "CODEX_SESSION_POD_CONFIG":"/etc/connect2cli-pod.json",
        "CODEX_TASK_REAL_CODEX_BIN":"/srv/c2c/releases/current/codex",
        "PYTHONDONTWRITEBYTECODE":"1","NO_PROXY":"registry.npmjs.org,localhost,127.0.0.1","no_proxy":"registry.npmjs.org,localhost,127.0.0.1",
    }
    publish = f"{args.bind}:{args.port}:8091"
    podman("run","-d","--init","--pull=never","--name",name,"--restart=unless-stopped","--network",network,"-p",publish,
           *volumes,"--env-file",auth_file,*[arg for k,v in env.items() for arg in ("-e",k+"="+v)],
           "-w",APP,"--entrypoint","sh",image,"start-supervised.sh")
    print(f"Started {name} on {publish}. Login file: {auth_file}")


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepared-workbench",type=Path,help=argparse.SUPPRESS)
    parser.add_argument("--prepare-only", action="store_true", help="Prepare the volume contents for Kubernetes")
    parser.add_argument("--image", help=argparse.SUPPRESS)
    parser.add_argument("--source",help="Podman container serving port 8091")
    parser.add_argument("--source-home",default="/root/.codex")
    parser.add_argument("--skills",type=Path)
    parser.add_argument("--port",type=int,default=8092)
    parser.add_argument("--bind",default="127.0.0.1")
    parser.add_argument("--app-dir", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--state",type=Path)
    args = parser.parse_args()
    if not args.source and not (args.prepare_only and args.image):
        parser.error("specify --source for initial deployment")
    if args.state is None:
        args.state = Path.home()/".local/state"/f"connect2cli-pods-{args.port}"
    bootstrap(args, args.app_dir)
