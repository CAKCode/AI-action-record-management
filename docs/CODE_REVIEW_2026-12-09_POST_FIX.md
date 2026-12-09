# 2026-12-09 修复后整体代码 Review

审查对象：当前工作区，基准提交 `7d41dbe050ee174e57c942a5a10e1198d6ab1b2f`，包括未提交修改、未跟踪模块和上一轮四项修复。
本轮继续检查 Feature 证据与交付、报告汇总、全局配置及连接器、定时调度、任务删除与恢复、媒体清理和终端恢复的关键调用链。

审查确认 **1 项 P1、2 项 P2**，均已隔离复现。用户随后要求修复，以下保留原始问题，文末记录修复与回归结果；未发布服务或操作线上 Task，Git 推送只发生在临时本地 bare remote。

## 1. [P1] 重开验证后仍能用旧源码的真实报告验证新提交

位置：[store.js:7245](../src/store.js#L7245)；关联 [feature-workflow.js:177](../src/feature-workflow.js#L177)、[feature-branch.js:31](../src/feature-branch.js#L31)。

`validationReports()` 已经核对报告归属、类型和执行结束状态，但没有核对执行时的源码版本与本次 `validation.commit`。
将报告 ID、修订固定到证据中，也不能证明这份报告测试的是当前提交。交付检查只比较最后 Review revision、调用方填写的验证 commit 和交付代码。

隔离复现通过实际 workflow/helper、实际本地 pytest 和本地远端完成：

1. 提交 A 执行 pytest，真实结果为 2 Pass，发布真实测试报告并完成验证。
2. 修改一个断言为 `assert False`，提交 B。
3. 使用新入口 `restart review`，在 B 完成两轮 Review，并重新开始 validation。
4. 将验证 commit 填为 B，报告键仍引用 A 的同一份真实报告，没有重新执行测试，也没有声明 gaps。
5. 验证和交付均成功，远端指向 B。对交付代码实际运行 pytest，退出码为 1。

结果中的 A 为 `88da108dec065b8a8ef4cc6612a4c13a29eac817`，B 为 `79299818d10eb5fa60c985c0216f42792e360ded`。
验证固定的报告 ID 与旧报告 ID 完全相同，报告时间早于新一轮 Review。

影响：正常续跑时误用上轮报告键，仍会把旧版本的 Pass 记录作为新版本的验证证据，上一轮增加的代码版本检查无法识别这一点。
这与“报告不存在”不同：本例报告存在、归属正确、确有已结束测试执行，但测试源码不匹配。

建议：将执行启动时的源码 commit／内容指纹作为执行审计证据，并沿执行记录关联到报告；完成验证时核对报告对应源码与受检版本。
不能仅依赖调用方重填 commit，或报告是否已发布。允许复用相同源码的有效报告；不同源码必须重新执行或明确声明验证缺口。真实失败报告仍应允许登记，不要求所有产品测试必须通过。

证据：`/tmp/postfix-review-20261209-feature-result.json`。

```sh
node /tmp/postfix-review-20261209-feature.cjs
```

## 2. [P2] 连接检查超时没有覆盖 DNS，四个槽位可能同时被占住

位置：[connector-http.js:24](../src/connector-http.js#L24)；关联 [connector-http.js:63](../src/connector-http.js#L63)、[connector-runtime.js:161](../src/connector-runtime.js#L161)。

`connectorRequest()` 先等待 `dns.lookup()`，之后才创建 HTTP 请求和超时定时器。DNS 等待不受 `timeoutMs` 控制。
运行时检查槽位只有等待整个 Promise 结束才释放，四个慢 DNS 检查会使后续连接检查返回 429。

隔离复现将 DNS 查询保持为待完成状态，并把实际 `connectorRequest()` 的请求预算设置为 30 ms：

- 等待 140 ms 后，4 项检查均没有结束。
- 第 5 项不同连接检查返回 `429`，提示 `Connector checks are busy; retry shortly`。
- 最后将 DNS 结果释放为被禁止的回环地址，检查正常退出，没有发起实际网络连接。

影响：解析器变慢或 DNS 配置故障时，连接检查可以超过平台声明的超时，持续占用检查容量；页面重试也不能腾出槽位。

建议：请求入口即建立覆盖 DNS、连接和响应读取的总截止时间。超时后结束本次检查并释放槽位；DNS 迟到返回时也不得继续建立新的 HTTP 请求。

证据：`/tmp/postfix-review-20261209-dns-result.json`。

```sh
node /tmp/postfix-review-20261209-dns.cjs
```

## 3. [P2] Cron 把完整范围当作星号，合法计划静默漏跑

位置：[task-series.js:103](../src/task-series.js#L103)；关联 [store.js:1809](../src/store.js#L1809)、[store.js:2357](../src/store.js#L2357)。

日期匹配通过展开后的集合长度判断是否使用通配符：日期有 31 个值或星期有 7 个值，即按 `*` 处理。
这丢失了表达式原始语法。Cron 的日期／星期组合规则需要区分星号与明确指定的范围，两个非星号字段之间取或。
依据见 [crontab(5) 的日期字段规则](https://man7.org/linux/man-pages/man5/crontab.5.html#DESCRIPTION)。

直接调用实际 `nextCronAt()`，时区为 UTC：

| 表达式 | 基准时间 | 应有下一次 | 实际下一次 |
| --- | --- | --- | --- |
| `0 0 1-31 * 1` | 2026-12-08 00:00 | 2026-12-09 00:00 | 2026-12-14 00:00 |
| `0 0 9 * 0-6` | 2026-12-09 00:00 | 2026-12-10 00:00 | 2027-01-09 00:00 |

这两个表达式的显式日期或星期范围覆盖每一天，因此都应每天执行。
当前实现分别退化为只在周一或每月 9 日执行。创建调度与后续派发都使用这个计算，输入被接受，漏跑也不会被当作异常记录。

建议：解析阶段保留日期、星期字段是否实际包含星号的信息，用该标志决定组合规则；不能从值集合大小反推原表达式。
增加星号、完整范围、完整枚举和部分范围组合的回归测试。

证据：`/tmp/postfix-review-20261209-cron-result.json`。

```sh
node /tmp/postfix-review-20261209-cron.cjs
```

## 本轮验证与范围

| 检查 | 结果 | 日志 |
| --- | --- | --- |
| 后端相关模块测试 | 166 通过、0 失败 | `/tmp/postfix-review-20261209-tests.log` |
| 前端单元测试 | 118 通过 | `/tmp/postfix-review-20261209-frontend.log` |
| 前端 TypeScript | 通过 | `/tmp/postfix-review-20261209-types.log` |
| 应用源码语法 | 115 个文件通过 | `/tmp/postfix-review-20261209-source.log` |

后端测试覆盖 Feature、连接器、全局配置、Task Series、Test Round、终端画面与输出、媒体清理和删除响应等模块。
上述检查通过，但三个复现表明仍存在缺少回归覆盖的边界。
本轮没有重跑后端全量和浏览器全量；上一轮结果保留在[原审查与修复记录](CODE_REVIEW_2026-12-09.md)，不计入本轮执行结果。
复现文件和数据均位于本机 `/tmp`。本轮不包含依赖漏洞审计、生产部署验证或全部历史代码的逐行穷尽检查。

## 修复与复查

三项问题已修复到工作区，尚未提交或发布服务。

1. 为命令、Skill 调用和后台执行增加源码审计，记录执行前后的 Git commit 与受检文件指纹。验证通过真实执行记录核对，无法用新提交号配旧源码报告。源码相同的报告可继续复用，允许补交指定文档，保留真实失败结果和明确 gaps；旧历史不改写、不按当前 HEAD 补造证据。
2. 原生终端历史可能晚于命令执行到达。实际 `codex-skill-use` 子进程在启动和结束时采集版本，恢复记录按同一 Task／Turn／Attempt、参数摘要、工作目录和时间范围关联该调用。参数原文不额外存储；无法唯一关联或包含 shell 展开的命令保持未验证。后台执行继承生产命令或 Skill 调用的起始证据，在结束时再次核对源码。Git 检查放在 SQLite 写事务之外，输出更新不重复扫描源码。
3. HTTP 请求在 DNS 开始前建立总超时，覆盖解析、连接和响应。超时后检查槽位会释放；迟到 DNS 不会再建立 HTTP 请求。保留 JSON、SSE、响应大小和不跟随重定向的原有行为。
4. Cron 保留原始星号标志，修复完整范围、完整枚举和星号步长与星期组合的规则。增加旧计划一次性修正，保留合法到期计划、普通计划和手动运行当天不重复的行为；恢复或重开受影响计划也重新计算下一次时间。

长期回归测试见 [Feature 验证](../test/feature-validation.test.js)、[源码审计](../test/feature-execution-source.test.js)、
[DNS 截止时间](../test/connector-deadline.test.js) 和 [Cron 规则及升级](../test/task-series-cron.test.js)。
接入方法同步至 [Feature 指南](FEATURE_TASK_WORKFLOW.md) 和 [API](API.md)，实际执行指令也已更新。

新增 DNS 和 Cron 用例先在修复前失败，再在修复后通过。Feature 测试使用真实本地 pytest、实际 Skill 包装器和本地 Git 远端，覆盖旧报告拒绝、同版本复用、真实失败、缺少历史版本、后台证据和终端历史晚到。

| 检查 | 结果 | 日志 |
| --- | --- | --- |
| 后端全量 | 1043 通过、1 个既有 Native Codex hook 跳过、0 失败 | `/tmp/postfix-fixes-20261209-backend.log` |
| 前端单元测试 | 118 通过 | `/tmp/postfix-fixes-20261209-frontend.log` |
| 真实后端浏览器全量 | 34 通过；包含 TypeScript 前置检查 | `/tmp/postfix-fixes-20261209-real.log` |
| Feature／连接器／全局配置等集成测试 | 181 通过 | `/tmp/postfix-fixes-20261209-integration.log` |
| 最终 Feature／Cron／版本周期专项 | 30 通过 | `/tmp/postfix-fixes-20261209-verified-focused.log` |
| 最终应用源码语法检查 | 116 个文件通过 | `/tmp/postfix-fixes-20261209-final-source.log` |

`git diff --check` 及本轮三份文档的 23 个相对文件链接校验通过。修复后复查未发现新的阻断问题。
所有执行和升级验证使用隔离数据库、工作区和本地远端，没有改写线上任务、调度或业务分支。
