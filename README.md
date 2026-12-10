# AI质量平台

面向测试团队的 AI 测试工作台，由 Codex 遵循业务 Skill 推进需求分析、测试点与 Case 设计、自动化用例编写、测试执行、失败分析和代码交付。每次工作以持久 Task 承载，测试设计、代码、执行结果和报告可以关联追溯。

一个 Task 始终指向一个当前最新的 Session，可以连续执行多个 Turn；中断或归档恢复只继续这个最新 Session。需要清空上下文时可 Reset 并保留 Task 配置、ID 和历史，需要完全独立的任务时使用 New 创建新 Task。

## 项目描述卡片

| 项目 | 内容 |
| --- | --- |
| **项目名称** | AI质量平台 |
| **项目定位** | AI 驱动的测试规划与执行工作台，把提测文档和自然语言目标转化为可执行、可恢复、可审计的测试工作流 |
| **核心问题** | 需求与用例覆盖难追溯，长时间测试容易中断，失败分析与报告、日志、媒体分散 |
| **核心能力** | AI 需求分析、测试点导图与具名 Case 设计、pytest 用例编写与 Review、回归与失败重跑、失败分析、分支交付，以及 Task 生命周期和报告媒体归档 |
| **工程重点** | 幂等操作、进程身份校验、任务续跑、失败重跑、证据链、SQLite WAL、SHA-256 完整性校验和安全路径边界 |
| **技术栈** | Node.js、SQLite、WebSocket、PTY、React、TypeScript、Vite、Ant Design、TanStack Query、React Router、xterm.js、Node Test Runner |
| **展示入口** | [作品介绍](docs/PROJECT_SHOWCASE.md) · [流程示意](#页面与流程示意) · [架构设计](docs/ARCHITECTURE.md) · [API 参考](docs/API.md) |

## AI 测试

AI 负责遵循业务 Skill 分析需求、设计与编写测试、调用实际测试命令和整理结论；平台负责独立执行、持续观察、证据登记和结果展示。业务 Skill 提供测试入口、环境约束、断言与清理规范，项目分类和测试类型用于归属及展示，具体流程由任务目标与 Skill 决定。

| 场景 | AI 推进的工作 | Task 中可查看的结果 |
| --- | --- | --- |
| Feature 测试 | 读取提测文档，检查已有覆盖，列齐测试点和 Case 名称，复用或补写 pytest，Review、聚焦验证后交付临时分支 | 需求与 Case 映射、可缩放搜索的导图及 Case 清单、实际 NodeID、验证报告、交付分支和 Commit |
| 回归与版本验证 | 按业务范围收集选集、规划测试轮次、执行测试、按要求重跑失败项，并汇总首轮与重跑结果；版本周期可按计划创建独立 Task | 测试进度、Pass/Fail/Skip、首轮与 Rerun、pytest HTML、日志及视频；部署流程由相应业务 Skill 执行 |
| 失败分析 | 结合 Case 脚本、报告和日志定位失败，将同类问题归并，整理复现步骤、证据、结论及待确认项 | 结构化分析卡片、完整分析 HTML/Markdown 和关联的真实执行证据 |

### Feature 测试分步流程

```text
需求分析 → 测试点与 Case 设计 → 设计文件登记与导图预览
        → Case 编写或复用 → Review → 实际验证 → 临时分支交付
```

先列齐具名 Case，再写代码；设计文件必须登记并归档到 Task。任务摘要中的 Feature 卡片提供导图小窗、放大预览、Case 清单，以及可复制的交付分支和 Commit；测试信息继续展示真实统计和 HTML，业务轨迹保留原有事件时间线。

交付分支统一为 `temp/版本号-业务名`，例如 `temp/3.19.1-order-service`，不保留括号、不追加 Task ID。交付前检查受检代码、Review 与验证证据，推送后核对远端 Commit。完整约定见 [Feature Task 分步流程](docs/FEATURE_TASK_WORKFLOW.md)。

### 使用示例与跨业务接入

在 Web 创建 Task，填写项目、目标与允许的工作目录，选择 Feature 或回归类型后启动。Feature 任务选择 `session-clone` 独立源码模式，将仓库和基线写入目标。目标可以这样填写；文档路径、仓库、基线和业务 Skill 均需替换为实际可访问的值：

```text
在当前 Task 完成 order-service 3.19.1 的 Feature 测试。
提测文档：/srv/requirements/order-service-3.19.1.md
源码仓库：/srv/repos/order-service；基线：test/3.19.1。
遵循已安装的本业务测试 Skill 和 write-readable-pytest-cases。
先读取需求及已有覆盖，列齐测试点、Case 名称与预期，
把设计文件登记到本 Task，提供导图及 Case 清单预览，再编写或复用用例。
完成需求与断言 Review，实际执行适用验证，保留失败、手工项和环境缺口。
交付到 temp/3.19.1-order-service，登记实际推送的 Commit。
```

Bridge、聊天机器人和 CI 通过 [Task HTTP API](docs/API.md#任务接口) 创建、运行和查询任务；Feature 创建参数使用 `testType=feature`、`workspaceMode=session-clone`。测试由平台自有运行时执行，平台启动无需 Bridge 源码。新业务准备实际业务 Skill，接入执行登记与标准报告卡片即可复用页面，见 [跨业务接入指南](docs/TASK_PLATFORM_REPORTING.md#business-integration)和[订单服务示例](docs/examples/task-reporting/README.md)。

测试设计数、收集数和工作阶段分别记录；Pass/Fail 以实际执行及已登记报告为依据。不能执行或尚未覆盖的内容记录为缺口，最终代码交付以远端核验为准。

## 作品介绍

AI质量平台把一次测试请求从需求与 Case 设计、排队执行、后台测试、报告生成、失败重跑到代码交付与归档串成一条可追溯的 Task 生命周期。平台同时提供 Web 控制面和 HTTP API，覆盖任务 Session、版本周期、Skills、运行库存、业务轨迹、操作审计、备份和恢复检查点。

它重点解决长时间任务容易中断、测试结果难留证据、报告和媒体分散在不同目录的问题：后台命令通过 PID/LOG/DONE/STATE/META 登记，Worker 在 Codex 退出后继续观察；pytest HTML、日志、视频、音频和 Video Check 结果可以在运行中预览，并在终态后进入受校验的托管归档。

### 页面与流程示意

以下截图使用脱敏的通用名称、统计和路径，展示 Task、Worker、报告、Artifact、HTML 登记和媒体 Viewed 的流程。

![任务摘要 Tab](docs/screenshots/task-summary-redacted.png)

![Codex CLI Tab](docs/screenshots/task-codex-cli-redacted.png)

![Task 工作流](docs/screenshots/workflow-overview.svg)

![报告与 Artifact 生命周期](docs/screenshots/report-artifact-redacted.svg)

报告卡可以展示结构化结果、失败证据、首轮与 Rerun、已登记 HTML、归档媒体和 Viewed 状态；截图中的业务信息均为占位示例。

完整的项目定位、核心能力、截图验证数据和质量检查见[作品介绍](docs/PROJECT_SHOWCASE.md)。

## 核心能力

- AI 测试：按提测文档分析需求和已有覆盖，登记测试点导图及具名 Case，编写或复用用例、Review 和实际验证，再核验临时分支与 Commit；支持按业务 Skill 执行回归、失败重跑和失败分析。
- 持久任务：排队、执行、继续、停止、恢复、重置上下文、待确认和完成归档。
- 明确生命周期：New 创建独立 Task；Reset 保留 Task 并让下次运行创建新 Session；Resume/Restore 始终解析 Task 当前最新 Session，不会回到 reset 前的 Runtime。
- 并行执行：不同 Task 相互独立，同一规范化工作目录中的多个 Task 也允许并行，平台不会按目录串行化。
- 版本周期控制：支持暂停、恢复和立即执行；暂停保留已有任务及各定时计划的启用状态，恢复从下一计划时间继续，不补跑暂停期间的触发。
- 项目与标签：创建、编辑和 API 支持 `project` 与自定义 `tags`；历史任务兼容为 `cloudRecord`，列表支持项目与标签组合筛选。
- 数据保留：Task 明确完成归档后，执行数据、审计和平台托管产物从 `archivedAt` 起保留 30 天，再由 Worker 通过受控清理流程删除。
- 稳定执行：Web Supervisor、独立 Worker、任务租约、心跳、幂等命令和服务重启恢复。
- 容量保护：数据、运行状态或任务工作盘空间不足时暂停领取新任务，恢复后原队列继续执行。
- 在线备份：独立只读连接固定 SQLite 快照，后台压缩备份副本的空页，经过完整性、外键、SHA-256 和表计数复验后原子发布，默认只保留最新 1 份。
- 平台恢复检查点：任务完全空闲时冻结写入，将已验证数据库、平台数据文件和平台管理的 Session runtime 原子打包并复验；外部 Codex Session home 不作为一致恢复源，默认只保留最新 1 份。
- 媒体分层：平台备份不备份视频、音频、图片、播放清单、切片或播放缓存；源码使用 Git；项目 `task/<run-id>/videos` 完整归档后清除，历史 `videos/<run-id>` 由配置好的定时器每 30 天检查清理；源视频和 `standard_videos` 由操作者管理；已托管报告不重复进入恢复检查点。
- 后台续跑：PID/LOG/DONE/STATE/META 登记后释放 Codex；运行期间由 Worker 轻量观察，终态后才恢复同一 Session 创建结果收集 Turn，继续推进 workflow。
- Step/Run 语义：业务步骤保持稳定；Rerun 是同一 Step 下的新 Run，技术 Retry 只增加同一 Run 的 External Attempt generation，避免把任务中的不同步骤误显示成 Rerun。
- 准确终态：Worker 每秒核对后台 DONE/STATE/META，停止前再同步核对一次；已经结束的 pytest 保留真实 `succeeded/failed`，不会因为取消后续回查被改成 `cancelled`。
- 统一报告：启动时显式登记每份 pytest HTML；若运行报告遗漏登记但提供了与 External Attempt META 一致的具体 `--html` 输出，平台会安全补登记。运行中立即显示并可打开 `no-store` 只读快照；终态报告自动继承并持久化归档，同一次执行支持多份 HTML，Fail 分析 Markdown 使用同一报告入口，归档失败可恢复重试。
- 报告展示：同一 Run 汇总多份报告，优先打开托管副本；显示实际 HTML 文件名，终态空文件或占位文件明确标为不可用。已托管视频的 Viewed 状态可跨电脑共享。
- 运行库存：展示 Runtime、归档报告/媒体、日志/快照和合计占用；支持仅回收 Runtime，也支持删除非活动任务及全部托管产物，包括已完成历史。业务源视频保留。
- 直接执行：任务固定使用 Codex 最高权限模式，不启用命令审批或 Codex 沙箱。
- 原文复盘：按 Session、Turn 和 Attempt 查询完整命令、配置/执行端目录、对应输出、退出码及原始运行事件。
- 通用任务摘要：根据持久化执行证据自动展示通用任务或 pytest 专用摘要，不要求现有 Task 迁移或预先选择类型。
- Skill 追溯：命令显式声明实际使用的一个或多个 Skill，冻结版本和哈希，并保留可人工修正的追加式历史。
- 事务存储：SQLite WAL 保存任务、Turn、Attempt、外部执行、定时检查、命令执行、工作日志和审计。
- Skill 管理：递归发现 Codex Skill，支持平台级启停、ZIP 安全导入、删除与版本管理，任务首轮冻结完整目录快照。
- API Skill：用户级全局 Skill `${CODEX_HOME:-$HOME/.codex}/skills/codex-task-platform-api` 可通过类型化 CLI 跨项目管理任务、日志、审计和 Skill。
- 安全边界：任务工作目录白名单、控制面与执行面隔离、远程访问认证，以及生产环境非 root 执行保护。
- 多语言：默认中文，可切换英文。

平台只支持 Codex，不提供 Agent、其他后端或模型配置。任务始终使用部署环境提供的默认 Codex Session 能力。

运行中预览依赖 pytest 已写出的源文件，不表示归档完成；媒体归档不保证客户端支持所有编码。项目分类不自动选择业务流程；当前平台备份策略不保护媒体文件。完整功能、组件职责和已验证范围见[功能与能力边界](docs/CAPABILITIES.md)。

## 部署依赖

| 类别 | 要求 | 用途 |
| --- | --- | --- |
| 操作系统 | Linux，提供 `/proc`；生产环境推荐 systemd 和 cgroup v2 delegation | 进程身份校验、进程组/cgroup 清理与服务监管 |
| Node.js | `20.17` 至 `26.x`，包含 npm | Web、Worker、SQLite 和运维命令 |
| Python | Python `3.11+` | 平台自有 Session runner、PTY 和执行前进程身份门控；仅依赖标准库 |
| Codex | 服务账户可执行并已配置的 Codex CLI | 创建、继续和恢复 Codex Session |
| 原生构建工具 | Python 3、`make`、C/C++ 编译器，仅在 npm 无可用预编译包时需要 | 编译 `better-sqlite3` 和 `node-pty` |
| 可写存储 | 互不重叠的 data、runtime、backup 和 task workspace 目录 | SQLite、Session runtime、托管报告、备份和业务工作文件 |

浏览器只需要支持现代 JavaScript、WebSocket 和 xterm。`curl` 用于部署验证，不是服务运行依赖。生产部署必须使用专用非 root 服务账户；Codex CLI 必须对该账户可用。Bridge 是通过 HTTP API 提交测试请求的独立调用方，不属于平台运行依赖。

## 快速启动

要求 Node.js `20.17` 至 `26.x`。首次部署先安装依赖：

```bash
cd /path/to/connect2cli-web-management
node --version
python3 --version
codex --version
npm ci
# 前端构建使用独立 Node >=22.22 <27，后端运行版本保持不变
export FRONTEND_NODE_BINARY=/path/to/frontend-node/bin/node
npm run web:ci
npm run web:build
export CODEX_TASK_WORKSPACE_ROOTS=/srv/codex-task-workspaces
sh start-supervised.sh
```

Python 必须是 `3.11+`；平台使用随仓库发布的 Session runtime，无需安装或导入 Bridge Python 包。真实部署路径、服务账户、目录权限、`/etc/codex-task-sessions.env` 示例和 systemd 步骤见[部署与运维](docs/OPERATIONS.md)。

无 systemd 的主机使用 `start-supervised.sh`，Web 或 Supervisor 异常退出后会按退避策略自动重建完整服务树；平台会验证 Launcher 身份，Launcher 丢失时 readiness 降级。该入口默认把整棵服务树的诊断输出保存为私有、有限轮转的 `CODEX_DESK_RUNTIME_DIR/web-supervisor.log`。systemd 部署使用仓库服务样例，由 systemd 监管 Supervisor 并通过 journald 管理输出；`start.sh` 只适合已有外部监管器直接管理 Web 的场景。

更新 `start-supervised.sh` 部署时使用 `npm run restart:supervised`。该入口用持久维护租约原子确认没有活动 Task、Attempt、Command、Schedule、External、报告 artifact 归档或在线备份，阻止新写入，并从 Launcher 私有 owner 文件中的应用配置白名单、当前调用环境和部署根目录重建替代进程树；任务工作目录、Codex 配置源和运行状态目录须与初次启动保持一致。新格式不读取目标进程的 `/proc` 环境、cwd 或命令行，可适配 ptrace/hidepid 受限主机。旧 Launcher 缺少该记录且 `/proc` 不可读时，先按新版本启动一次服务后再使用滚动重启。systemd 部署仍由 systemd 执行重启。

默认地址：<http://127.0.0.1:8091>。默认工作台采用 React；`/index.html` 保留原版入口用于回退。前端与 API 共用认证边界，先建立 Session，再加载受保护构建产物。构建与验收说明见 [前端重构](docs/FRONTEND_REFACTOR.md)。

```bash
curl http://127.0.0.1:8091/api/health
curl -fsS http://127.0.0.1:8091/api/ready
```

## 质量检查

提交或部署前执行以下门禁：

```bash
npm run check
npm run web:check
npm run web:test
npm run web:e2e
npm run web:e2e:real
npm run audit:production
npm test
```

仓库的 GitHub Actions 后端 CI 使用 Node 20.19.2 与 22.x；前端使用独立 Node 26.13.1 进行类型检查、组件测试、构建和 Chromium 回归。`web:e2e` 先构建，再使用 Chromium 和隔离的 API/WS 数据验证实际页面；可通过 `CHROMIUM_BINARY` 指定浏览器路径。前端开发使用 `npm run web:dev`，开发代理默认指向本机 8091 API，包含 WebSocket 与报告/源码查看器；可用 `FRONTEND_API_ORIGIN` 指定隔离的开发后端。`check` 校验平台 JavaScript 与 Python 源文件，TypeScript 由 `web:check` 检查；运行期工作目录不纳入该检查。

`npm test` 会隔离继承的宿主部署配置，并避开宿主 Bridge 树内的临时目录；子服务使用各测试显式创建的目录和配置。原生 Codex 契约默认按需运行，可通过 `CODEX_TERMINAL_NATIVE_BINARY=/path/to/codex npm test` 一并启用，模型端点固定为本机测试端点。

`web:e2e:real` 使用真实平台 HTTP、SQLite、归档文件和 WebSocket，外部 Codex/云业务由本地执行夹具替代。它在私有临时目录构建前端并启动 18184 端口的隔离平台，检查所有状态目录都位于该目录内；退出时清除临时状态，包括已封存的只读源码，不使用线上 8091 服务。可用 `PLATFORM_E2E_BACKEND_NODE` 指定与根目录原生依赖匹配的 Node。GitHub Actions 的 `platform-e2e` job 独立执行该套件并在失败时保留 trace 和截图。逐项检查、用例映射和验证结果见 [Task 平台 E2E 检查清单](docs/TASK_PLATFORM_E2E_CHECKLIST.md)。

最近一次已记录的平台运行时复查（2026-12-09）：后端 1074 项通过、1 项既有跳过，前端单元测试 118 项通过，真实浏览器回归 34 项通过，119 个应用源文件语法检查通过。该结果验证平台自身能力，业务产品的测试结论仍以各 Task 的真实执行报告为准，详见 [运行时复查报告](docs/TASK_RUNTIME_REVIEW_2026-12-09.md)。

## 配置与敏感数据

真实账号、密码、Token、API Key 和私钥必须通过部署环境或仓库外的私有配置文件注入，不得写入源码或文档。运行期的 `data/`、runtime、日志、数据库、pytest 报告和恢复包也不属于源码发布物；这些内容可能按原始证据保留凭据和业务数据。

根目录 `.gitignore` 排除了常见本地状态和密钥文件，但提交前仍应检查暂存文件和差异。远程监听必须启用 Basic Auth，生产环境必须使用专用非 root 服务账户。完整要求见[安全说明](SECURITY.md)。

### Codex 认证源与任务隔离

`CODEX_SOURCE_HOME` 是任务隔离 Codex Home 的认证和配置来源，默认是服务账户的
`$HOME/.codex`。`start-supervised.sh` 会把 `CODEX_HOME` 固定为该来源，避免把启动
Shell 中遗留的任务级路径继承给新服务。每个 Task 仍会在
`BRIDGE_RUNTIME_ROOT/.bridge-codex-home/sessions/<session-id>/` 使用独立的 Codex Home，
并以私有权限复制认证文件；不同 Task 不直接共享 rollout、SQLite 或临时文件。

Connection MCP 使用 Codex 的全局配置和认证。Task 启动和交互恢复时只复制
`CODEX_SOURCE_HOME` 中的认证文件与 `config.toml`，保留 Connection MCP 原有的 URL、
stdio、HTTP headers 和认证字段。Task 平台不改写 MCP 配置，也不启动专用代理，
只负责任务的工作目录、会话历史和进程生命周期。access token 过期后由 Codex 使用
refresh token 自动刷新。只有授权撤销或缺少续期凭据时，才在服务账户的全局 Home 中
运行安装页推荐的 `codex mcp login connection --scopes mcp --oauth-client-registration dcr`。

如果 Codex CLI 显示登录页面，先检查服务是否已经重启并加载正确的 `CODEX_SOURCE_HOME`，
不要在任务 Home 中手工写入密钥。旧任务的 Codex Home 已被清理时，提交一次新的 Task Turn
会重新创建 Runtime；原有 Attempt 输出和 transcript 仍可只读查看。

## 文档

| 文档 | 内容 |
| --- | --- |
| [功能与能力边界](docs/CAPABILITIES.md) | 功能总览、报告各阶段行为、组件职责、磁盘边界和验证范围 |
| [作品介绍](docs/PROJECT_SHOWCASE.md) | 项目定位、核心能力、页面截图和验证结果 |
| [用户手册](docs/USER_GUIDE.md) | Task、Session、后台执行、状态和日常操作 |
| [部署与运维](docs/OPERATIONS.md) | 运行依赖、目录权限、配置、升级、健康检查和故障处理 |
| [架构设计](docs/ARCHITECTURE.md) | 组件职责、状态机、不变量和一致性策略 |
| [API 参考](docs/API.md) | HTTP API、请求约束、响应字段和操作语义 |
| [Task 平台登记与卡片指南](docs/TASK_PLATFORM_REPORTING.md) | 跨业务接入步骤、测试轮次、真实执行登记、报告修订、附件与验收排障 |
| [固定上报卡片](docs/REPORT_CARD_TEMPLATES.md) | 六类卡片、两个预设、无需 Task 的本地演练及八份数据示例 |
| [Skill 结构化报告](docs/SKILL_REPORTS.md) | 报告 Schema、发布协议和 artifact 规则 |
| [Feature Task 分步流程](docs/FEATURE_TASK_WORKFLOW.md) | 需求与具名 Case 设计、导图预览、Review、验证、分支与 Commit 交付 |
| [跨业务示例文件](docs/examples/task-reporting/README.md) | 通用订单服务测试轮次、Feature 设计与可复用卡片输入 |
| [数据与恢复](docs/DATA_AND_RECOVERY.md) | 数据布局、保留、备份、检查点和恢复步骤 |
| [媒体保留](docs/MEDIA_RETENTION.md) | pytest 生成视频的 30 天隔离清理与恢复点去重 |
| [安全说明](SECURITY.md) | 漏洞报告、凭据管理和部署安全边界 |
| [systemd 服务样例](deploy/codex-task-sessions.service.example) | 生产服务单元参考 |
| [媒体清理 systemd 样例](deploy/codex-media-retention.timer.example) | 30 天滚动媒体清理定时器 |

## 核心配置

| 环境变量 | 默认行为 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | HTTP 监听地址 |
| `PORT` | `8091` | HTTP 监听端口 |
| `CODEX_TRUSTED_PROXY_IPS` | 未配置 | 逗号分隔的可信反向代理 IP；仅这些代理（以及本机回环代理）可提供 `X-Forwarded-Host` / `X-Forwarded-Proto` |
| `CODEX_DESK_DATA_DIR` | `./data` | SQLite、原始日志和迁移来源 |
| `CODEX_DESK_BACKUP_DIR` | `<data>/backups` | 原子数据库备份包 |
| `CODEX_DB_BACKUP_INTERVAL_HOURS` | `24` | 自动数据库备份间隔；`0` 表示关闭自动调度 |
| `CODEX_DB_BACKUP_RETENTION` | `1` | 成功发布后保留的最新数据库备份数 |
| `CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS` | `24` | 自动平台恢复检查点间隔；`0` 表示关闭自动调度 |
| `CODEX_RECOVERY_CHECKPOINT_RETENTION` | `1` | 成功发布后保留的最新平台恢复检查点数，范围 `1..30` |
| `CODEX_MEDIA_CLEANUP_ROOTS` | 未配置 | 冒号分隔的明确 `videos` 目录；不允许使用 `/data/jenkins`、平台 data/runtime/backup 或 `standard_videos` |
| `CODEX_MEDIA_RETENTION_DAYS` | `30` | 生成媒体目录保留天数 |
| `CODEX_MEDIA_QUARANTINE_DAYS` | `3` | 清理前隔离天数 |
| `CODEX_WEB_SUPERVISOR_LOG_MAX_BYTES` | `5242880` | 受管诊断日志单文件上限；默认另保留 3 个历史文件 |
| `CODEX_WEB_SUPERVISOR_LOG_RETENTION` | `3` | 受管诊断日志历史文件数，范围 `1..20` |
| `CODEX_WEB_SUPERVISOR_LOG_STDIO` | 未启用 | 设为 `1` 后由外部日志管理器接管标准输出 |
| `CODEX_ROLLING_RESTART_TIMEOUT_MS` | `60000` | 受管滚动重启每阶段等待上限，范围 `10000..300000` 毫秒 |
| `CODEX_ROLLING_RESTART_DRAIN_MS` | `500` | 取得维护租约后停服前的排空时间，范围 `0..10000` 毫秒 |
| `CODEX_DESK_RUNTIME_DIR` | 平台目录外的独立目录 | Session 运行状态和 Skill 快照 |
| `CODEX_TASK_WORKSPACE_ROOTS` | 平台旁的独立任务目录 | 允许使用的工作目录根路径，Linux 使用 `:` 分隔多个目录 |
| `CODEX_TASK_SESSIONS_DIR` | 第一个 workspace root 下的 `codex-task-sessions` | 完整提测的独立源码与原地归档父目录；与 Bridge Runtime 分开保留 |
| `CODEX_ALLOW_ROOT_EXECUTION` | 未启用 | 仅供隔离开发验证，生产环境禁止配置 |
| `CODEX_TASK_REAL_CODEX_BIN` | 从 `PATH` 查找 `codex` | 真实 Codex CLI 的绝对路径 |
| `CODEX_TASK_LEASE_TTL_MS` | `60000` | Task Worker lease 的有效期，范围 `15000..600000` 毫秒；Worker 每 2 秒续租，用于吸收短暂 SQLite 锁等待和主机调度抖动 |
| `CODEX_SOURCE_HOME` | `$HOME/.codex` | 任务隔离 Codex Home 的认证/配置来源；服务启动时不会继承外部任务级 `CODEX_HOME` |
| `CODEX_TASK_BRIDGE_ROOT` | 已停用 | 兼容旧部署环境；平台不读取该目录，不再影响任务执行 |
| `BRIDGE_PYTHON` | `python3` | 平台 Session runner 使用的 Python `3.11+` 解释器；变量名保留兼容 |
| `CODEX_TASK_CGROUP_ROOT` | 自动定位 | 可选的 cgroup v2 委派根 |
| `CODEX_API_MAX_CONCURRENCY` | `64` | 普通 API 同时占用的响应槽数，范围 `1..256`；Health/Ready 使用独立诊断通道 |
| `CODEX_API_IDLE_TIMEOUT_MS` | `30000` | 非日志 API 请求体或响应无网络进展超时，范围 `1000..3600000` 毫秒 |
| `CODEX_INTERACTIVE_REPLAY_BYTES` | `67108864` | 交互式 Codex CLI 断线重连的内存回放窗口，范围 `65536..134217728` 字节；完整历史仍从 transcript 回放 |
| `CODEX_INTERACTIVE_MAX_OPEN_TERMINALS` | `CODEX_INTERACTIVE_MAX_TERMINALS` | 同时打开的交互终端数量；断线保留的 CLI 进程仍受进程容量保护 |
| `CODEX_INTERACTIVE_DISCONNECT_TIMEOUT_MS` | `60000` | 断线后的空闲回收检查间隔；执行中或状态未知时继续保留，`0` 禁用自动回收 |
| `SOURCE_CODEX_HOME` | 部署环境的 Codex Home | 只读发现 Codex Skill |
| `WORKSPACE_CODEX_SKILLS_DIR` | `<项目>/.codex/skills` | 只读发现项目级 Codex Skill |
| `CODEX_DESK_AUTH_USER` | 空 | 远程监听时必填 |
| `CODEX_DESK_AUTH_PASSWORD` | 空 | 远程监听时必填 |

默认任务工作根目录会自动创建。任务工作目录不能位于平台源码、数据目录或运行状态目录中，也不能通过符号链接越过白名单。

生产环境必须使用专用、非 root、最小权限服务账户。目录白名单不是 OS 沙箱；不可信任务需要额外容器或虚拟机隔离。

旧版 `data/sessions`、`data/skills` 和 `data/audit.ndjson` 会在首次启动时一次性迁移到 `data/codex-tasks.db`。旧版 Agent、编排和 Run 数据不会加载。
