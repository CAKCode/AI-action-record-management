# 整体代码审查：前端、后端、产品使用逻辑

修复进展：已完成以下审查问题的实现修复，并新增版本周期暂停、恢复和立即执行。下文保留修复前的证据，便于复查。

修复记录：

- 任务目录排除平台源码、数据、备份及 Runtime，独立 Session 目录也在创建前检查。
- 运行指令和编辑配置携带任务创建时间，并在后端事务中校验；周期操作也校验创建时间。
- 周期任务校验所属周期和请求指纹。2026-11-27 移除 Task 与 Bridge 的 MCP 代理改写，按全局原始配置直接连接。
- 默认工作台改用服务端分页及组合筛选，项目/标签目录和业务计数来自全量聚合；加载期间按钮保持稳定名称并禁止重复请求。
- 版本分析按轮次身份聚合多个执行组；任务卡使用轮次计划及报告关联，支持第二次及后续重跑。实时列表保留较新的 dashboard 进度。
- 启动登录、重新认证和原版入口统一使用 UTF-8 凭据；Cron 支持闰日并跳过不存在的 DST 本地时间。
- 版本周期支持暂停、恢复及立即执行。暂停状态持久化，已有任务继续执行；保留每条计划的启用状态，恢复重算下次计划，不补跑暂停期间的触发。
- 补齐版本周期浏览器 fixture 的状态字段，并新增目录、任务身份、轮次链路、周期控制、Unicode 登录和超过 500 行分页回归。

验证：后端全量 815 项，814 通过、1 跳过；最后补充的状态投影和筛选校验经 7 项定向回归通过。前端单元测试 84 项通过，类型检查及隔离构建通过。浏览器全量 43 个场景中 42 项通过；分页场景在确认第 501 条可访问后，因测试未等待业务页导航完成而提前断言请求，修正等待条件后单独复验通过，43 个场景均已验证。前端产物在 `/tmp/fix-review-ui-build-final` 及隔离静态服务验证；部署时需发布前端并重启服务。新增的 `paused_at` 和 `request_fingerprint` 字段由启动迁移自动补齐。

验证日志：`/tmp/fix-review-backend-final.log`、`/tmp/fix-review-web-unit-final.log`、`/tmp/fix-review-e2e-final.log`、`/tmp/fix-review-e2e-pagination-final.log`。

审查日期：2026-11-26。对象是当前工作区代码，包括未提交的 React 前端、测试轮次、CLI 生命周期及 MCP 代理修改。覆盖应用主干与关键使用链路；未逐行审计 `task/` 中的业务仓库快照、第三方代码及生成资产。

P1 表示应优先处理的任务隔离或执行目标问题；P2 表示需要修复的功能问题；P3 表示触发频率较低的边界问题。以下给出代码位置、触发条件、影响和建议。这些发现对应修复前代码；实现修复与验证情况见顶部修复记录。

## 前端

### F1 · P2 · 列表分页截断，业务统计遗漏较早任务

位置：`frontend/src/app/App.tsx:104`、`frontend/src/pages/Overview.tsx:58`、`frontend/src/features/tasks/list.tsx:17`、`src/store.js:1490`。

列表通过扩大 dashboard 的 `taskLimit` 加载任务，达到 500 后直接隐藏“加载更多”。后端每次也最多返回 500 条。项目、标签、运行状态筛选在这一截断集合上进行，不能检索第 501 条以后的任务。

业务页直接使用同一批 dashboard 数据，没有独立查询或分页入口；首次进入只统计最新 100 条。因此，当较新的任务挤出较早的活动任务时，业务入口、计数、待处理任务和筛选结果会遗漏真实数据。

验证：隔离数据库共 503 个任务，`listSessions({limit:10000, internal:true})` 返回 500 条，较早任务不可见。

建议：任务列表使用带 offset/cursor 与服务端筛选的分页接口，业务计数来自独立聚合查询。验收应包含超过 500 条任务，以及一个只存在于后续页的项目、标签和活动任务。

### F2 · P2 · Unicode 登录凭据无法编码

位置：`frontend/src/api/client.ts:35`、`public/workbench-boot.js:20`、`public/boot.js:37`。

三个前端入口均直接对用户名和密码调用 `btoa`。中文、Emoji 等超出 Latin-1 的字符会在请求发出前抛出异常；Latin-1 内的非 ASCII 字符也没有按后端使用的 UTF-8 编码。

验证：Chromium 实际提交“用户 / 密码”，页面显示 `Failed to execute 'btoa' ... outside of the Latin1 range`，登录 POST 次数为 0。此问题也影响已有页面的重新认证。

建议：统一使用 UTF-8 字节生成 Basic header，并覆盖启动登录、重新认证及原版入口。

## 后端

### B1 · P1 · 任务工作目录未排除平台源码和存储

位置：`src/workspaces.js:23`、`src/paths.js:28`；对照 `README.md:221`。

`resolveWorkingDir` 只检查目标是否处于允许根目录下。默认任务根目录是平台的父目录，因此平台源码、源码下的 data 以及同级 runtime 均在允许范围内。创建和执行任务会使用这个检查结果，而外部产物登记另有排除平台路径的逻辑，两个入口的边界不一致。

验证：使用当前默认布局，分别解析平台源码、平台 data 和 runtime 目录，三个目录均被接受。验证仅解析路径，没有在这些目录启动任务。

影响：操作者可以意外在平台自身的目录中启动具备完整文件权限的任务，业务命令可能直接修改服务代码、数据库或运行文件。这与用户文档承诺的目录边界冲突。

建议：在公共工作目录解析入口，基于真实路径排除平台源码、数据、备份和 runtime，并校验 session workspace 配置。增加直接目录、子目录和符号链接的边界用例。

### B2 · P1 · 运行指令缺少任务创建时间校验

位置：`frontend/src/api/task-operations.ts:80`、`server.js:2820`、`src/store.js:11611`。

停止、删除、Reset 等操作携带并核对 `X-Task-Created-At`；运行接口没有这个保护。前端虽在本地保存 createdAt，发请求时只发送 input 和幂等键；后端也没有核对请求对应哪一次任务创建。

触发条件：一个页面仍保留旧 Task 的详情或未发送输入，另一操作者删除该 Task 并以相同 ID 新建任务；旧页面在刷新前提交指令。

影响：旧上下文中的指令会进入新 Task，可能在不同工作目录执行。按 Task ID 生成的新幂等键无法区分这两次创建。

验证：隔离环境中，对创建时间为 `2026-11-26T09:00:00Z` 的任务提交带有旧时间 `2026-11-25T09:00:00Z` 的运行上下文，仍返回 `queued`。HTTP 路由本身也未读取该校验头。

建议：运行请求传递预期 createdAt，在入队事务内、幂等回放及写命令前验证；更新接口也应检查同类问题。加入删除后重建同 ID 的并发回归。

### B3 · P2 · 周期任务重用 ID 时可返回其他周期的任务

位置：`src/store.js:2026`。

创建版本周期 Task 时，发现 `task_series_runs` 中已有 taskId 就直接返回任务，没有比较 `release_cycle_id`。显式复用其他周期的 taskId 会被当作幂等成功。

验证：周期 A 创建 `shared-task-id` 后，向周期 B 创建相同 taskId；返回对象的 `releaseCycleId` 仍为 A，周期 B 的 Task 数量为 0。

建议：幂等命中同时校验周期归属和原始请求语义，冲突时返回 409；覆盖跨周期 taskId 冲突以及同一幂等键更改请求内容。

### B4 · P2 · MCP 同 ID 的服务端请求被误判成响应

位置：`src/global-mcp-proxy.js:33`。

2026-11-27 已移除该代理及其调用链。Task 与 Bridge 保留全局原始 MCP 配置，由 Codex 直接处理传输和认证。

接收消息后先按 id 查 pending，之后才判断消息是否包含 method。双向通信中，当服务端请求与一个未完成客户端请求使用相同 id 时，会进入响应分支。

验证：pending 中放入 id=7，再输入 `{id:7, method:'server/elicitation/request', params:{}}`，pending 被删除并以 undefined 完成；代理没有向服务端发送任何响应。

影响：交互请求没有进入现有的不支持交互处理分支，原始工具调用提前得到空结果，服务端请求可能等待到超时。这是协议分派错误；未观察到自动批准行为。

建议：先区分 request/notification 与 response，再匹配 pending。覆盖同 ID 的服务端请求、合法响应及迟到响应。

## 产品使用逻辑

### P1 · P2 · 新测试轮次完成后，版本比较分析仍显示等待

位置：`src/store.js:7923`、`src/test-rounds.js:80`。

新轮次生成的 Run key 为 `initial.<hash>` 和 `rerun-1.<hash>`，版本分析却只通过精确字符串 `initial`、`rerun-1` 寻找两轮结果。因此，正常登记的新轮次不满足旧的匹配规则。

验证：首轮 A=Fail、B=Pass，重跑 A=Pass。最终摘要正确得到 Total=2、Pass=2、complete=true；版本比较分析却返回 `analysisStatus=pending`、可比较 Task=0、恢复数=0。

建议：通过 `test_round_id`、轮次 kind/number 和 source 关系聚合执行组。验收要从计划轮次开始，经过真实 Run key、报告解析再调用周期分析 API。

### P2 · P2 · 任务卡进度通过报告名猜测轮次，和最终结果不一致

位置：`src/task-test-progress.js:460`、`frontend/src/components/TaskProgress.tsx:52`。

任务卡仍使用 report_key 中的 `rerun-1` 字样推断轮次，没有使用已经登记的测试轮次关系。合法的报告 key 不包含这个字样时，重跑结果计入首轮；第二轮及后续重跑也没有相应的进度展示。

验证：上述两例用例使用 `first-pass`、`second-pass` 作为报告 key，并正确关联初跑及重跑 Run。最终摘要为 2/2 Pass；任务卡显示首轮 3/3、Pass=2、Fail=1，重跑为 unavailable。

建议：任务卡、业务摘要与版本分析共享同一套轮次派生数据，支持所有已登记轮次；报告 key 仅作为身份，不承担业务分类。现有“先计划、后执行”的 targetCount 也应进入任务卡进度。

### P3 · 产品缺口 · 新建版本周期后缺少立即执行入口

位置：`frontend/src/pages/ReleaseCycles.tsx:84`、`:115`、`:135`；后端已有 `POST /api/release-cycles/:id/tasks`。

创建表单默认不启用定时计划，提交只创建周期。周期卡片和详情只提供展开、关闭、删除；没有“立即执行”或“新增本周期 Task”。顶部普通新建任务也没有传递 releaseCycleId。

结果：使用默认表单创建周期后，Web 用户无法继续发起第一次执行，也无法从该页面给这个周期补跑一次。可以通过 API 完成，但 Web 流程缺少下一步。

建议：保留“只创建周期”的语义，同时给活动周期增加“立即执行”和“新增 Feature/回归 Task”入口，并在空状态给出下一步。该项属于产品闭环缺口。

## 较低优先级边界

### E1 · P3 · 有效的闰日 Cron 被判为无下次执行

位置：`src/task-series.js:115`。

下一次执行时间只向前搜索 366 天。以 `2026-11-26` 为基准，合法的 `0 0 29 2 *` 应有 2028 年的下一次执行，但当前抛出 `Cron has no occurrence in the next 366 days`。

建议：支持跨闰年搜索，或明确约束并在创建表单提示支持的调度范围。任意时区的 DST 跳时也应做日期时间回验；当前纽约 `02:30` 在春季跳时日会返回本地 `03:30`。

## 验证结果与覆盖缺口

- Node 源码检查通过。
- TypeScript 检查通过；前端单元测试 82/82 通过。
- 后端测试共 807 项：806 通过，1 跳过，0 失败。
- 当前源码的前端构建输出至 `/tmp/review-20261126-ui-build`，使用独立静态副本、端口与 API/WS fixture 执行 Chromium 回归。未切换正式前端构建。
- Chromium 回归 40 项：39 通过、1 失败；失败为下述版本周期测试 fixture 与状态过滤契约不一致。
- 定向隔离复现脚本与结果：`/tmp/review-20261126-repro.cjs`、`/tmp/review-20261126-repro.log`；Unicode 登录和 MCP 分派结果：`/tmp/review-20261126-ui-probes.log`。

已观察到一个浏览器测试失败：`frontend/e2e/management.spec.ts:16` 的 trend fixture 缺少 `status`，而 `frontend/src/features/cycles/trend.ts:15` 只保留 waiting_review。随后测试又断言趋势图必须出现，因而失败。应补齐与真实 API 相符的 fixture，保留趋势过滤约束。

现有测试主要分别验证轮次、版本分析、任务卡等模块。版本分析用例仍人工插入旧 Run key，浏览器测试也使用模拟 API，遗漏了“新轮次创建 → 报告 → 任务卡/版本分析”的跨模块契约。

维护性方面，`src/store.js` 约 1.35 万行、`server.js` 约 3700 行，仍同时承担任务生命周期、报告、存储、周期和派生统计；前端也并存原版 app 与 React presenter。建议先修复身份和统计契约，再围绕这些边界逐步拆分模块，以共享的行为测试保护迁移。
