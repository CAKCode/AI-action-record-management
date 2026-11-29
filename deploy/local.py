"""Deploy this checkout to the local connect2cli Kubernetes cluster."""
import argparse
import base64
import contextlib
import select
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request

from workbench import prepare_workbench
from instance_storage import copy_project, copy_tree, operator_links, seed_directory, seed_skill_ssh

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
STATE = Path.home() / ".local/state/connect2cli-pods-8092"
TOOLS = Path.home() / ".local/state/connect2cli-k8s/tools"
NODE = "connect2cli-control-plane"
KUBE = ["kubectl", "--context", "kind-connect2cli", "--namespace", "connect2cli"]
LOCAL_PROBE_URL = "http://127.0.0.1:8092"
LISTEN_ADDRESS = "0.0.0.0:8092"


def run(*args, data=None):
    return subprocess.check_output(args, input=data, text=True).strip()


def source_container():
    listeners = run("ss", "-Hltnp", "sport = :8091")
    for pid in re.findall(r"pid=(\d+)", listeners):
        try:
            match = re.search(r"libpod-([0-9a-f]{64})\.scope", Path(f"/proc/{pid}/cgroup").read_text())
        except OSError:
            continue
        if match:
            return match[1]
    for row in run("podman", "ps", "--format", "{{.ID}} {{.Ports}}").splitlines():
        if re.search(r":8091->\d+/tcp", row):
            return row.split()[0]
    raise SystemExit("未找到监听 8091 的 Podman 容器，可运行 ./deploy.sh --source 容器名")


def host_bind(container, path):
    for mount in sorted(container["Mounts"], key=lambda m: -len(m["Destination"])):
        if Path(path).is_relative_to(mount["Destination"]):
            return (Path(mount["Source"]) / Path(path).relative_to(mount["Destination"])).resolve(strict=True)
    raise SystemExit(f"来源容器缺少挂载 {path}")


def prepare_jenkins(source, requested, *, merge_defaults=False):
    target = (requested or STATE/"jenkins").expanduser()
    if target.is_symlink():
        target = target.resolve(strict=True)
    target = target.resolve()
    if (target == Path.home() or target in STATE.parents or target == STATE
            or (target.is_relative_to(STATE) and target != STATE/"jenkins")):
        raise SystemExit(f"共享测试数据需要独立目录: {target}")
    def real_directory(directory):
        if directory.is_symlink() or not directory.is_dir():
            raise SystemExit(f"Jenkins 必要路径不是普通目录: {directory}")

    existed = target.exists()
    if existed:
        real_directory(target)
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Stage seed copies on the destination filesystem. Reuse operator files and
    # the inode of an existing mount point, including a pre-created empty one.
    with tempfile.TemporaryDirectory(dir=target if existed else target.parent) as tmp:
        seed = Path(tmp)/"jenkins"
        seed.mkdir(mode=0o700)
        for name in ("conf", "robot", "tools", "testfile", "log"):
            dest = target/name
            if os.path.lexists(dest):
                real_directory(dest)
                if name in ("testfile","log") or (not merge_defaults and any(dest.iterdir())):
                    continue
            if name in ("testfile","log"):
                (seed/name).mkdir(mode=0o700)
            else:
                container_path = f"/data/jenkins/{name}"
                exists = subprocess.run(["podman","exec",source,"test","-d",container_path]).returncode
                if exists == 0:
                    run("podman","cp",f"{source}:{container_path}",seed/name)
                elif exists == 1 and name == "tools":
                    (seed/name).mkdir(mode=0o700)
                else:
                    raise SystemExit(f"读取来源容器的 {container_path} 失败")
            real_directory(seed/name)
        if not existed:
            seed.rename(target)
        else:
            for item in seed.iterdir():
                dest = target/item.name
                if dest.exists():
                    # Merge only missing entries into an already mounted directory.
                    subprocess.run(["rsync","-a","--ignore-existing","--no-owner","--no-group",
                                    "--omit-dir-times","--no-perms",str(item)+"/",str(dest)+"/"],check=True)
                else:
                    item.rename(dest)
    for name in ("conf", "robot", "tools", "testfile", "log"):
        real_directory(target/name)
    if not os.access(target, os.R_OK | os.W_OK | os.X_OK):
        raise SystemExit(f"共享测试数据目录无法读写: {target}")
    return target


def prepare(source, image):
    # Content, modes and base image determine whether this rollout needs new code.
    frontend = prepare_workbench(REPO, STATE)
    digest = hashlib.sha256((image + frontend.name).encode())
    files = [REPO / n for n in ("package.json", "package-lock.json", "server.js", "worker.js", "start.sh", "start-supervised.sh")]
    for subdir in ("src", "bin", "public", "skills", "assets"):
        files.extend(f for f in (REPO/subdir).rglob("*") if f.is_file() and "__pycache__" not in f.parts
                     and not f.is_relative_to(REPO/"public/frontend"))
    for file in sorted(files):
        digest.update(os.fsencode(file.relative_to(REPO)) + b"\0")
        digest.update(bytes([bool(file.stat().st_mode & 0o111)]))
        digest.update(hashlib.sha256(file.read_bytes()).digest())
    revision = digest.hexdigest()[:20]
    releases = STATE / "app-releases"
    releases.mkdir(exist_ok=True)
    if not (releases/revision).is_dir():
        print("准备应用与 Codex 运行文件…", flush=True)
        with tempfile.TemporaryDirectory(dir=releases) as tmp:
            app = Path(tmp)/"app"
            run(sys.executable, HERE/"start-session-pods.py", "--prepare-only", "--image", image,
                *(["--source", source] if source else []),
                "--state", STATE, "--app-dir", app, "--prepared-workbench", frontend)
            app.rename(releases/revision)
    return revision


def ensure_node(mounts):
    exists = subprocess.run(["podman", "container", "exists", NODE]).returncode
    if exists == 1:
        kind = shutil.which("kind") or str(TOOLS/"kind")
        if not Path(kind).is_file():
            raise SystemExit("首次创建本地集群需要安装 kind，再运行 ./deploy.sh")
        config = {"kind":"Cluster", "apiVersion":"kind.x-k8s.io/v1alpha4",
                  "networking":{"apiServerAddress":"127.0.0.1"},
                  "nodes":[{"role":"control-plane", "extraMounts":[
                      {"hostPath":str(p), "containerPath":str(p), "readOnly":ro} for p, ro in mounts]}]}
        print("创建本机 Kubernetes 集群…", flush=True)
        subprocess.run(["systemd-run", "--user", "--scope", "-p", "Delegate=yes", "--", kind,
                        "create", "cluster", "--name", NODE.removesuffix("-control-plane"), "--config", "-", "--wait", "2m"],
                       input=json.dumps(config), text=True, check=True, env={**os.environ, "KIND_EXPERIMENTAL_PROVIDER":"podman"})
    elif exists == 0:
        if run("podman", "inspect", NODE, "--format", "{{.State.Running}}") != "true":
            run("podman", "start", NODE)
    else:
        raise SystemExit("无法检查本地 Podman 集群")
    run(*KUBE, "wait", "--for=condition=Ready", f"node/{NODE}", "--timeout=120s")
    bound = sorted(json.loads(run("podman","inspect",NODE))[0]["Mounts"],
                   key=lambda m: -len(m["Destination"]))
    for path, readonly in mounts:
        for mount in bound:
            if path.is_relative_to(mount["Destination"]):
                host = Path(mount["Source"]) / path.relative_to(mount["Destination"])
                if host.resolve() == path and (readonly or mount["RW"]):
                    break
                raise SystemExit(f"现有 kind 挂载与宿主机目录或权限不匹配: {path}")
        else:
            raise SystemExit(f"现有 kind 节点需要映射宿主机目录 {path}，详见 docs/SESSION_PODS.md")


def install_forwarder():
    kubectl = shutil.which("kubectl")
    unit = "connect2cli-k8s-port-forward.service"
    file = Path.home()/".config/systemd/user"/unit
    text = (HERE/unit).read_text().replace("/usr/local/bin/kubectl", kubectl)
    changed = not file.is_file() or file.read_text() != text
    if changed:
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)
        run("systemctl", "--user", "daemon-reload")
    run("systemctl", "--user", "enable", "--now", unit)
    if changed:
        run("systemctl", "--user", "restart", unit)


def verify():
    auth = dict(line.split("=", 1) for line in (STATE/"web.env").read_text().splitlines() if line and not line.startswith("#"))
    credential = (auth["CODEX_DESK_AUTH_USER"] + ":" + auth["CODEX_DESK_AUTH_PASSWORD"]).encode()
    req = urllib.request.Request(LOCAL_PROBE_URL+"/api/ready", headers={"Authorization":"Basic "+base64.b64encode(credential).decode()})
    http = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        try:
            with http.open(req, timeout=4) as response:
                result = json.load(response)
            pool = result["runtime"]["podEngine"]
            if result["ready"] and pool.get("capacity") == 10 and len(pool.get("pods", [])) == 10 and all(
                    p.get("ready") for p in pool["pods"]):
                listeners = run("ss", "-Hltn", "sport = :8092").splitlines()
                if {line.split()[3] for line in listeners} != {LISTEN_ADDRESS}:
                    raise SystemExit(f"监听地址与 {LISTEN_ADDRESS} 不符，请检查端口转发服务")
                print(f"Web 已监听 {LISTEN_ADDRESS}，10 个执行 Pod，{pool['busy']} busy / {pool['idle']} idle。")
                return
        except (OSError, KeyError, ValueError):
            pass
        time.sleep(2)
    raise SystemExit("8092 尚未就绪。运行 kubectl --context kind-connect2cli -n connect2cli get pods 查看状态。")


@contextlib.contextmanager
def maintenance(revision, image, required):
    if not required:
        yield lambda: None
        return
    # This helper outlives either Web Pod. A closed deployment pipe releases the
    # lease; its TTL covers an ungraceful host or helper shutdown.
    args = ["podman","run","--rm","-i","--pull=never","--network=none",
            "-v",f"{STATE}/app-releases/{revision}:/opt/connect2cli:ro",
            "-v",f"{STATE}/data:/srv/c2c/data","-v",f"{STATE}/runtime:/srv/c2c/runtime",
            "-e","CODEX_DESK_DATA_DIR=/srv/c2c/data","-e","CODEX_DESK_RUNTIME_DIR=/srv/c2c/runtime",
            "--entrypoint","node",image,"/opt/connect2cli/bin/deploy-maintenance.js"]
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as guard:
        def acknowledgement():
            if not select.select([guard.stdout], [], [], 30)[0] or guard.stdout.readline().strip() != "held":
                raise SystemExit("未能持有升级维护租约，部署中止")
        def check():
            guard.stdin.write("check\n")
            guard.stdin.flush()
            acknowledgement()
        try:
            acknowledgement()
            yield check
            check()
        finally:
            guard.stdin.close()
            if guard.wait(timeout=30) != 0:
                raise SystemExit("维护租约未正常完成，请检查部署输出")


def deploy(source, jenkins_dir=None):
    global NODE
    profile = STATE/"local-instance.json"
    meta = json.loads(profile.read_text()) if profile.exists() else {}
    NODE = meta.get("node", NODE)
    projects = STATE/"projects"
    image = meta.get("image")
    if not image or source:
        source = source or source_container()
        container = json.loads(run("podman", "inspect", source))[0]
        image = container["Image"].removeprefix("sha256:")
        for path, name in (("/home/jenkins/premium_robot","premium_robot"), ("/home/jenkins/connect2cli-bridge","connect2cli-bridge"),
                           ("/home/jenkins/.codex/skills",".codex/skills")):
            def populate(dest, path=path, name=name):
                origin = host_bind(container, path)
                if name == "premium_robot":
                    copy_project(origin, dest)
                else:
                    copy_tree(origin, dest, "--copy-links", "--exclude=.git", "--exclude=__pycache__")
            seed_directory(projects/name, populate)
        seed_skill_ssh(source, projects/".ssh")
    for name in ("premium_robot","connect2cli-bridge",".codex/skills",".ssh"):
        directory = projects/name
        if directory.resolve(strict=True) != directory or not directory.is_dir():
            raise SystemExit(f"8092 实例目录无效: {directory}")
    tag = "localhost/connect2cli/qa:sha-" + image[:20]
    location = STATE / "jenkins-volume.json"
    if location.is_file():
        previous = Path(json.loads(location.read_text())["hostPath"]).resolve(strict=True)
        if jenkins_dir and jenkins_dir.expanduser().resolve() != previous:
            raise SystemExit(f"现有 Jenkins 本地卷绑定在 {previous}，更换磁盘需要先迁移数据和 PV")
        jenkins_dir = previous
    if location.exists():
        jenkins = jenkins_dir
        if not all((jenkins/name).is_dir() for name in ("conf","robot","tools","testfile","log")):
            raise SystemExit(f"已登记的 Jenkins 数据目录不完整: {jenkins}")
    else:
        jenkins = prepare_jenkins(source or source_container(), jenkins_dir, merge_defaults=True)
    print(f"共享测试目录：{jenkins} ↔ Pod /data/jenkins", flush=True)
    roots = [(STATE, False)]
    if not jenkins.is_relative_to(STATE):
        roots.append((jenkins, False))
    ensure_node(roots)
    if tag not in run("podman","exec",NODE,"ctr","-n","k8s.io","images","ls","-q").splitlines():
        print("将 8091 的镜像导入集群…", flush=True)
        run("podman","tag",image,tag)
        with tempfile.TemporaryDirectory(dir=STATE) as tmp:
            archive = Path(tmp)/"image.tar"
            run("podman","save","--format","oci-archive","-o",archive,tag)
            with archive.open("rb") as stream:
                subprocess.run(["podman","exec","-i",NODE,"ctr","-n","k8s.io","images","import","--platform",
                                run("podman","image","inspect",image,"--format","{{.Os}}/{{.Architecture}}"),"-"],
                               stdin=stream, stdout=subprocess.DEVNULL, check=True)
    revision = prepare(source, image)
    resources = json.loads(run(sys.executable,HERE/"kubernetes.py","--local-node",NODE,"--image",tag,
        "--pull-policy","Never","--app-revision",revision,"--shared-workbench-assets",
        "--jenkins-dir",jenkins))
    namespace = next(obj for obj in resources["items"] if obj["kind"] == "Namespace")
    desired = next(obj for obj in resources["items"] if obj["kind"] == "Deployment")["spec"]["template"]
    run(*KUBE, "apply", "-f", "-", data=json.dumps(namespace))
    secret = json.loads(run(*KUBE, "create", "secret", "generic", "connect2cli-login",
        "--from-env-file=" + str(STATE/"web.env"), "--dry-run=client", "-o", "json"))
    old_secret = run(*KUBE, "get", "secret/connect2cli-login", "--ignore-not-found", "-o", "json")
    existing = json.loads(old_secret) if old_secret else None
    secret_changed = existing is None or existing["data"] != secret["data"]
    old_deploy = run(*KUBE, "get", "deployment/connect2cli-web", "--ignore-not-found", "-o", "json")
    login_key = "connect2cli.io/login-revision"
    if existing:
        desired["metadata"]["annotations"][login_key] = existing["metadata"]["resourceVersion"]
    legacy = "connect2cli-pods-8092"
    legacy_running = legacy in run("podman", "ps", "--format", "{{.Names}}").splitlines()
    deployment = next(obj for obj in resources["items"] if obj["kind"] == "Deployment")
    needs_rollout = True
    if old_deploy and not secret_changed:
        predicted = json.loads(run(*KUBE, "apply", "--dry-run=server", "-f", "-", "-o", "json",
                                   data=json.dumps(deployment)))
        needs_rollout = predicted["spec"] != json.loads(old_deploy)["spec"]
    print("应用 Kubernetes 配置并检查 8092…", flush=True)
    with maintenance(revision, image, legacy_running or (old_deploy and needs_rollout)) as check:
        if legacy_running:
            legacy_info = json.loads(run("podman", "inspect", legacy))[0]
            if host_bind(legacy_info, "/srv/c2c/data") != STATE/"data":
                raise SystemExit(f"已有其他实例使用容器名 {legacy}")
            run("podman", "stop", "--time", "30", legacy)
        if secret_changed:
            if existing:
                secret["metadata"]["resourceVersion"] = existing["metadata"]["resourceVersion"]
            existing = json.loads(run(*KUBE, "replace" if existing else "create", "-f", "-", "-o", "json",
                                      data=json.dumps(secret)))
        desired["metadata"]["annotations"][login_key] = existing["metadata"]["resourceVersion"]
        check()
        applying = resources if needs_rollout else {**resources, "items":[obj for obj in resources["items"] if obj is not deployment]}
        run(*KUBE,"apply","-f","-",data=json.dumps(applying))
        if not location.exists():
            with tempfile.NamedTemporaryFile(dir=STATE, mode="w", delete=False) as tmp:
                json.dump({"hostPath": str(jenkins)}, tmp)
                tmp.flush()
                os.fsync(tmp.fileno())
            os.replace(tmp.name, location)
        run(*KUBE,"rollout","status","deploy/connect2cli-web","--timeout=180s")
    with tempfile.NamedTemporaryFile(dir=STATE, mode="w", delete=False) as tmp:
        json.dump({"image":image, "node":NODE}, tmp)
    os.replace(tmp.name, profile)
    operator_links(STATE)
    install_forwarder()
    verify()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(prog="./deploy.sh", description="部署本机 Kubernetes 执行池，通过宿主机 IPv4 地址和 8092 端口访问")
    parser.add_argument("--source", help="8091 的 Podman 容器，默认自动识别")
    parser.add_argument("--jenkins-dir", type=Path, help="挂载到 Pod /data/jenkins 的独立宿主机目录")
    opts = parser.parse_args()
    os.umask(0o077)
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE/".deploy.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            deploy(opts.source, opts.jenkins_dir)
        except subprocess.CalledProcessError as err:
            raise SystemExit(f"部署命令 {Path(err.cmd[0]).name} 未成功，退出码 {err.returncode}") from None
        except OSError as err:
            raise SystemExit(str(err)) from None
