# Kubernetes 执行池

在仓库根目录运行以下命令即可部署或更新本机实例。

```sh
./deploy.sh
```

在其他机器上打开 `http://宿主机IP:8092/`，使用现有账号登录。首次部署从 8091 读取基础镜像和初始文件。后续部署从 8092 的本地镜像、独立项目与配置启动，在宿主机 IPv4 地址提供服务，并验证 Web 和 10 个执行 Pod 就绪。首次安装使用本机的 Podman、kubectl、kind、rsync、Python 3 和用户级 systemd。需要手动指定镜像来源时可用 `./deploy.sh --source 容器名`。

本机 context 为 `kind-connect2cli`，namespace 为 `connect2cli`。查看每个位置的运行阶段、节点和占用情况可运行：

```sh
kubectl --context kind-connect2cli -n connect2cli get pods -L connect2cli.io/activity
```

领取位置和创建 Turn 共用一个 SQLite 事务。十个位置都已分配时，新任务留在持久队列，已有 Session 的后台检查仍能继续。空闲 Pod 运行等待进程。分配时，控制面按 Kubernetes UID 校验并替换同名 Pod，让新 Pod 挂载该 Session 专属的工作区、配置和只读 Skill 快照。Pod 替换期间该位置会短暂处于创建中。完成、重置或达到空闲回收条件后，控制面释放原运行实例并补回空闲 Pod。后台进程、待处理回查或已连接的交互 CLI 会继续占用位置。

## 部署和数据

源镜像来自 8091 的服务容器。控制面通过 ServiceAccount 调用 Kubernetes API，任务 Pod 关闭 ServiceAccount token 自动挂载。命令、终端流和后台进程检查通过 Pod IP 通信，Skill 回调连接控制面的 Pod IP。两端使用每个 Session 独立的双向 TLS 证书，回调还校验本次 CLI 的临时令牌。

本机的卷内容在 `~/.local/state/connect2cli-pods-8092/`。控制面从 `config/config.toml` 和 `config/auth.json` 初始化各 Session 的配置。宿主机的 `~/aiplatform/.codex/skills` 是 8092 的 Skill 维护目录，空闲执行 Pod 通过实例卷只读挂到 `/.codex/skills` 和 `/root/.codex/skills`。手工 `kubectl exec` 的默认容器读取实时内容。领取任务后，同一 Pod 的 `shell` 容器供手工使用，`codex` 容器运行托管 CLI。托管容器把这两个兼容路径和 `$CODEX_HOME/skills` 都指向首轮冻结的快照，因此旧脚本使用绝对路径时也能复现。每次启动 CLI 时，控制面向官方 npm 查询最新稳定版，校验 CLI 和 daemon 包后发布到 `releases/`。更新失败会向本轮启动报告错误。

Pod 中的 `~/.codex/sessions` 和 `/.codex/sessions` 都映射到 Pod 外。空闲时，手工 CLI 的会话写入宿主机 `runtime/slot-sessions/codex-slot-NN/`。领取任务后，这两个路径和任务的 `$CODEX_HOME/sessions` 都指向 `runtime/bridge-sessions/.bridge-codex-home/sessions/<session-id>/sessions/`。任务自己的 CLI 索引与状态也在同一 Session 的持久卷中。Pod 被删除后，新 Pod 重新挂载原目录。已经落盘的对话可续用，正在执行的进程会中断。

每个产生对话记录的托管 Attempt 结束时，控制面把 rollout 文件独立保存到 `data/sessions/<task-id>/session-history/<session-key-hash>/`。归档和空闲回收时也会保留对话记录。每份副本带 SHA-256；重连时如果运行文件与副本分叉，系统保留冲突文件并从已校验的副本恢复。本地 PV 支持 Pod 删除后的恢复，整机或磁盘故障需要异机备份。已归档任务的 Codex CLI 页签从 `data/sessions/<task-id>/interactive-cli/` 读取封存记录，回放占用零个执行位置。点击「恢复并重新连接 CLI」时，平台先预留位置并等待远端 CLI 启动，再恢复归档状态。执行池满或启动失败时，任务保留在归档列表。

升级通过平台维护租约和新控制面的健康检查完成交接，期间暂停新写入。后台进程通过独立的异步检查更新状态，某个 Pod 无法访问时按该执行退避。

本机的代码版本放在 `app-releases/`。登录配置保存在 `web.env`，首次部署会在文件缺失时生成凭据。宿主机由用户级 systemd 服务 `connect2cli-k8s-port-forward` 监听 `0.0.0.0:8092`。

8092 的 `connection` MCP 配置和 OAuth 登录保存在宿主机 `~/.local/state/connect2cli-pods-8092/mcp/`。执行 Pod 通过同一个实例卷读取系统级 Codex 配置，并共享凭据文件和刷新锁。手工 CLI、托管任务以及重建的 Pod 均使用这份登录。修改 MCP 服务器配置后，运行 `./deploy.sh` 更新 Pod 的配置挂载。需要重新授权时，在宿主机运行以下命令。

```sh
CODEX_HOME="$HOME/.local/state/connect2cli-pods-8092/mcp" codex mcp login connection
```

## 本机挂载与维护入口

`./deploy.sh` 在宿主机通过锁文件安装前端依赖并按源码版本构建。前端工具链使用 Node 22.22 至 26.x，优先读取 `FRONTEND_NODE_BINARY` 或本仓库的 `.tools/node/bin/node`。首次安装及依赖更新需要 npm registry 可用。Web 入口和 Vite manifest 随应用版本一起发布。按内容命名的 JS/CSS 保存在 `~/.local/state/connect2cli-pods-8092/workbench/assets/`，通过实例卷只读挂到 Web 的 `/opt/connect2cli/public/frontend/assets/`，旧标签页可以继续按需加载之前的资源。空闲执行 Pod 按其实际镜像、存储和调度配置更新，单独发布工作台时可保留原 Pod。

8092 使用两个本地 PVC。`c2c-instance` 承载项目、Skill、SSH、SQLite 和会话。Kubernetes 按容器分别挂载所需子目录。`c2c-jenkins` 使用独立磁盘，整卷挂到 `/data/jenkins`。两个 PVC 均采用 `Retain`。本机常用路径如下。

| 宿主机维护入口 | Pod 内的用途 |
| --- | --- |
| `~/aiplatform/` | 独立项目和 Bridge 对应 `/home/jenkins/premium_robot` 和 `/home/jenkins/connect2cli-bridge`。任务按工作区挂载。 |
| `~/aiplatform/.codex/skills/` | 手工 CLI 通过 `/root/.codex/skills` 和 `/.codex/skills` 只读访问。托管任务使用各自冻结的 Skill 快照。 |
| `~/aiplatform/.ssh/` | 执行 Pod 的 `/root/.ssh`，空闲、忙碌及手工容器均只读。录制、任务定位等 Skill 沿用其 SSH 路径。 |
| `~/sessionstorage/` | `tasks/<task-id>/` 保存归档和回放，`runtime/` 保存实时会话与快照，`workspaces/` 对应独立任务工作区。 |
| `~/data/connect2cli-8092/jenkins/` | 控制面及全部执行容器读写 `/data/jenkins`。本机将 Jenkins 文件放在独立物理盘，SQLite 留在系统盘。 |

`~/aiplatform` 和 `~/sessionstorage` 下的维护入口使用宿主机符号链接。节点实际绑定 `~/.local/state/connect2cli-pods-8092` 和 Jenkins 实体目录。挂载采用目录级绑定，在同一目录中原子更换 SSH 文件或更新 Skill 后，手工容器可直接读取。托管中的任务继续使用本轮已冻结的 Skill 版本。

首次从 8091 复制录制 Skill 的业务密钥、公钥、匹配该密钥的 SSH 主机配置和 `known_hosts`。目录权限为 `0700`，私钥为 `0400`。需要更新密钥或添加受信任的主机时，在 8092 的宿主机 SSH 目录维护。10 个执行位置使用同一 SSH 身份。运行 `kubectl --context kind-connect2cli -n connect2cli exec codex-slot-01 -- ssh -G git.agoralab.co` 可在本地检查所选身份。

8091 与 8092 各自维护项目、Skill、SSH、数据库和 Jenkins 文件。此次将 8091 的 Jenkins 数据全量复制到 8092，路径冲突时保留 8092 已有文件。后续同步由操作者显式从 8091 向 8092 发起。Pod 回收后，Jenkins 业务文件保留；测试输出可按 Run 从宿主机管理。宿主机的旧入口 `~/.local/state/connect2cli-pods-8092/jenkins` 指向当前数据盘。全新部署可用 `./deploy.sh --jenkins-dir /独立目录` 选择存储，部署脚本会记录绑定位置。

## 接入其他机器

当前 kind 集群的 API 监听本机回环地址，现有 PV 也绑定本机节点。在可路由的多机 Kubernetes 集群中加入目标机器作为 worker，为节点打业务标签。控制面与任务之间需要可互通的 Pod 网络。向节点可访问的镜像仓库发布同一镜像并在 `--image` 指定 digest，私有仓库通过 `--image-pull-secret` 指定 namespace 内的凭据。

用 `--claims claims.json` 传入已准备并填充数据的 PVC 名称映射。该模式直接引用这些 PVC。下列是名称示例。

```json
{
  "app": "c2c-app", "config": "c2c-config", "skills": "c2c-skills",
  "data": "c2c-data", "runtime": "c2c-runtime", "io": "c2c-io",
  "releases": "c2c-releases", "workspace": "c2c-workspace",
  "sessions": "c2c-sessions", "project": "c2c-project", "bridge": "c2c-bridge",
  "jenkins": "c2c-jenkins", "ssh": "c2c-skill-ssh"
}
```

SQLite 所在的 `data` 卷只由控制面挂载，适合使用 RWO 块存储。跨节点读写的 `runtime`、`workspace`、`sessions`、`project`、`io`、`releases` 和 `jenkins` 使用支持 POSIX 文件语义和多节点挂载的 RWX 存储。`app` 和全局 `skills` 卷需支持执行节点跨机只读挂载。控制面从配置卷读取认证，再按 Session 分发。使用录制 Skill 时，在 `ssh` 卷中放入 8092 的 SSH 目录内容，并允许执行节点跨机只读挂载。

`--pools pools.json` 为各组分别设置位置数和节点选择器。例如保留本机 10 个，并为另一台 worker 增加 4 个。

```json
[
  {"size": 10, "nodeSelector": {"connect2cli.io/machine": "local"}},
  {"size": 4, "nodeSelector": {"connect2cli.io/machine": "worker-b"}}
]
```

配置中的标签需要与节点上的标签一致。每个执行 Pod 默认申请 100m CPU 和 256Mi 内存，使用 `--session-resources` 设置符合业务负载的 Kubernetes requests 和 limits。调整已有位置的节点归属前先让相关 Session 完成或释放。
