"""Namespace-scoped Kubernetes Session Pods and scheduler-visible resource requests."""
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

import transport

SA = Path("/var/run/secrets/kubernetes.io/serviceaccount")
PREFIX = "connect2cli.io/"
COMPONENT = "app.kubernetes.io/component"
TERMINAL = {"Failed", "Succeeded"}


class ApiError(RuntimeError):
    def __init__(self, status, message):
        super().__init__(f"Kubernetes HTTP {status}: {message}")
        self.status = status


def api(method, resource, body=None, *, missing=False, patch=False):
    namespace = (SA / "namespace").read_text().strip()
    host = os.environ["KUBERNETES_SERVICE_HOST"]
    host = f"[{host}]" if ":" in host else host
    port = int(os.environ.get("KUBERNETES_SERVICE_PORT_HTTPS", "443"))
    url = f"https://{host}:{port}/api/v1/namespaces/{namespace}/" + resource
    headers = {"Authorization": "Bearer " + (SA / "token").read_text().strip(),
               "Content-Type": "application/merge-patch+json" if patch else "application/json"}
    request = urllib.request.Request(url, None if body is None else json.dumps(body).encode(),
                                     headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
        urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=str(SA / "ca.crt"))))
    try:
        with opener.open(request, timeout=5) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        if missing and error.code == 404:
            return None
        detail = json.load(error)
        raise ApiError(error.code, detail.get("message", error.reason)) from error


@contextlib.contextmanager
def database():
    db = sqlite3.connect(Path(os.environ["CODEX_DESK_DATA_DIR"]) / "codex-tasks.db", timeout=3)
    try:
        with db:
            yield db
    finally:
        db.close()


def reservation(handle):
    with database() as db:
        row = db.execute("SELECT slot FROM kube_session_slots WHERE handle=?", (handle,)).fetchone()
    return row[0] if row else None


def pod_name(slot):
    return f"codex-slot-{slot:02d}"


def slot_pod(cfg, slot):
    pod = api("GET", "pods/" + pod_name(slot), missing=True)
    if pod:
        labels = pod["metadata"].get("labels", {})
        if (labels.get(PREFIX + "instance") != cfg["instance"] or labels.get(PREFIX + "slot") != str(slot)
                or labels.get(COMPONENT) != "session"):
            raise RuntimeError("Kubernetes slot ownership mismatch")
    return pod


def lookup(cfg, handle):
    slot = reservation(handle)
    pod = slot_pod(cfg, slot) if slot else None
    return pod if pod and pod["metadata"]["labels"].get(PREFIX+"session") == handle else None


@contextlib.contextmanager
def slot_lock(cfg, slot, nonblocking=False):
    with open(Path(cfg["io"]) / (pod_name(slot) + ".lock"), "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | (fcntl.LOCK_NB if nonblocking else 0))
        except BlockingIOError:
            yield False
            return
        yield True


def mounts(cfg, bindings):
    volumes, mounted = {}, []
    for source, dest, readonly in bindings:
        source = Path(source)
        if not source.is_absolute() or source.resolve(strict=True) != source:
            raise ValueError(f"Invalid Session volume source: {source}")
        roots = [p for p in cfg["claims"] if source.is_relative_to(p)]
        if not roots:
            raise ValueError(f"No persistent volume configured for {source}")
        root = max(roots, key=len)
        claim = cfg["claims"][root]
        volname = volumes.setdefault(claim, "volume-" + str(len(volumes)))
        mount = {"name": volname, "mountPath": str(dest), "readOnly": readonly}
        relative = Path(cfg.get("claimSubPaths", {}).get(root, "")) / source.relative_to(root)
        if relative.parts:
            mount["subPath"] = str(relative)
        mounted.append(mount)
    return [{"name": name, "persistentVolumeClaim": {"claimName": claim}} for claim, name in volumes.items()], mounted


def manifest(cfg, handle, generation, bindings, slot, codex_home=None):
    if cfg.get("jenkinsData"):
        bindings = bindings + [(cfg["jenkinsData"], "/data/jenkins", False)]
    if cfg.get("globalSkills"):
        bindings = bindings + [(cfg["globalSkills"], dest, True)
                               for dest in ("/root/.codex/skills", "/.codex/skills")]
    volumes, mounted = mounts(cfg, bindings)
    def mount_claim(storage, items):
        volume = next((v for v in volumes if v["persistentVolumeClaim"]["claimName"] == storage["claim"]), None)
        if volume is None:
            volume = {"name":"volume-"+str(len(volumes)),
                      "persistentVolumeClaim":{"claimName":storage["claim"]}}
            volumes.append(volume)
        for source, target, readonly in items:
            relative = Path(storage.get("subPath", ""))/source
            mounted.append({"name":volume["name"], "mountPath":str(target), "readOnly":readonly,
                            **({"subPath":str(relative)} if relative.parts else {})})

    if cfg.get("sshVolume"):
        mount_claim(cfg["sshVolume"], [("", "/root/.ssh", True)])
    if cfg.get("mcpVolume"):
        # Codex loads system config in both interactive and session-specific homes.
        # Bind its native token store and refresh locks together across replicas.
        items = [("config.toml", "/etc/codex/config.toml", True)]
        homes = {Path("/root/.codex")}
        if handle:
            if not codex_home or not Path(codex_home).is_absolute():
                raise ValueError("Managed MCP requires the session's Codex home")
            homes.add(Path(codex_home))
        for home in sorted(homes):
            items.extend((name, home/name, False) for name in (".credentials.json", "mcp-oauth-locks"))
        mount_claim(cfg["mcpVolume"], items)
    labels = {COMPONENT: "session", PREFIX+"instance": cfg["instance"], PREFIX+"session": handle,
              PREFIX+"generation": generation, PREFIX+"activity": "busy", PREFIX+"slot":str(slot)}
    boundary = 0
    for group in cfg["pools"]:
        boundary += group["size"]
        if slot <= boundary:
            selector = group["nodeSelector"]
            break
    else:
        raise ValueError("Slot is outside the configured pools")
    spec = {"restartPolicy": "Never", "automountServiceAccountToken": False, "terminationGracePeriodSeconds": 8,
            "nodeSelector": selector, "volumes": volumes,
            "containers": [{"name": "codex", "image": cfg["image"], "imagePullPolicy": cfg["imagePullPolicy"],
                            "command": ["python3", cfg["agent"], "/tmp", generation, cfg["releases"]],
                            "env": [{"name": "CODEX_POD_TRANSPORT", "value": "tls"},
                                    {"name": "PYTHONDONTWRITEBYTECODE", "value": "1"}],
                            "resources": cfg["resources"], "ports": [{"name": "agent", "containerPort": transport.PORT}],
                            "volumeMounts": mounted, "securityContext": {"allowPrivilegeEscalation": False,
                                "capabilities": {"drop": ["ALL"]}}}]}
    if cfg.get("imagePullSecrets"):
        spec["imagePullSecrets"] = [{"name": name} for name in cfg["imagePullSecrets"]]
    metadata = {"name":pod_name(slot), "labels":labels}
    if handle:
        spec["containers"][0]["readinessProbe"] = {
            "exec": {"command": ["python3", cfg["agent"], "--ready", generation]},
            "periodSeconds": 5, "timeoutSeconds": 3, "failureThreshold": 2,
        }
    if handle and cfg.get("globalSkills"):
        # A managed script may invoke another script using a legacy absolute
        # path, including through sh -c. Enforce the snapshot in the filesystem.
        snapshot = next(m for m in mounted if m["mountPath"] == "/home/jenkins/.codex/skills")
        aliases = {"/.codex/skills", "/root/.codex/skills"}
        managed = spec["containers"][0]
        managed["volumeMounts"] = [{**snapshot, "mountPath":m["mountPath"]} if m["mountPath"] in aliases else m
                                   for m in mounted]
        shell = {"name":"shell", "image":cfg["image"], "imagePullPolicy":cfg["imagePullPolicy"],
                 "command":shell_command(cfg), "securityContext":managed["securityContext"],
                 "env":[{"name":"PATH","value":cfg["releases"]+"/current:/usr/local/bin:/usr/bin:/bin"}],
                 "volumeMounts":[m for m in mounted if m["mountPath"] not in (transport.MOUNT,"/run/connect2cli-config")]}
        spec["containers"].append(shell)
        metadata["annotations"] = {"kubectl.kubernetes.io/default-container":"shell"}
    return {"apiVersion":"v1", "kind":"Pod", "metadata":metadata, "spec":spec}


def delete(pod):
    meta = pod["metadata"]
    api("DELETE", "pods/" + meta["name"], {"apiVersion":"v1", "kind":"DeleteOptions",
        "preconditions":{"uid":meta["uid"]}}, missing=True)
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline:
        current = api("GET", "pods/" + meta["name"], missing=True)
        if not current or current["metadata"]["uid"] != meta["uid"]:
            return
        time.sleep(.25)
    raise RuntimeError("Timed out waiting for Session Pod deletion")


def shell_command(cfg):
    return ["sh", "-ec", 'ln -sfn "$1/current/codex" /usr/local/bin/codex; exec sleep infinity', "shell", cfg["releases"]]


def standby(cfg, slot):
    bindings = []
    if cfg.get("slotSessions"):
        sessions = Path(cfg["slotSessions"]) / pod_name(slot)
        if sessions.resolve() != sessions:
            raise ValueError("Invalid standalone Session directory")
        sessions.mkdir(mode=0o700, parents=True, exist_ok=True)
        bindings = [(str(sessions), dest, False) for dest in ("/root/.codex/sessions", "/.codex/sessions")]
    bindings.append((cfg["releases"], cfg["releases"], True))
    pod = manifest(cfg, "", "", bindings, slot)
    labels = pod["metadata"]["labels"]
    del labels[PREFIX+"session"], labels[PREFIX+"generation"]
    labels[PREFIX+"activity"] = "idle"
    container = pod["spec"]["containers"][0]
    container.update({"command":shell_command(cfg), "env":[], "ports":[]})
    pod["metadata"]["annotations"] = {PREFIX+"pool-config": pool_revision(cfg)}
    return pod


def pool_revision(cfg):
    # Web revisions include the application PVC subPath. Idle shells mount the
    # CLI releases and common data only; they can keep serving through a Web update.
    settings = {key: cfg.get(key) for key in ("image", "imagePullPolicy", "imagePullSecrets", "resources",
                "releases", "slotSessions", "globalSkills", "jenkinsData", "sshVolume", "mcpVolume", "mcpConfigRevision")}
    sources = [Path(cfg[key]) for key in ("releases", "slotSessions", "globalSkills", "jenkinsData") if cfg.get(key)]
    settings["storage"] = {root: [claim, cfg.get("claimSubPaths", {}).get(root)]
                           for root, claim in cfg["claims"].items()
                           if any(source.is_relative_to(root) for source in sources)}
    return hashlib.sha256(json.dumps(settings, sort_keys=True).encode()).hexdigest()[:16]


def standby_needs_update(cfg, pod):
    if pod["metadata"]["labels"].get(PREFIX+"activity") != "idle":
        return False
    if pod["metadata"].get("annotations", {}).get(PREFIX+"pool-config") != pool_revision(cfg):
        return True
    paths = {m["mountPath"] for m in pod["spec"]["containers"][0].get("volumeMounts", [])}
    boundary = 0
    selector = {}
    for pool in cfg.get("pools", []):
        boundary += pool["size"]
        if int(pod["metadata"]["labels"][PREFIX+"slot"]) <= boundary:
            selector = pool["nodeSelector"]
            break
    container = pod["spec"]["containers"][0]
    jenkins_changed = False
    if cfg.get("jenkinsData"):
        claim = cfg["claims"][cfg["jenkinsData"]]
        volume_names = {v["name"] for v in pod["spec"].get("volumes", [])
                        if v.get("persistentVolumeClaim", {}).get("claimName") == claim
                        and not v["persistentVolumeClaim"].get("readOnly")}
        jenkins_changed = not any(m["mountPath"] == "/data/jenkins" and m["name"] in volume_names
                                  and not m.get("readOnly") and not m.get("subPath") and not m.get("subPathExpr")
                                  for m in container.get("volumeMounts", []))
    return (container["command"] != shell_command(cfg) or container["image"] != cfg["image"] or pod["spec"].get("nodeSelector", {}) != selector
            or jenkins_changed
            or (cfg.get("globalSkills") and "/.codex/skills" not in paths)
            or (cfg.get("slotSessions") and "/root/.codex/sessions" not in paths))


def agent_status(pod):
    return next((c for c in pod["status"].get("containerStatuses", []) if c["name"] == "codex"), {})


def agent_exited(pod):
    return pod["status"].get("phase") in TERMINAL or "terminated" in agent_status(pod).get("state", {})


def agent_ready(pod):
    agent = agent_status(pod)
    return (not pod["metadata"].get("deletionTimestamp") and pod["status"].get("phase") == "Running"
            and bool(pod["status"].get("podIP")) and agent.get("ready")
            and "running" in agent.get("state", {}))


def ensure(cfg, handle, bindings, codex_home=None):
    slot = reservation(handle)
    if not slot:
        raise RuntimeError("Session has no Kubernetes slot reservation")
    with slot_lock(cfg, slot):
        if reservation(handle) != slot:
            raise RuntimeError("Session slot reservation expired")
        pod = slot_pod(cfg, slot)
        if pod:
            owner = pod["metadata"]["labels"].get(PREFIX+"session")
            if owner and owner != handle:
                raise RuntimeError("Kubernetes slot belongs to another Session")
            if not owner or agent_exited(pod) or pod["metadata"].get("deletionTimestamp"):
                delete(pod)
                pod = None
        if not pod:
            pod = api("POST", "pods", manifest(cfg, handle, uuid.uuid4().hex, bindings, slot, codex_home))
    generation = pod["metadata"]["labels"][PREFIX + "generation"]
    deadline = time.monotonic() + cfg.get("startupSeconds", 180)
    while time.monotonic() < deadline:
        if agent_ready(pod):
            return generation
        if agent_exited(pod) or pod["metadata"].get("deletionTimestamp"):
            break
        time.sleep(.5)
        current = lookup(cfg, handle)
        if not current or current["metadata"]["uid"] != pod["metadata"]["uid"]:
            raise RuntimeError("Session Pod was replaced during startup")
        pod = current
    messages = [c.get("message", "") for c in pod["status"].get("conditions", []) if c.get("status") == "False"]
    raise RuntimeError("Session Pod did not start: " + (" ".join(messages) or pod["status"].get("phase", "unknown")))


def endpoint(cfg, handle, generation):
    pod = lookup(cfg, handle)
    if not pod or pod["metadata"]["labels"][PREFIX+"generation"] != generation or agent_exited(pod):
        return None
    if not agent_ready(pod):
        raise RuntimeError("Session agent is not ready yet")
    return pod["status"]["podIP"]


def release(cfg, handle, reservation_id, *, nonblocking=False):
    slot = reservation(handle)
    if not slot:
        return
    with slot_lock(cfg, slot, nonblocking=nonblocking) as locked:
        if not locked:
            return
        with database() as db:
            if not db.execute("SELECT 1 FROM kube_session_slots WHERE slot=? AND handle=? AND reservation_id=? AND releasing=1",
                              (slot, handle, reservation_id)).fetchone():
                return
        pod = slot_pod(cfg, slot)
        if pod and pod["metadata"]["labels"].get(PREFIX+"session") == handle:
            delete(pod)
            pod = None
        if pod and pod["metadata"]["labels"].get(PREFIX+"session"):
            raise RuntimeError("Refusing to recycle another Session's slot")
        if not pod and slot <= cfg["poolSize"]:
            api("POST", "pods", standby(cfg, slot))
        with database() as db:
            db.execute("DELETE FROM kube_session_slots WHERE slot=? AND handle=? AND reservation_id=? AND releasing=1",
                       (slot, handle, reservation_id))
        return True


def recover_releases(cfg):
    with database() as db:
        rows = db.execute("SELECT handle,reservation_id FROM kube_session_slots WHERE releasing=1 AND release_started_at<?",
                          (int(time.time()*1000)-90000,)).fetchall()
    for handle, reservation_id in rows:
        release(cfg, handle, reservation_id, nonblocking=True)


def inventory(cfg):
    query = urllib.parse.urlencode({"labelSelector": COMPONENT + "=session," + PREFIX + "instance=" + cfg["instance"]})
    pods = api("GET", "pods?" + query)["items"]
    by_slot = {int(p["metadata"]["labels"][PREFIX+"slot"]):p for p in pods}
    with database() as db:
        reserved = dict(db.execute("SELECT slot, handle FROM kube_session_slots"))
    for slot in range(1, cfg["poolSize"]+1):
        pod = by_slot.get(slot)
        if slot in reserved or (pod and pod["status"].get("phase") not in TERMINAL and not standby_needs_update(cfg, pod)):
            continue
        with slot_lock(cfg, slot, nonblocking=True) as locked:
            if not locked:
                continue
            with database() as db:
                if db.execute("SELECT 1 FROM kube_session_slots WHERE slot=?", (slot,)).fetchone():
                    continue
            pod = slot_pod(cfg, slot)
            if pod and (pod["status"].get("phase") in TERMINAL or standby_needs_update(cfg, pod)):
                delete(pod)
                pod = None
            if not pod:
                pod = api("POST", "pods", standby(cfg,slot))
            by_slot[slot] = pod
    for slot in list(by_slot):
        if slot <= cfg["poolSize"] or slot in reserved:
            continue
        with slot_lock(cfg, slot, nonblocking=True) as locked:
            if locked:
                pod = slot_pod(cfg, slot)
                if pod and pod["metadata"]["labels"][PREFIX+"activity"] == "idle":
                    delete(pod)
                    del by_slot[slot]
    # Admit a new Session only to a recently observed, Ready standby Pod. A
    # machine without a healthy standby must not consume work for another node.
    ready = [slot for slot,pod in by_slot.items() if slot <= cfg["poolSize"]
             and pod["metadata"]["labels"].get(PREFIX+"activity") == "idle"
             and not pod["metadata"].get("deletionTimestamp")
             and any(c["type"] == "Ready" and c["status"] == "True" for c in pod["status"].get("conditions", []))]
    now = int(time.time()*1000)
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        maintenance = db.execute("SELECT json_extract(value,'$.kind') FROM metadata WHERE key='platform_maintenance' AND json_extract(value,'$.expiresAt')>strftime('%Y-%m-%dT%H:%M:%fZ','now')").fetchone()
        if maintenance and maintenance[0] == "recovery_checkpoint":
            return {"backend":"kubernetes", "capacity":cfg["poolSize"], "maintenance":True}
        db.execute("DELETE FROM kube_idle_slots")
        db.executemany("INSERT INTO kube_idle_slots(slot,observed_at) VALUES (?,?)", [(slot,now) for slot in ready])
    result = []
    for slot,pod in sorted(by_slot.items()):
        result.append({"name":pod["metadata"]["name"], "phase":pod["status"].get("phase"),
            "node":pod["spec"].get("nodeName"), "slot":slot, "ready":agent_ready(pod),
            "activity":"busy" if slot in reserved else pod["metadata"]["labels"][PREFIX+"activity"]})
    return {"backend":"kubernetes", "namespace":(SA/"namespace").read_text().strip(), "capacity":cfg["poolSize"],
            "busy":len(reserved), "idle":sum(slot not in reserved for slot in ready), "pods":result}
