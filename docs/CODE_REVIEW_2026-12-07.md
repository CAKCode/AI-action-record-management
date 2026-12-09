# 整体代码 Review · 2026-12-07

初次评审发现 7 项可复现问题，包含 2 项 P1、4 项 P2、1 项 P3。
原有测试未覆盖这些触发条件。用户要求修复后，R1–R7 已完成实现和对应回归；
修复记录及最终验证见文末。下文保留修复前证据，便于复核。

评审范围为当前工作区，包括未提交及新增文件。检查了任务创建/执行/删除、
终端输出和恢复、媒体删除及恢复日志、报告分组、数据库迁移与引用索引、
配置和连接器、鉴权入口、备份维护边界及前端状态更新。
没有逐行审计第三方依赖、生成资产和业务仓库快照。

P1 表示应优先修复的核心流程或整体可用性问题；P2 为明确的功能或数据保护问题；
P3 为工程校验缺口。

## R1 · P1 · Task 文件清理仍在 Web 线程中持写锁执行慢 I/O

位置：

- [src/store.js:4232](../src/store.js#L4232)
- [src/task-file-cleanup.js:218](../src/task-file-cleanup.js#L218)
- [src/task-file-cleanup.js:263](../src/task-file-cleanup.js#L263)

`processTaskFileCleanupsAsync` 只在批次开始前 `setImmediate`，随后仍同步调用
`taskFileCleanup.run`。每批最多 128 个文件的 `unlinkSync`、目录删除和
`syncParents` 都在同一个 SQLite `immediate` 写事务内执行。
Web 的周期清理和 `deleteSessionAsync` 都调用这条路径。

因此，慢磁盘仍会阻塞整个 Web 事件循环，并让其他进程无法取得数据库写锁。
媒体删除的新线程隔离没有覆盖整个 Task 的产物清理。

隔离复现：

1. 创建包含 300 个小文件的 session-clone Task。
2. 删除 Task，留下待处理的文件清理批次。
3. 仅为该临时目录的 `.log` 文件删除注入每次 10ms 延迟。
4. 调用 `processTaskFileCleanupsAsync`，同时测量一个 5ms 定时器。

实测：一批删除 128 个文件，定时器在 **1409ms** 后才执行；
删除回调观察到 `db.inTransaction === true`。
这意味着认证、页面 API 和终端 socket 都必须等这一批磁盘操作返回。

建议：沿用媒体清理的持久化日志和路径保护原则，将物理删除、目录同步移到独立线程，
让主线程只执行短事务的状态迁移。增加慢 `unlink` 和慢 `fsync` 期间的 HTTP、
WebSocket 和跨连接写入回归。

归类：既有风险，本轮异步删除优化尚未覆盖。

## R2 · P1 · 默认新建 Task 仍可成功入队，但必然被启动器拒绝

位置：

- [src/store.js:2653](../src/store.js#L2653)
- [frontend/src/features/tasks/editor.tsx:41](../frontend/src/features/tasks/editor.tsx#L41)
- [bin/bridge-stream-runner.py:94](../bin/bridge-stream-runner.py#L94)

Task 创建接口仍把缺省 `workingDir` 设为 `.`，新建表单也使用这个默认值。
标准部署的第一工作根目录是平台父目录，本机为 `/home/jenkins`。
创建、目录解析和入队均接受该配置，但刚增加的启动器检查会拒绝主目录、
平台源码祖先目录或包含 runtime 的目录。

隔离复现的结果：

```json
{
  "acceptedWorkingDir": ".",
  "queuedStatus": "queued",
  "runnerExit": 4,
  "runnerError": "Choose a dedicated project directory; Task startup must not copy the home directory, platform source ancestor, or Bridge runtime"
}
```

之前的修复阻止了错误复制，但默认创建流程尚未形成可成功启动的闭环。
这同时影响 Web 默认表单、未传目录的 API 创建和继承该默认值的模板。

建议：统一创建、编辑、入队和启动时的目录规则。对于没有合适项目目录的默认配置，
分配 Task 专用的小目录，或在接受运行请求前明确要求指定目录。
保留正常 shared 项目目录的语义。增加标准部署布局下、使用真实启动器的默认创建回归；
当前真实后端浏览器 fixture 仍使用替代 runner 和专门创建的工作根目录。

归类：最近启动保护与既有默认值之间的契约缺口。

## R3 · P2 · 等长改写并保留 mtime 后，旧媒体确认仍能删除新内容

位置：

- [src/store.js:6811](../src/store.js#L6811)
- [src/store.js:6864](../src/store.js#L6864)
- [src/task-media-jobs.js:15](../src/task-media-jobs.js#L15)

资源和播放缓存的确认 token 使用 inode、大小和 mtime，没有包含 ctime。
资源 token 中的 `sha256` 是数据库中已登记的值，并没有在此次确认时重新计算。
新删除日志的 fingerprint 同样没有 ctime。

保留修改时间的复制、同步或还原可以在同一个 inode 上等长改写内容，
此时预览 token 不变，旧确认仍能通过删除前检查。

隔离复现：先预览内容 `AAAA`，再原地写入 `BBBB`，用
`os.utime(..., ns=...)` 精确保留原始 mtime，最后提交旧 token。

```json
{
  "sameInode": true,
  "sameMtime": true,
  "ctimeChanged": true,
  "previewTokenUnchanged": true,
  "jobStatus": "completed",
  "deletedFiles": 1,
  "replacedFileSurvived": false
}
```

实际复现使用临时播放缓存；in-place 视频资源的 token 使用同样的文件版本判断。

建议：确认时校验更完整的文件版本，至少检测确认后发生的 ctime 变化；
区分暂存 rename 自身引起的 ctime 更新与后续内容变化，并持久化恢复所需版本。
若增加内容哈希，应在写事务外完成，避免重新引入 R1。

归类：既有确认算法缺口，新后台删除路径也沿用了该判断。

## R4 · P2 · 最终业务结论被改写成首轮测试卡，状态也随之改变

位置：[public/report-cards.js:175](../public/report-cards.js#L175)。

`reportRoundDescriptor` 检查整个分组中的所有子报告。即使根报告是最终
`business-result`，只要它通过 `relatedReportKeys` 关联了带 `testRoundId`
的首轮测试报告，该根分组也会被当作测试轮次。

`roundPresentationGroup` 随后以测试报告生成新的根卡，最终业务报告只剩下关联证据。
最终发布结论的标题、报告类型及状态不再作为根卡展示。

隔离复现输入：成功的最终业务报告，关联失败的首轮和成功的重跑。

实际输出根卡：

```json
[
  { "title": "Initial results", "type": "test-result", "status": "failed" },
  { "title": "Rerun results #1", "type": "test-result", "status": "succeeded" }
]
```

原最终业务报告没有作为根卡保留。操作者会看到错误的最终业务层级和结论。

建议：轮次合并只接管确属该轮次的测试根报告；业务总结、部署结论和分析根报告
保持自身身份。补充“最终总结关联显式首轮、重跑轮次”的跨模块回归。

归类：本轮报告分组修改中的问题。

## R5 · P2 · 一个执行组的多份 HTML 被误当作整轮汇总

位置：[public/report-cards.js:192](../public/report-cards.js#L192)。

`isRoundAggregate` 将 `artifactDeclarations.length > 1` 当作整轮汇总的依据，
但平台允许同一次执行登记多份 HTML；文件数量不能证明业务覆盖范围。

隔离复现：同轮有互斥的 normal 组 10 例和 mirror 组 3 例，
normal 的执行报告包含两份 HTML。该报告被提升为整轮代表，
轮次卡直接沿用 `total=10` 和 “normal group: 10 cases”；
mirror 组只作为关联报告。

建议：通过明确的报告覆盖范围和登记的执行组关系判断汇总身份。
缺少权威整轮结果时保持计数未汇总，或使用服务端轮次结果；
不要根据 HTML 数量或报告展示丰富程度推断业务范围。
增加“单个执行组多 HTML、同轮多个执行组”的回归。

归类：本轮报告分组修改中的问题。

## R6 · P2 · 另一页面恢复媒体清理后，当前页面刷新仍显示暂停

位置：

- [frontend/src/features/tasks/TestMediaCleanup.tsx:36](../frontend/src/features/tasks/TestMediaCleanup.tsx#L36)
- [frontend/src/features/tasks/TestMediaCleanup.tsx:37](../frontend/src/features/tasks/TestMediaCleanup.tsx#L37)

暂停和 blocked 状态会停止 job 轮询；预览已有 job 时，预览自身也不轮询。
刷新按钮只重新请求预览，而渲染优先选择旧的 `progress.data.job`。
因此另一客户端恢复、取消或完成作业后，即使手动刷新取回新预览，
当前页面仍可能一直显示旧暂停状态和“继续清理”。

独立 Chromium 复现：

```json
{
  "serverStatus": "running",
  "previewReads": 2,
  "jobReads": 1,
  "pausedUiStillVisible": true
}
```

复现文件：`/tmp/overall-review-browser/media-paused.spec.cjs`；
日志：`/tmp/overall-review-browser/repro.log`。

建议：刷新同时重新读取 job；将预览和进度同步到统一缓存，
或按实际新旧关系选择状态。对暂停和 blocked 作业保留低频状态发现能力。
增加两个客户端控制同一作业的浏览器回归。

归类：本轮媒体清理前端中的问题。

## R7 · P3 · 语法检查脚本没有遍历所有 JavaScript 文件

位置：[package.json:16](../package.json#L16)。

`node --check src/*.js` 和 `node --check bin/*.js` 会被 shell 展开为多个文件参数，
但 Node 只检查第一个文件，其余作为脚本参数。因此命令成功不等于整个目录语法通过。

隔离复现：第一个文件合法、第二个文件包含 `const = invalid`。

```json
{
  "checkingGoodAndBadExit": 0,
  "checkingBadAloneExit": 1
}
```

建议：显式枚举并逐文件执行 `node --check`，任意文件失败时使 CI 失败。
另行检查 Python AST 和无扩展名的 Node 工具入口。

归类：既有工程校验缺口。

## 验证和覆盖边界

- 本轮重新执行后端全量：994 项，993 通过、1 项既有 native Codex hook 跳过、0 失败。
- 前端单元测试：110 项通过；TypeScript 检查通过。
- 另行逐文件检查 102 个应用 JavaScript 文件，均通过；3 个 Python 文件 AST 通过。
- 新增的浏览器诊断在独立服务中复现了 R6；没有连接生产 API。
- R2、R3、R4、R5、R7 使用独立函数或临时数据库复现。
- R1 使用临时 Task 和受限定的慢文件删除注入复现。
- 本轮依赖审计没有取得有效结果：本机旧 npm 对镜像的 audit 请求不受支持，
  更新的 npm 对官方 bulk 接口请求在 TLS 建连前断开。该项不计为通过；
  之前记录的 tar/ws 依赖风险仍需单独处理。

后端全量测试结果见本机 `/tmp/overall-review-backend.log`，
前端和逐文件检查记录位于 `/tmp/overall-review-*`。
这些通过项不覆盖上述已经复现的问题。

## 维护性观察

`src/store.js` 约 1.46 万行、`server.js` 约 3900 行，
任务生命周期、产物、报告和存储保护仍集中在少数模块。
前后端同时维护状态投影及报告分组规则，容易出现 R2、R4、R5、R6 这类边界契约漂移。
建议先为这些明确失败场景建立回归，再按生命周期、产物存储和报告投影边界逐步拆分。

## 修复记录

| 项目 | 已实现行为 | 回归证据 |
| --- | --- | --- |
| R1 | 暂存同步和物理清理由独立线程执行，unlink/rmdir/fsync 不持数据库写锁；活动归属阻止维护穿透；暂停控制独立持久化；周期删除持续续租；嵌套事务延后物理清理 | 慢 unlink/fsync 时 HTTP 和无关 Task 写入可用；跨连接写锁检查；线程中途退出后继续原清单；暂停、只读归档、回滚和重启恢复 |
| R2 | 不安全的默认根目录转为 Task 专属控制目录，正常共享项目目录保持原行为；创建重放、配置导出、目录变更及删除清理保留正确归属 | 默认创建与真实启动器目录校验；幂等重放；切换工作目录后同时清理原目录和已登记产物，保留未知文件 |
| R3 | 预览 token 增加 ctime；新暂存日志区分 rename 前后文件版本；不确定的 rename 恢复在写事务外校验内容；重新预览可更新旧 pending 标记 | 保留 mtime 的等长改写被拒绝；暂存后的内容改写保留；rename/unlink 中断恢复与 replacement 文件保护；旧 pending 标记重新确认 |
| R4 | 轮次合并只接管自身明确绑定轮次的测试根报告 | 最终业务结论关联失败首轮和成功重跑后，保留原根卡身份和成功状态 |
| R5 | 不再依据 HTML 数量选择整轮代表；执行组报告不提升为整轮汇总，汇总报告需覆盖所有成员 | 多 HTML、部分成员、执行身份和单组先到达场景均不产生错误整轮计数 |
| R6 | 暂停/blocked 继续低频发现状态；刷新同时更新预览和 job；服务器当前作业优先于旧的本地选择 | 其他客户端恢复、暂停、取消及创建新作业后，当前页面能够刷新并跟随 |
| R7 | 显式枚举应用 JS、Python 和无扩展名 Node 工具，逐文件检查 | 后续 JS、Python、无扩展名工具包含语法错误时，检查整体失败 |

媒体版本规则升级后，未提交的旧预览需要刷新确认；已进入暂存阶段的旧日志仍保留恢复兼容。
Worker 准备消息保留旧数组协议，允许服务滚动更新期间旧进程继续完成准备请求。

## 修复后最终验证与发布

- 后端全量：1009 项，1008 通过、1 项既有 native Codex hook 跳过、0 失败。
- 前端单元测试：110 通过；TypeScript 检查通过。
- 前端浏览器全量：78 通过；真实后端浏览器全量：33 通过。
- 最后补充的跨客户端媒体状态场景经 3 项定向浏览器复验通过；
  文件线程中断及旧消息协议/导入隔离定向复验通过。
- `npm run check` 已逐文件检查 110 个应用入口及源码，前端正式构建和 `git diff --check` 通过。
- 修后复核确认了文件归属、暂停控制、维护门控、崩溃恢复、默认目录迁移、
  旧 pending 标记及报告范围判断；未发现本次修复的阻断问题。

验证日志：
`/tmp/seven-fixes-backend-verified.log`、
`/tmp/seven-fixes-unit-complete.log`、
`/tmp/seven-fixes-browser-final.log`、
`/tmp/seven-fixes-real-browser-verified.log`、
`/tmp/seven-fixes-media-browser-complete.log`、
`/tmp/seven-fixes-worker-crash.log`。

前端已发布，后端经空闲维护门控重启，返回 `ok=true`，全部活动计数为 0。
新 Launcher 为 `1645065`，实例为 `af8b51e2-b2a3-4f7a-94c4-cd99f0f2e8d1`。
运行时、数据库存储及状态检查均正常。

正式页面实测概览 DOM 就绪 775ms；10,637 个媒体文件的预览为 3436ms，
同时发起的认证请求为 185/5/3/4/3ms，页面 JavaScript 错误为 0，刷新后正常。
仅执行页面和预览读取，未启动业务任务或删除这些媒体。
正式验证记录为 `/tmp/seven-fixes-production-verification.json`，
截图为 `/tmp/seven-fixes-production.png`。

发布使用了明确允许既有归档故障的重启选项；原有 9 条历史日志归档缺失仍使
Ready 返回 503，重启结果为 `ready=false, externalArchiveFailures=9`。
本轮生产依赖审计仍因镜像 audit 接口不支持而失败，未计为通过。
这些既有问题没有列入 R1–R7 的已修复项。
