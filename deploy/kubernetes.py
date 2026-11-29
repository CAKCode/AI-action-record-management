#!/usr/bin/env python3
"""Render Kubernetes objects using local persistent volumes or existing CSI claims."""
import argparse
import hashlib
import json
from pathlib import Path

APP = "/opt/connect2cli"
STATE = "/srv/c2c"
PROJECT = "/home/jenkins/premium_robot"
BRIDGE = "/home/jenkins/connect2cli-bridge"
SESSIONS = "/home/jenkins/codex-task-sessions"
JENKINS_DATA = "/data/jenkins"
COMPONENT = "app.kubernetes.io/component"


def render(args):
    namespace = args.namespace
    labels = {COMPONENT: "control", "app.kubernetes.io/name": "connect2cli"}
    documents = []

    def add(kind, name, *, version="v1", cluster=False, **fields):
        obj = {"apiVersion": version, "kind": kind, "metadata": {"name": name}}
        if not cluster:
            obj["metadata"]["namespace"] = namespace
        obj.update(fields)
        documents.append(obj)

    # mount name, absolute path as seen by the controller, read-only for controller
    layout = [
        ("app", APP, True), ("config", STATE+"/config", True), ("skills", STATE+"/config/skills", True),
        ("data", STATE+"/data", False), ("runtime", STATE+"/runtime", False), ("io", STATE+"/io", False),
        ("releases", STATE+"/releases", False), ("workspace", STATE+"/workspace", False),
        ("sessions", SESSIONS, False), ("project", PROJECT, False), ("bridge", BRIDGE, True),
        ("jenkins", JENKINS_DATA, False),
    ]
    if args.shared_workbench_assets:
        layout.append(("workbench-assets", APP+"/public/frontend/assets", True))
    add("Namespace", namespace, cluster=True)
    add("ServiceAccount", "connect2cli-controller")
    add("Role", "connect2cli-sessions", version="rbac.authorization.k8s.io/v1",
        rules=[{"apiGroups":[""], "resources":["pods"], "verbs":["get", "list", "create", "delete", "patch"]}])
    add("RoleBinding", "connect2cli-sessions", version="rbac.authorization.k8s.io/v1",
        subjects=[{"kind":"ServiceAccount","name":"connect2cli-controller","namespace":namespace}],
        roleRef={"apiGroup":"rbac.authorization.k8s.io","kind":"Role","name":"connect2cli-sessions"})

    state = args.state.resolve()
    roots = {name: state/name for name, _, _ in layout}
    if args.shared_workbench_assets:
        roots["workbench-assets"] = state/"workbench/assets"
    projects = state/"projects"
    roots.update(project=(args.project or projects/"premium_robot").resolve(),
                 bridge=(args.bridge or projects/"connect2cli-bridge").resolve(),
                 skills=(args.skills or projects/".codex/skills").resolve(),
                 ssh=projects/".ssh")
    mcp_home = state/"mcp"
    if not args.claims and mcp_home.exists():
        for name in ("config.toml", ".credentials.json", "mcp-oauth-locks"):
            path = mcp_home/name
            if path.resolve(strict=True) != path or not (path.is_dir() if name == "mcp-oauth-locks" else path.is_file()):
                raise ValueError(f"Invalid MCP storage path: {path}")
        roots["mcp"] = mcp_home
    if args.jenkins_dir:
        roots["jenkins"] = args.jenkins_dir.resolve()
    if args.app_revision:
        roots["app"] = state/"app-releases"/args.app_revision
    prefixes = {}
    if args.claims:
        claims = json.loads(args.claims.read_text())
        required = {name for name, _, _ in layout}
        if set(claims) - {"ssh", "mcp"} != required:
            raise ValueError("Specify the existing PVC for each volume in the layout")
    else:
        if not args.local_node:
            raise ValueError("Specify --local-node or --claims")
        claims = {}
        local_volumes = {}
        for name, directory in roots.items():
            if directory.is_relative_to(state) and name != "jenkins":
                claim, path, ro = "c2c-instance", state, False
                prefixes[name] = str(directory.relative_to(state))
            else:
                claim, path, ro = "c2c-" + name, directory, name in {"bridge","skills","ssh","app"}
            claims[name] = claim
            local_volumes[claim] = (path, ro)
        for claim, (path, ro) in local_volumes.items():
            pv = namespace + "-" + claim
            access = ["ReadOnlyMany" if ro else "ReadWriteOnce"]
            add("PersistentVolume", pv, cluster=True, spec={
                "capacity":{"storage":"1Gi"}, "volumeMode":"Filesystem", "accessModes":access,
                "persistentVolumeReclaimPolicy":"Retain","storageClassName":"",
                "claimRef":{"namespace":namespace,"name":claim}, "local":{"path":str(path)},
                "nodeAffinity":{"required":{"nodeSelectorTerms":[{"matchExpressions":[
                    {"key":"kubernetes.io/hostname", "operator":"In", "values":[args.local_node]}]}]}}})
            add("PersistentVolumeClaim", claim, spec={"storageClassName":"","volumeName":pv,
                "accessModes":access,"resources":{"requests":{"storage":"1Gi"}}})
    groups = [{"size":args.pool_size, "nodeSelector":args.session_selector or
               ({"kubernetes.io/hostname":args.local_node} if args.local_node else {})}]
    if args.pools:
        groups = json.loads(args.pools.read_text())
    if not isinstance(groups,list) or not groups or any(
            not isinstance(g,dict) or type(g.get("size")) is not int or not 1 <= g["size"] <= 256
            or not isinstance(g.get("nodeSelector"),dict)
            or not all(isinstance(k,str) and isinstance(v,str) for k,v in g["nodeSelector"].items())
            for g in groups) or sum(g["size"] for g in groups)>256:
        raise ValueError("Configure up to 256 slots in groups with size and nodeSelector")
    size = sum(g["size"] for g in groups)
    config = {
        "backend":"kubernetes","instance":hashlib.sha256(namespace.encode()).hexdigest()[:12],
        "image":args.image,"imagePullPolicy":args.pull_policy,"agent":APP+"/bin/pod/agent.py",
        "releases":STATE+"/releases","io":STATE+"/io","tools":[APP, STATE+"/releases"],
        "globalSkills":STATE+"/config/skills","slotSessions":STATE+"/runtime/slot-sessions",
        "jenkinsData":JENKINS_DATA,
        "claims":{mount:claims[name] for name,mount,_ in layout
                  if name in {"app","runtime","io","workspace","project","sessions","releases","skills","jenkins"}},
        "apiUrl":"http://connect2cli-web:8091","pools":groups,
        "poolSize":size, "resources":args.session_resources,"imagePullSecrets":args.image_pull_secret,
    }
    config["claimSubPaths"] = {mount: prefixes[name] for name, mount, _ in layout
                               if name in prefixes and mount in config["claims"]}
    if "mcp" in claims:
        config["mcpVolume"] = {"claim":claims["mcp"], "subPath":prefixes.get("mcp", "")}
        if not args.claims:
            config["mcpConfigRevision"] = hashlib.sha256((mcp_home/"config.toml").read_bytes()).hexdigest()[:16]
    if "ssh" in claims:
        config["sshVolume"] = {"claim": claims["ssh"], "subPath": prefixes.get("ssh", "")}
    add("ConfigMap","connect2cli-runtime",data={"kube.json":json.dumps(config,indent=2)})
    env = {"HOST":"0.0.0.0","PORT":"8091","CODEX_ALLOW_ROOT_EXECUTION":"1","CODEX_SESSION_POD_BACKEND":"kubernetes",
           "CODEX_SESSION_POD_CONFIG":"/etc/connect2cli/kube.json","CODEX_DESK_DATA_DIR":STATE+"/data",
           "CODEX_DESK_RUNTIME_DIR":STATE+"/runtime","CODEX_SOURCE_HOME":STATE+"/config","SOURCE_CODEX_HOME":STATE+"/config",
           "CODEX_TASK_WORKSPACE_ROOTS":STATE+"/workspace:"+PROJECT,"CODEX_TASK_SESSIONS_DIR":SESSIONS,
           "CODEX_JENKINS_DATA_DIR":JENKINS_DATA,
           "CODEX_TASK_BRIDGE_ROOT":BRIDGE,"CODEX_TASK_REAL_CODEX_BIN":STATE+"/releases/current/codex",
           "PYTHONDONTWRITEBYTECODE":"1","NO_PROXY":"registry.npmjs.org,localhost,127.0.0.1,.svc",
           "no_proxy":"registry.npmjs.org,localhost,127.0.0.1,.svc"}
    env["CONNECT2CLI_POOL_SIZE"] = str(size)
    # Keep the query/diagnostic Service routable while admission is paused.
    # The Worker and the /run API continue to use the full /api/ready decision.
    probe = ("import os,sys,json,base64,urllib.request as u;"
             "c=(os.environ['CODEX_DESK_AUTH_USER']+':'+os.environ['CODEX_DESK_AUTH_PASSWORD']).encode();"
             "r=u.Request('http://127.0.0.1:8091/api/health',headers={'Authorization':'Basic '+base64.b64encode(c).decode()});"
             "d=json.load(u.build_opener(u.ProxyHandler({})).open(r,timeout=3));"
             "sys.exit(0 if d['ok'] else 1)")
    volume_names = {claim: "storage-"+str(i) for i, claim in enumerate(dict.fromkeys(claims[n] for n,_,_ in layout))}
    volumes = [{"name":name,"persistentVolumeClaim":{"claimName":claim}} for claim,name in volume_names.items()]
    mounts = [{"name":volume_names[claims[name]],"mountPath":dest,"readOnly":ro,
               **({"subPath":prefixes[name]} if name in prefixes else {})} for name,dest,ro in layout]
    container = {"name":"web","image":args.image,"imagePullPolicy":args.pull_policy,
                 "command":["sh",APP+"/start-supervised.sh"],"workingDir":APP,
                 "ports":[{"name":"web","containerPort":8091}],
                 "envFrom":[{"secretRef":{"name":"connect2cli-login"}}],
                 "env":[{"name":k,"value":v} for k,v in env.items()] + [
                     {"name":"CONNECT2CLI_CONTROL_IP","valueFrom":{"fieldRef":{"fieldPath":"status.podIP"}}}],
                 "volumeMounts":mounts+[{"name":"config-k8s","mountPath":"/etc/connect2cli","readOnly":True}],
                 "readinessProbe":{"exec":{"command":["python3","-c",probe]},"periodSeconds":6,"timeoutSeconds":5},
                 "resources":{"requests":{"cpu":"100m","memory":"192Mi"}}}
    podspec = {"serviceAccountName":"connect2cli-controller","shareProcessNamespace":True,
               "containers":[container],"terminationGracePeriodSeconds":30,
               "volumes":volumes+[{"name":"config-k8s","configMap":{"name":"connect2cli-runtime"}}]}
    if args.image_pull_secret:
        podspec["imagePullSecrets"] = [{"name":n} for n in args.image_pull_secret]
    add("Deployment","connect2cli-web",version="apps/v1",spec={"replicas":args.replicas,
        "strategy":{"type":"Recreate"},"selector":{"matchLabels":labels},
        "template":{"metadata":{"labels":labels,"annotations":{"connect2cli.io/config-revision":
            hashlib.sha256(json.dumps(config,sort_keys=True).encode()).hexdigest()[:16]}},"spec":podspec}})
    add("Service","connect2cli-web",spec={"selector":labels,"ports":[{"name":"web","port":8091,"targetPort":"web"}]})
    return {"apiVersion":"v1","kind":"List","items":documents}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--shared-workbench-assets", action="store_true", help="Mount retained frontend chunks read-only on Web")
    parser.add_argument("--app-revision", help="Prepared local application revision")
    parser.add_argument("--namespace", default="connect2cli")
    parser.add_argument("--state", type=Path, default=Path.home()/".local/state/connect2cli-pods-8092")
    parser.add_argument("--project", type=Path)
    parser.add_argument("--bridge", type=Path)
    parser.add_argument("--skills", type=Path)
    parser.add_argument("--jenkins-dir", type=Path, help="Host directory backing /data/jenkins on the local node")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--local-node", help="kubernetes.io/hostname of the node hosting local volumes")
    mode.add_argument("--claims", type=Path, help="JSON map of logical volume names to pre-provisioned PVCs")
    parser.add_argument("--image", required=True, help="Preloaded image name or registry reference pinned by digest")
    parser.add_argument("--pull-policy", choices=["Never","IfNotPresent","Always"], default="IfNotPresent")
    parser.add_argument("--image-pull-secret", action="append", default=[])
    parser.add_argument("--pools", type=Path, help="JSON array of slot groups with size and nodeSelector")
    parser.add_argument("--session-selector", type=json.loads, default={})
    parser.add_argument("--session-resources", type=json.loads, default={"requests":{"cpu":"100m","memory":"256Mi"}})
    parser.add_argument("--pool-size", type=int, default=10, choices=range(1,257), metavar="1..256")
    parser.add_argument("--replicas", choices=[0,1], type=int, default=1)
    print(json.dumps(render(parser.parse_args()),indent=2))
