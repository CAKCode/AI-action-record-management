# 2026-12-07 修复后整体代码 Review

审查对象：当前工作区，基准提交 `7d41dbe050ee174e57c942a5a10e1198d6ab1b2f`，包含现有未提交和未跟踪代码。本文是新一轮审查记录，保留上一轮 `CODE_REVIEW_2026-12-07.md` 的历史结论。

审查阶段确认 **1 项 P1、5 项 P2**。前五项通过隔离复现确认，第六项通过前后端调用链确认；该阶段仅做 review，复现数据全部位于 `/tmp`。用户随后要求修复，以下保留修复前证据，文末记录本次修复、复查和发布结果。

## 1. [P1] 删除回滚失败时提前解除任务保护，允许在空目录中重新运行

位置：`src/store.js:3038–3048`；关联 `src/task-deletion-state.js:5–17`、`src/task-file-cleanup.js:240–255`。

删除准备会先把任务历史、工作区改名到暂存路径。发生错误后，`catch` 先恢复文件，之后才设置 `failed = true`。如果恢复重命名抛出权限或 I/O 错误，代码直接进入 `finally`，此时 `failed` 仍为 `false`，删除准备记录被清除。

隔离复现中，在文件暂存后的同步步骤注入 I/O 错误，再让恢复重命名返回 `EACCES`：

- Task 数据库记录仍存在，历史目录和原工作区均不存在。
- 两份暂存清单仍处于 `staged`，但删除保护记录已经消失。
- 修改备注成功，并由 `prepareTaskSessionWorkspace()` 创建新的空工作区。
- 随后运行请求成功进入 `queued`，原有证据仍滞留在旧暂存目录。

影响：历史和新结果可能分叉，后台恢复也会因原路径已经被新目录占用而阻塞。原文件没有在本复现中被物理删除，但任务已经无法正常访问它们。

建议：区分“删除请求失败”和“文件恢复完成”。只要存在未恢复的暂存目录，就持久化需要恢复的状态，并继续阻止编辑、运行和连接 CLI。将 `failed = true` 提前本身不足以解决问题，因为当前 `preparation()` 也会忽略 `state='failed'`。

证据：

```sh
node /tmp/post-fix-review-probe.cjs
cat /tmp/post-fix-review-probe-result.json
```

## 2. [P2] 媒体线程看不到播放状态，能删除正在转封装的视频分片

位置：`src/task-media-runner.js:31–36`；关联 `src/store.js:6789`、`src/report-media-playback.js:14`、`server.js:3353–3357`。

`hasTaskPlaybackMaterialization()` 依赖模块内的 `Map`。HLS 转封装运行于 Web 主线程，媒体预览和指定文件删除运行于 Worker，两个线程各自持有一个 `Map`。Worker 中的删除检查因此始终看不到主线程正在进行的转封装。

隔离复现使用真实的资源表、资源读取函数及媒体 Worker；仅用可控制读取时序的替身代替 FFmpeg：

- 转封装已经开始，主线程检查 `materializationActive=true`。
- 同一任务的主线程预览为 `canDelete=false`，Worker 预览却为 `true`。
- 经 `runner.selected()` 删除视频分片成功，返回 `status='deleted'`。
- 转封装随后读取该分片失败，播放准备返回 409。

建议：用跨线程可见的播放租约协调播放和清理，并在开始播放、接受删除时原子检查。仅在主线程补一次检查仍不能防住检查之后才启动播放的竞争。

证据：

```sh
node /tmp/post-fix-review-playback.cjs
cat /tmp/post-fix-review-playback-result.json
```

## 3. [P2] 结果卡合并报告历史修订，已成功的报告仍显示运行中

位置：`public/report-cards.js:208–235`；关联 `frontend/src/features/tasks/detail-data.ts:30–34`、`src/store.js:9168–9188`。

业务详情使用 `view=timeline` 读取每个报告键的首版和最新版，这符合时间线需要。但结果卡把这些修订当成独立报告一起合并，`combinedStatus()` 会把旧版的 `running` 带入当前状态。选择汇总数据时还先比较附件和指标数量，可能选中信息更多的旧修订。

隔离复现沿用真实 `listSkillReports()` 返回值，并调用 React 使用的 `businessReportPage()`：

- 同一报告键的第 1 版为 `running`，第 2 版为 `succeeded`，汇总 13 个用例。
- 普通列表只返回最新的成功修订。
- 时间线列表返回两版，结果卡显示“Completed all 13 tests”，CSS 状态却是 `report-status-running`。

建议：结果卡先按 `reportKey` 选择最新修订，再建立父子关系、计算状态及选择汇总。时间线单独保留历史修订，避免改变时间线契约。

证据：

```sh
node /tmp/post-fix-review-reports.cjs
cat /tmp/post-fix-review-reports-result.json
```

实际展示 HTML：`/tmp/post-fix-review-report-output.html`。

## 4. [P2] 终端在 UTF-8 字符未接收完整时生成可恢复快照，重连漏字

位置：`src/codex-terminal-ui.js:129–137`；关联 `screen():204–212`。

快照安全判断把每个 Buffer 单独 `String(chunk)`，再检查控制字符，无法判断 UTF-8 字符是否只收到了一部分。xterm 会保留未完成字符的解码状态，但画面序列化不包含该状态；快照偏移量却已经包含这些字节。

隔离复现：

1. 写入一个完整的同步终端帧。
2. 将“中文”的 UTF-8 字节拆开，先只写“中”的第一个字节 `e4`。
3. 此时 `screen()` 仍返回快照；用新 xterm 恢复快照并补发剩余字节。
4. 未中断的终端显示 `ready: 中文`，恢复后的终端显示 `ready: 文`。

建议：安全边界同时覆盖 VT 解析状态和增量 UTF-8 解码状态。字符未完成时等待完整帧，或把尚未成字的原始字节保留到恢复起点。补充分包遍历中文、Emoji 以及控制序列的恢复测试。

证据：

```sh
node /tmp/post-fix-review-terminal.cjs
cat /tmp/post-fix-review-terminal-result.json
```

## 5. [P2] 新的启动目录校验阻止旧任务修改备注、标签和开关

位置：`src/task-session-workspace.js:89–98`；关联 `src/store.js:2658–2663`。

每次保存共享任务都会重新执行启动目录检查。历史任务如果仍保存 `working_dir='.'`，并已有 `persistent_session_key`，即便请求只修改备注，也会因默认目录解析为 home／平台上级目录而返回 `400 UNSAFE_TASK_SOURCE`。当前代码又明确禁止为已有会话自动迁移目录，因此普通编辑无法完成。

隔离复现创建正常任务后，将目录和会话键还原为旧版本允许的数据形态；调用：

```js
store.saveSession(taskId, { notes: 'Only edit notes' });
```

结果为 `400 UNSAFE_TASK_SOURCE`。该兼容性问题由上一轮新增的 `prepareSharedTaskWorkingDir()` 引入。

建议：对新任务、显式变更目录和实际启动保持严格检查；对目录未变的历史任务允许普通元数据修改。实际运行仍由入队和 CLI 启动检查阻止不安全目录，迁移应作为明确操作处理。

证据与第 1 项共用：

```sh
node /tmp/post-fix-review-probe.cjs
cat /tmp/post-fix-review-probe-result.json
```

## 6. [P2] 异步删除仍阻塞确认框，后台接受与前端完成没有分开

位置：`frontend/src/api/task-operations.ts:118–129`、`frontend/src/features/tasks/actions.tsx:64–66`；后端异步接受位置 `server.js:2889–2897`。

后端已支持 `Prefer: respond-async`：持久化删除准备状态后返回 202，并继续执行删除。前端收到 `accepted=true` 后，却进入没有总时限的 `while (true)`，每 500ms 查询一次删除状态；确认框的 `onOk` 又一直等待这个 Promise。

因此大目录准备较慢时，用户必须等在确认框里，直到任务逻辑删除完成或某次请求报错。关闭或刷新页面不会主动取消已经接受的后台删除，但当前交互没有把这一点表达出来。

建议：202 接受后立即关闭确认框，并将任务标记为“删除中”；用共享查询维护进度、刷新列表和通知失败。页面重新打开时从服务端恢复状态，保留任务代际和幂等键校验。文件物理回收的进度可继续由运行时清理列表呈现。

本项通过上述完整调用链确认，未操作线上任务删除。

## 本轮验证及范围

- `npm run check`：110 个应用源码文件通过语法检查。
- 前端单元测试：13 个文件，110 项通过。
- 后端相关测试：220 项通过，0 失败、0 跳过，耗时约 72 秒。
- 4 个隔离复现脚本确认前五项行为，其中目录兼容和删除恢复共用一个脚本。
- `git diff --check` 通过。

日志：

- `/tmp/post-fix-review-source-check.log`
- `/tmp/post-fix-review-frontend-tests.log`
- `/tmp/post-fix-review-focused-tests.log`

本轮审查覆盖任务生命周期和代际、删除与文件恢复、媒体清理及播放、终端恢复协议、报告修订与分组、配置与 Connector 边界、鉴权与请求来源检查，并检查备份维护与清理活动的协调。验证重点是跨模块边界及失败恢复，未重新执行全量后端、浏览器 E2E 或依赖安全审计。

现有测试全部通过并不能排除上述问题：缺少恢复失败后的再次运行、跨线程播放互斥、首版与最新版报告混合、UTF-8 分包，以及旧默认目录任务编辑等场景的覆盖。

## 后续修复、复查与发布（2026-12-07）

上述六项均已修复并应用到当前服务。

| 问题 | 最终行为 | 对应验证 |
| --- | --- | --- |
| 删除恢复保护 | 出错先持久化全部恢复清单，再恢复文件。权限错误、原路径冲突、原文件身份无法验证时保留 `recovering` 保护，后台继续恢复；全部恢复完成后才允许编辑和运行。重启延续该状态。 | 删除回滚 EACCES、跨重启保护、路径冲突、恢复路径缺失及后台恢复完成 |
| 播放与清理竞争 | 播放准备在 SQLite 中取得进程归属，清理线程读取同一保护；清理先受理时不能开始播放。消费者断开后，保护保留到 FFmpeg 实际退出。 | 真实媒体 Worker、正常转封装、消费者取消但 FFmpeg 尚未退出、清理先取得归属 |
| 旧修订污染结果 | 结果卡先按报告键取最新修订，再分组、计算状态和选择汇总；原输入保留给时间线使用。 | 旧版 running/failed 与新版 succeeded 混合、旧版附件更多、父卡关联新版子报告 |
| 终端分包漏字 | 快照同时检查 VT 和 UTF-8 边界；中文或 Emoji 尚未完整时继续保留原始字节。 | 遍历“中文😀完成”的每个拆包位置，检查恢复内容 |
| 旧任务编辑回退 | 普通编辑保留原工作目录和会话；新建、显式变更目录、实际启动仍执行安全校验。 | 旧默认目录任务修改备注、标签和开关；不安全启动和显式目录变更仍被拒绝 |
| 前端删除等待 | 202 受理后立即关闭确认框和当前详情，卡片显示“删除中”。共享后台查询继续观察，刷新保留请求身份；后台失败保留 Task、显示原因。 | 立即返回、保留幂等键及代际、刷新恢复、离线重连、失败提示、同名重建和其他任务草稿保护 |

复查另外确认：原路径与暂存路径均无法验证时不能误判恢复成功；已完成恢复的日志残留队列可以继续收尾；普通文件清理不为每个文件扫描其他作业的恢复状态。没有发现新增阻断问题。

最终验证：

- 后端全量：1019 项，1018 通过、1 项既有 Native Codex observer hook 测试跳过，0 失败。
- 前端单元测试：111 项通过；TypeScript 检查通过。
- 浏览器全量：79 项通过；真实后端浏览器：33 项通过。
- 最终前端变更后，额外复验删除交互及代际保护的 5 项浏览器场景，全部通过。
- 应用源码语法检查及 `git diff --check` 通过，生产前端构建通过。

首轮真实浏览器测试中，一条旧断言把“详情已关闭”当成“后台已删除”，已改为查询完成状态；另一次并行运行因输出目录相互清理导致 trace 文件缺失，使用独立输出目录重新跑完 33 项。没有将这些失败计入最终通过结果。

最终日志：

- `/tmp/post-review-six-fixes-backend-final.log`
- `/tmp/post-review-six-fixes-frontend-final.log`
- `/tmp/post-review-six-fixes-types-final.log`
- `/tmp/post-review-six-fixes-check-final.log`
- `/tmp/post-review-six-fixes-browser-full.log`
- `/tmp/post-review-six-fixes-real-browser-verified.log`
- `/tmp/post-review-six-fixes-delete-browser-final.log`
- `/tmp/post-review-six-fixes-production-build.log`

发布及在线核验：

- 在文件边界暂时暂停了 4 个原本运行或排队的媒体清理作业，空闲维护门控确认所有活动计数为 0 后执行受控切换，再恢复这 4 个作业。原先已经暂停的作业保持原状态。
- 切换后首次恢复请求遇到短暂连接失败，随后使用新连接重试并核对全部作业；原运行作业从 6806 个已删文件继续到 6807 个，失败数为 0，其余作业恢复排队。
- Launcher：`1645065` → `1686159`；新实例：`804b8485-cc72-49e1-8afe-0f42bc0730d2`。
- 前端入口：`assets/index-DmUeuJK1.js`；通过实际浏览器确认已加载新构建，登录、任务页及刷新正常，无页面 JavaScript 错误。
- `runtime.ready=true`、`storage.ok=true`、`state.ok=true`。原有 9 条历史归档缺失仍使 Health/Ready 返回 503；本次使用受控重启对已知归档问题的既有兼容选项，没有清除或隐藏这些失败记录。
- 线上鉴权接口 3 次请求耗时为 127、4、3 ms，检查期间媒体作业继续运行。

发布证据：

- `/tmp/post-review-six-fixes-deployment-result.json`
- `/tmp/post-review-six-fixes-production-restart.log`
- `/tmp/post-review-six-fixes-production-verification.json`
- `/tmp/post-review-six-fixes-production.png`
