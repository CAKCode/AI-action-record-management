# 2026-12-09 整体代码 Review

审查对象：当前工作区，基准提交 `7d41dbe050ee174e57c942a5a10e1198d6ab1b2f`，包括已有未提交修改及未跟踪模块。重点检查任务生命周期与删除、终端恢复、报告汇总与归档、Feature 阶段与交付、全局配置和连接器、运行时恢复及相关前端调用链。

审查确认 **2 项 P1、2 项 P2**，均已隔离复现。用户随后要求修复，以下保留原始问题和复现证据，文末记录修复与复查结果。复现和回归使用临时数据库、临时源码和本地 Git bare remote，没有修改线上 Task 或业务远端分支。

## 1. [P1] 统计接口故障会把未收齐的结果显示成最终成功

位置：[detail-data.ts:29](../frontend/src/features/tasks/detail-data.ts#L29)；关联 [presenter.js:1320](../frontend/src/features/reports/presenter.js#L1320)。

`loadDetail()` 将 `/pytest-summary` 除取消请求以外的全部异常转成 `null`。展示层又将 `!pytestSummary?.available` 作为允许生成最终结果的条件。因此，503、500 或网络故障与兼容旧接口的“没有统计数据”共用同一条成功回退路径。

复现使用实际详情加载代码和报告 presenter，提供计划 3 个 Case、已观察到 2 Pass、另有 1 个未知结果的结束任务：

- 正常统计响应时，页面显示总数 3、Pass 2、unknown 1，并提示结果未收齐。
- 仅让统计接口返回 503，详情加载仍成功，`pytestSummary` 变成 `null`。
- 同一任务随后显示 `finalResult`、`reportStatusSucceeded` 和总数 2、Pass 2；未收齐提示消失。

影响：统计服务暂时不可用时，用户会看到比已知证据更乐观的最终结论，遗漏尚未收集的 Case。

建议：明确区分接口不存在、统计暂时不可用和统计完成；故障时展示暂不可用或保留上次有效统计。不能因读取失败把未完成或未知状态提升为最终成功。

证据：`/tmp/overall-review-20261209-summary-result.json`。复现命令（从仓库根目录执行）：

```sh
.tools/node/bin/node /tmp/overall-review-20261209-summary.cjs
```

## 2. [P1] Review、验证完成后再修改代码，仍能直接交付且全部阶段保持成功

位置：[codex-feature-workflow:48](../bin/full-access/codex-feature-workflow#L48)；关联 [feature-branch.js:31](../src/feature-branch.js#L31)、[feature-workflow.js:176](../src/feature-workflow.js#L176)。

交付入口只确认前序阶段均为 `succeeded`。`deliverBranch()` 在首次交付时检查分支、工作区和 origin，并推送当前 HEAD，但没有将当前代码与 Review 的 revision、验证阶段的 commit 绑定。`completedCommit` 仅保护已经成功交付后的重试。

隔离复现通过实际 helper 完成流程：

1. 在提交 A 运行真实 pytest，2 个 Case 通过，登记测试报告并完成 Review 和验证。
2. 将其中一个测试改成 `assert False`，产生提交 B。
3. 调用实际 `codex-skill-use feature-writing -- codex-feature-workflow deliver --repo ...`。
4. 提交 B 成功推送至本地远端，7 个阶段仍全部成功；对交付代码再次运行 pytest，退出码为 1。

复现中的已审查、已测试提交为 `144cf0a351bd4d0bd5dab92a3bdf7fa1375e87f2`，实际交付提交为 `702d09dd0ce8761671a641d792489dc8b0dc196e`，远端确实指向后者。

影响：交付分支可以包含未经过已登记 Review 和验证的源码，流程上的成功状态不能证明实际推送内容已经受检。

建议：将 Review、验证证据与受检代码内容或版本绑定，交付前确认仍覆盖当前代码。相关源码变化后应使受影响阶段失效并重新执行；如需允许后续只改交付文档，应明确限定该例外，避免简单 SHA 比较阻断正常的文档整理。

证据：`/tmp/overall-review-20261209-feature-result.json` 的 `staleDelivery`。复现命令：

```sh
node /tmp/overall-review-20261209-feature.cjs
```

## 3. [P2] Feature 验证接受不存在的报告和从未收集过的参数实例

位置：[feature-workflow.js:166](../src/feature-workflow.js#L166)。

验证阶段只要求 `reportKeys` 非空或提供 `gaps`，没有解析报告键，也没有确认报告属于当前 Task、确实存在且为实际测试结果。NodeID 校验允许任意以设计目标加 `[` 开头的字符串，没有与编写阶段实际收集的 NodeID 对照。

隔离复现提交以下证据：

- `reportKeys: ["report-that-does-not-exist"]`，数据库中确实没有该报告。
- `nodeids: ["test_config.py::test_update_reject[never-collected]"]`，编写阶段收集的目标只有未参数化的 `test_config.py::test_update_reject`。
- `gaps: []`。

验证阶段仍完成为 `succeeded`。这与第 2 项独立：即使交付代码没有发生变化，验证所引用的报告和实例也可能不存在。

影响：缺失或错误的证据引用可以被登记为已完成验证，后续流程和摘要不能识别覆盖记录无效。

建议：在当前 Task 范围内解析报告引用，检查其类型、实际测试证据和适用状态，并核对声称执行的 NodeID 与收集、执行范围。没有执行条件时继续使用明确的 `gaps` 路径；阶段完成不应被误等同于要求所有测试必须 Pass。

证据：`/tmp/overall-review-20261209-feature-result.json` 的 `missingReference`。复现与第 2 项使用同一个脚本。

## 4. [P2] 全局环境变量覆盖平台数据目录，执行子进程无法找到当前 Task

位置：[orchestrator.js:693](../src/orchestrator.js#L693)；关联 [global-environment.js:8](../src/global-environment.js#L8)。

全局环境配置允许写入 `CODEX_DESK_DATA_DIR` 等平台自身使用的变量。执行器先合并 `process.env` 与全局配置，再覆盖部分任务身份变量，但没有恢复平台数据目录。主进程仍使用启动时的数据路径，子进程及其 helper 却会读取覆盖后的路径。

隔离复现经实际 orchestrator 和 execution gate 启动受管执行，仅将业务 runner 替换为观测程序：

- 平台数据库目录为临时目录内的 `data`。
- 将全局 `CODEX_DESK_DATA_DIR` 配置为同一临时根目录内的 `different-data`。
- 子进程收到覆盖后的目录，但 Task ID 仍是当前真实存在的 `review-env`。
- 子进程调用实际 `src/store` 查询该 Task，结果为不存在：`childHelperFindsCurrentTask: false`。

影响：用户在全局环境中误配平台目录后，受管 helper 会打开另一份数据库，无法继续登记报告或推进当前 Task。

建议：集中定义平台持有的运行路径和身份变量，合并业务环境时拒绝覆盖或使用部署配置恢复这些变量，并让受管执行与交互式 CLI 共用同一策略。普通业务环境变量继续按现有配置生效。

证据：`/tmp/overall-review-20261209-environment-result.json`。执行复现需要实际父进程 IPC 注册确认：

```sh
node <<'NODE'
const { fork } = require('node:child_process');
const child = fork('/tmp/overall-review-20261209-environment.cjs', {
  stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
});
child.on('message', message => {
  if (message.type === 'execution.register') {
    child.send({
      type: 'supervisor.execution.registered',
      registrationId: message.registrationId,
    });
  }
});
child.on('exit', code => { process.exitCode = code; });
NODE
```

## 验证范围与结果

本轮现有检查全部通过；上述隔离复现补充了现有测试没有覆盖的故障和阶段变更场景。

| 检查 | 结果 | 日志 |
| --- | --- | --- |
| 应用源码语法 `npm run check` | 115 个文件通过 | `/tmp/overall-review-20261209-source.log` |
| 前端 TypeScript `npm run web:check` | 通过 | `/tmp/overall-review-20261209-types.log` |
| 后端全量测试 | 1029 通过，1 个既有 Native Codex hook 测试跳过，0 失败 | `/tmp/overall-review-20261209-backend.log` |
| 前端单元测试 `npm run web:test` | 113 通过 | `/tmp/overall-review-20261209-frontend.log` |
| 浏览器测试 `npm run web:e2e` | 84 通过 | `/tmp/overall-review-20261209-browser.log` |
| 隔离真实后端浏览器测试 `npm run web:e2e:real` | 34 通过 | `/tmp/overall-review-20261209-real.log` |

后端全量命令：

```sh
node --require ./test/fixtures/isolated-platform-env.cjs --test --test-concurrency=4 test/*.test.js
```

复现脚本和运行数据位于本机 `/tmp`，不作为项目长期测试资产。审查覆盖关键实现和调用链，不代表逐行穷尽所有历史代码；本轮没有进行依赖漏洞审计，也没有验证外部业务服务或生产部署。

## 修复与复查

四项问题均已修复到工作区，未提交或发布服务：

1. 详情加载仅保留统计端点 404 的兼容行为，503、网络故障和取消会正常传播。页面展示错误；刷新失败时保留已有有效统计，不会用空统计重新生成最终成功。新增前端单测和浏览器故障、恢复、再次故障场景。
2. 新版 Feature 首次交付同时核对最后一轮断言 Review 和验证 commit 的代码内容。后续只允许根目录 `README.md`、`CHANGELOG.md` 及 `docs/` 内 `.md/.txt/.xmind` 交付文档变化。helper 在 push 前检查，直接登记交付也检查；实际推送固定使用已核对的 commit，保留远端核对、普通 push、upstream 设置和交付重放。
3. 验证 NodeID 与编写阶段精确收集实例核对，测试报告必须属于当前 Task、类型正确且绑定已结束执行。记录固定报告 ID、键和修订。真实失败可登记，未执行可明确记录 gaps。补充不存在、跨 Task、非测试、运行中、无执行证据及虚构参数实例的拒绝测试。
4. 全局业务环境拒绝新增或修改平台目录及身份变量，所有执行入口读取配置时统一过滤旧覆盖值。旧条目保留查看、删除能力，普通业务变量和热更新继续生效。实际 orchestrator → execution gate → 子进程 helper 复查确认平台和子进程使用同一数据目录，`childHelperFindsCurrentTask=true`。

为支持源码变化后的正常续跑，增加 `codex-feature-workflow restart cases|review|validation`，同步提供 HTTP 路由。
重开会撤销相关下游当前状态并保留历史事件，已完成交付不能重开；原四阶段流程和新流程已有交付的幂等核对继续保留。
使用方式和目录保护合同已同步到 [Feature 指南](FEATURE_TASK_WORKFLOW.md)、[API](API.md) 和 [用户手册](USER_GUIDE.md)。

新增回归重点见 [Feature 验证与交付测试](../test/feature-validation.test.js)、[Git 内容核对测试](../test/feature-branch.test.js)、
[全局环境测试](../test/global-environment.test.js)、[详情加载测试](../frontend/src/features/tasks/detail-data.test.ts) 和
[统计故障浏览器测试](../frontend/e2e/test-rounds.spec.ts)。

修复后验证：

| 检查 | 结果 | 日志 |
| --- | --- | --- |
| 后端全量 | 1033 通过、1 个既有跳过、0 失败 | `/tmp/review-fixes-20261209-backend.log` |
| 前端单元测试 | 118 通过 | `/tmp/review-fixes-20261209-frontend.log` |
| 模拟浏览器全量 | 原有 84 项通过；新增场景首轮因测试等待短于轮询周期失败，修正后复验通过，见下一行 | `/tmp/review-fixes-20261209-browser.log` |
| 测试轮次浏览器专项 | 5 通过，包含新增的统计故障、恢复和保留已有不完整结果场景 | `/tmp/review-fixes-20261209-rounds.log` |
| 真实后端浏览器全量 | 34 通过 | `/tmp/review-fixes-20261209-real.log` |
| 最终 Feature／Git／全局环境专项 | 17 通过 | `/tmp/review-fixes-20261209-final-focused.log` |
| 最终源码语法检查 | 115 个应用文件通过 | `/tmp/review-fixes-20261209-final-source.log` |

两组浏览器命令的 TypeScript 前置检查均通过。新增浏览器测试现使用可控时钟推进既有 10 秒空闲轮询，保留原断言和产品轮询频率。
实际受管环境复查结果保存在 `/tmp/review-fixes-20261209-environment-result.json`：主、子进程数据库目录一致，当前 Task 可查到。
`git diff --check` 和本轮四份文档的 30 个相对文件链接校验通过。修复后复查未发现新的阻断问题；未进行生产服务发布。
