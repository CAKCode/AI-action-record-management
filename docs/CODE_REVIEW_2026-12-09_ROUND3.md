# 2026-12-09 第三轮整体代码 Review

审查对象：当前工作区及已有未提交、未跟踪代码，基准提交为 `7d41dbe050ee174e57c942a5a10e1198d6ab1b2f`。本轮重点复核执行证据、Feature 验证与交付、终端输出、调度，以及任务生命周期、媒体清理和报告轮次的关联路径。

确认 **1 项 P1、3 项 P2**，均有隔离复现。以下保留修复前的审查和复现证据；四项现已修复，实施、兼容性复核及最终测试见文末「修复与复查」。测试数据位于 `/tmp`，Git 推送只使用本地 bare remote，未发布服务或改写线上 Task。

## 1. [P1] 后台登记 helper 的版本会覆盖真实生产命令的源码版本

位置：[store.js:7275](../src/store.js#L7275)；关联 [store.js:10710](../src/store.js#L10710)、[codex-background-track:84](../bin/full-access/codex-background-track#L84)。

`launchSourceAudit()` 先取 Skill invocation 的起始快照，再取生产命令的快照。`codex-background-track` 使用当前 `CODEX_SKILL_INVOCATION_ID`，因此单独包装的登记 helper 也会被当成后台任务的生产者。
后续即使补上正确的 `sourceCommandExecutionId`，已有 `source_audit_json.start` 也不会重新核对或纠正。

复现使用实际 pytest、实际 `codex-skill-use`、实际登记 helper 和交付 helper：

1. 在提交 A 执行真实 pytest，2 Pass；真实生产命令已有 `verified` 源码审计，版本为 A。
2. 修改一个断言为 `assert False` 并提交 B，在 B 重做 Review、开始验证。
3. 用独立的 `codex-skill-use feature-writing -- codex-background-track register ...` 登记 A 的执行。登记 helper 自身运行于 B。
4. 再关联正确的生产命令 ID。外部任务的 `sourceCommandExecutionId` 确实指向 A，但其源码审计仍为 B。
5. 外部任务完成后审计显示 `verified`，A 的真实报告被接受为 B 的验证证据，B 成功交付；对 B 实际执行 pytest，退出码为 1。

复现中的 A 为 `098c0d9b2803966fafd389c7fe8669baca3530be`，B 为 `34e08a0085c3e76692f2a801ee150600ff864a2e`。

影响：这次不是缺少源码审计，而是把登记命令的正确审计错误地归给生产命令，重新造成旧测试结果被用于新代码。

建议：区分实际启动器和登记 helper，记录真正的生产者身份。存在生产命令证据时必须核对它与调用证据的一致性；冲突应保留为未验证，不能按优先级静默选取一个版本。补关联生产命令后也要重新核对已有审计，不能仅因 `start` 已存在就跳过。

证据：`/tmp/round3-review-20261209-registration-result.json`。

```sh
node /tmp/round3-review-20261209-registration.cjs
```

## 2. [P2] 验证 NodeID 只核对收集清单，没有核对真实执行范围

位置：[feature-workflow.js:184](../src/feature-workflow.js#L184)；关联 [store.js:7292](../src/store.js#L7292)。

验证阶段只确认 NodeID 出现在编写阶段的收集清单中。报告检查确认归属、结束状态及源码版本，但没有确认该报告实际执行的是这些 NodeID。

隔离复现：

- 编写阶段登记 `test_config.py::test_update` 和 `test_config.py::test_update_reject` 两个实例。
- 实际命令只执行 `python3 -m pytest ... test_config.py::test_update`，真实结果为 1 Pass；其源码审计为 `verified`。
- 完成验证时，仅填写另一个实例 `test_config.py::test_update_reject`，引用上述真实报告，`gaps=[]`。
- 验证与交付均成功，实际执行的实例与声称验证的实例不一致。

影响：已经收集但没有执行的 Case 可以被登记为已验证。即使 commit、报告归属和统计数量都正确，覆盖关系仍可能错误。

建议：把声称验证的 NodeID 与关联执行／报告的实际观测实例核对；优先使用真实 pytest 结果或可校验的执行选集。无法证明范围时明确记录缺口。继续允许聚焦执行和真实失败，不要求所有设计 Case 都必须执行或全部 Pass。

证据：`/tmp/round3-review-20261209-scope-result.json`。

```sh
node /tmp/round3-review-20261209-scope.cjs
```

## 3. [P2] 终端回放每次从历史头部查找，碎片历史会长时间占用主线程

位置：[terminal-output.js:58](../src/terminal-output.js#L58)；关联 [codex-terminal.js:174](../src/codex-terminal.js#L174)、[codex-terminal.js:414](../src/codex-terminal.js#L414)。

每次发送数据都用 `chunks.find()` 从数组头部寻找当前位置。顺序回放 N 个小块需要约 N(N+1)/2 次谓词判断，且每个小块单独发送，历史越长，后续 ACK 处理越慢。
终端管理器运行在 Web 进程中，这段同步循环也会阻塞其他连接及请求的事件处理。

本机隔离测量调用实际 `createTerminalOutput()`，使用立即接收并正确 ACK 的 Socket 替身，排除网络及浏览器渲染成本：

| 历史块数 | 字节数 | 回放耗时 | 最长单次处理 |
| --- | --- | --- | --- |
| 1 | 1,520,000 | 3 ms | 2 ms |
| 20,000 | 380,000 | 333 ms | 220 ms |
| 40,000 | 760,000 | 1,678 ms | 1,267 ms |
| 80,000 | 1,520,000 | 9,080 ms | 2,952 ms |

80,000 块历史的无客户端写入仅耗时 43 ms；主要成本发生在回放查找。数据远未达到默认 64 MiB 的保留上限。
具体耗时受机器影响，但平方级扫描和同步消息处理路径由实现决定。原始回放和恢复偏移后的补发均经过此路径；可以直接使用当前画面快照的连接会跳过相应旧历史。

影响：小块历史较多的终端在恢复或补发时会长时间等待，单次 ACK 就可能使 Web 主线程停顿数秒。

建议：为每个客户端保留当前块位置，配合可推进的队列／索引按顺序读取；必要时合并小块，避免每次都从头扫描。保留现有字节偏移、ACK、裁剪和慢客户端保护合同。

证据：`/tmp/round3-review-20261209-terminal-replay-result.json`。

```sh
node /tmp/round3-review-20261209-terminal-replay.cjs
```

## 4. [P2] 夏令时回拨当天跳过第二个符合条件的调度时刻

位置：[task-series.js:87](../src/task-series.js#L87)；关联 [task-series.js:121](../src/task-series.js#L121)。

`localDateToUtc()` 对一个本地时间只返回一个 UTC 候选。夏令时回拨时，同一日期的本地时间可以对应两个 UTC 时刻；若它选中的第一个候选已过去，外层循环直接进入下一天，未检查同日第二个候选。

调用实际函数、使用当前 Node 的时区数据：

- 表达式 `30 1 * * *`，时区 `America/New_York`。
- 基准时间 `2026-11-01T05:31:00Z`，当地第一次 01:30 已过去。
- `cronMatchesAt()` 确认 `2026-11-01T06:30:00Z` 仍符合表达式。
- `nextCronAt()` 却返回 `2026-11-02T06:30:00Z`，跳过了更早且匹配的未来时刻。

影响：使用存在回拨的时区时，当天第二个匹配时刻会漏跑。默认 `Asia/Shanghai` 不触发本例。

建议：对有歧义的本地时间枚举并验证可能的 UTC 候选，按时间排序选择首个大于基准时间的候选；继续保留不存在时间跳过和手动运行当天抑制的既有行为。

证据：`/tmp/round3-review-20261209-dst-result.json`。

```sh
node /tmp/round3-review-20261209-dst.cjs
```

## 审查阶段的验证结果与范围

本轮相关后端测试 **209 通过、0 失败**，日志为 `/tmp/round3-review-20261209-tests.log`，覆盖 Feature、连接器、Task Series、Test Round、终端、媒体清理及生命周期。
应用源码语法检查 **116 个文件通过**，日志为 `/tmp/round3-review-20261209-source.log`；前端 TypeScript 检查通过，日志为 `/tmp/round3-review-20261209-types.log`。

现有测试通过，但没有覆盖上述生产者交接、执行范围错配、大量历史小块和重复本地时刻。
本轮未重跑全量后端、前端单测和浏览器套件；上一轮记录保留在[第二轮审查与修复记录](CODE_REVIEW_2026-12-09_POST_FIX.md)，不计入本轮执行结果。
本轮没有进行依赖漏洞审计或生产部署验证，也不代表逐行穷尽全部历史代码。

## 修复与复查

2026-12-09 完成上述四项修复，未提交或部署。

| 问题 | 实施与回归覆盖 |
| --- | --- |
| 后台生产者版本误归属 | [store.js](../src/store.js) 区分生产命令／启动器与登记 helper，保存 `producer` 身份；登记补关联、终态幂等登记及验证时均重新解析实际生产者。实际命令缺少历史快照时不借用 helper 快照，真实命令与启动器版本冲突时保持 `unverified`。即使旧行错误保存了 helper 的 `verified`，验证也不会信任它。CLI 新增 `--source-command-execution-id` 和 `--producer-invocation-id`，并修正 `--json` 位于参数中间时漏解析后续选项的问题。真实 pytest／Skill 包装／登记 CLI 回归覆盖 A 测试后 B 登记、先登记再补关联、错误旧审计、终态重登记及真实启动器版本冲突。 |
| 验证实例与实际结果错配 | [feature-workflow.js](../src/feature-workflow.js) 与 Store 核对关联报告中已归档、通过字节数和 SHA-256 校验的 pytest HTML 结果实例。解析复用现有 worker，位于写事务外，最终提交再次检查报告 ID／修订及执行源码。只执行 C1 却声明 C2、只有统计没有结果、HTML 损坏及解析期间换版均拒绝。聚焦执行可登记 C1 并说明 C2 缺口；失败结果、同源码报告复用、无结果时仅登记缺口均保留。已完成历史证据保持不可变，精确重放不强行套用新规则。 |
| 碎片历史回放阻塞 | [terminal-output.js](../src/terminal-output.js) 首次按偏移二分定位，每个客户端保存绝对块序号，后续只向前读取；小块合并为至多 32 KiB 的帧，裁剪采用头索引及摊销压缩。测试核对 80,000 块完整字节、跨 UTF-8 字节的恢复偏移、帧数上限、ACK、裁剪后实时游标、快照屏障、慢客户端和结束顺序。 |
| 夏令时回拨漏调度 | [task-series.js](../src/task-series.js) 枚举转换前后的时区偏移，并将候选往返转换校验，选择当天所有匹配候选中最早的未来 UTC 时刻。覆盖纽约两次 01:30、第一次 01:59 后回到第二次 01:00、Lord Howe 半小时回拨、春季不存在时间、上海、闰年及手动运行跳过当天。此前通配符语义与旧调度修复测试继续通过。 |

项目集成合同和示例已同步到 [Feature 使用文档](FEATURE_TASK_WORKFLOW.md)、[API](API.md#feature-task-流程与测试点文件) 和运行时 Feature 指令。文档包含真实生产者 ID 的登记方式、HTML 输出目录要求、聚焦验证的 `validation.json` 和显式缺口用法。

### 性能复测

使用相同 Socket 替身及相同字节量，只切换到修复后的实际终端输出实现；结果保存在 `/tmp/round3-fixes-terminal-replay-result.json`。

| 历史块数 | 字节数 | 修复前回放 | 修复后回放 | 修复后最长单次处理 |
| --- | --- | --- | --- | --- |
| 20,000 | 380,000 | 333 ms | 14 ms | 11 ms |
| 40,000 | 760,000 | 1,678 ms | 6 ms | 2 ms |
| 80,000 | 1,520,000 | 9,080 ms | 19 ms | 8 ms |

以上是本机测量，自动化回归校验完整字节、偏移和有界帧数，不使用易受机器负载影响的毫秒阈值。

### 最终验证

| 验证 | 结果 | 日志 |
| --- | --- | --- |
| 全量后端，隔离环境，文件并发 4 | 1,052 项：1,051 通过、1 项既有 Native Codex hook 跳过、0 失败 | `/tmp/round3-fixes-backend.log` |
| 最终 Feature 专项，含最后补充的历史重放兼容性和生产者冲突 | 24 通过 | `/tmp/round3-fixes-feature-reviewed.log` |
| 终端输出及 Cron 专项 | 16 通过 | `/tmp/round3-fixes-terminal-cron.log` |
| 前端单测 | 118 通过 | `/tmp/round3-fixes-frontend.log` |
| 真实后端与浏览器，含 TypeScript 前置检查 | 34 通过 | `/tmp/round3-fixes-browser.log` |
| 终端进程退出顺序单独复核 | 6 通过 | `/tmp/round3-fixes-exit-order.log` |
| 应用源码语法 | 116 个文件通过 | `/tmp/round3-fixes-source-final.log` |
| 工作区差异格式 | `git diff --check` 通过 | 当前工作区 |

早期相关套件中出现过一次既有终端子进程清理时序断言失败；该项在最终全量及随后单独复核均通过，本次未修改其生命周期代码。
全量后端完成后补充了旧完成记录的重放兼容处理，并重新运行全部 24 项 Feature 专项；表中全量数字不包含这项后来新增的测试。

复查确认：源码 Git 采样及 HTML 解析没有放入数据库写事务；异步解析结果不能越过报告换版或工作流修订检查；终端重放保持字节偏移、ACK 窗口及慢连接保护；调度按 UTC 先后选择重复时刻。修复范围内未发现新增阻断问题。线上服务、现有业务 Task、已推送临时分支及原有工作区修改均未被重置。
