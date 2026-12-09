# 2026-12-09 第四轮整体代码 Review

审查基准：`7d41dbe050ee174e57c942a5a10e1198d6ab1b2f`，范围包含当前工作区已修改及未跟踪代码。复核 Feature 设计、执行源码、报告实例、交付链路，并检查终端恢复／回放、调度、异步任务删除、媒体清理、全局配置、连接器及对应前端调用。

确认 **2 项 P1、2 项 P2**，均已用隔离数据复现。下文保留修复前证据；四项现已修复，实施和验证见文末「修复与复查」。线上 Task 和业务远端分支未变更，测试、源码克隆和 bare remote 均位于 `/tmp`。

## 1. [P1] bash 包装的登记仍会被误认成实际生产者

位置：[store.js:7278](../src/store.js#L7278)，关联 [store.js:7290](../src/store.js#L7290)。

上一轮修复排除了名称为 `codex-background-track` 等四个 helper 的调用，但其余命令名仍默认被当作真实生产者。调用方式变成：

```sh
codex-skill-use feature-writing -- bash -c 'codex-background-track register ...'
```

时，保存的 `command_name` 为 `bash`。内部登记继承的 `CODEX_SKILL_INVOCATION_ID` 属于这个登记 shell，平台仍直接采信其起始源码快照。

隔离复现使用真实 pytest、真实 Skill 包装、真实登记／归档／交付 helper：

1. 在 A 执行两个真实 Case，生成 2 Pass 的 pytest HTML；实际生产命令的源码审计为 A。
2. 将一个断言改为 `assert False` 并提交 B，在 B 重做 Review。
3. 用上述 bash 包装登记 A 的实际 LOG／DONE／STATE／META／HTML，没有提供真实生产者 ID。
4. 后台审计记录成 `verified B`；原来的真实 HTML 通过归档校验，被接受为 B 的验证报告。
5. B 成功交付，对 B 实际执行 pytest，退出码为 1。

本次 A：`ba12a4c0ff6eb95c7638a75b64061683143966a5`；B：`705196fea877de88c5af5a6b71857cdd2c29c67e`。后台绑定的调用命令确为 `bash`，审计版本与 B 一致。

影响：仅扩大 helper 命令名排除表不能证明生产者身份。通过普通 shell 包装的登记仍能将旧源码测试结果用于新源码。

建议：Feature 后台执行必须绑定可以复核的真实生产者身份及启动证据；不能仅因当前调用名称不在排除表中就视为生产者。无法证明关联的调用保持未验证，允许记录缺口。补充 shell／脚本包装、迟到登记和合法真实启动器的交叉回归。

证据：`/tmp/round4-review-20261209-bash-registration-result.json`。

```sh
node /tmp/round4-review-20261209-bash-registration.cjs
```

## 2. [P1] Git 索引标记能隐藏实际受检源码变化

位置：[feature-execution-source.js:49](../src/feature-execution-source.js#L49)，关联 [feature-branch.js:54](../src/feature-branch.js#L54)。

源码采样使用 `git status` 判定工作树是否有受检文件变化，再使用提交树计算指纹。对设置了 `assume-unchanged` 的已跟踪文件，工作树内容改变后 `git status` 仍可能为空；此时指纹证明的是提交树，实际执行的却是另一份工作树内容。

隔离复现：

1. 提交 A 中 `test_update` 为 `assert False`，按 A 完成 Review。
2. 执行 `git update-index --assume-unchanged test_config.py`，将工作树中的断言改成 `assert True`，没有提交。
3. `git status --porcelain=v1 -z --untracked-files=all` 返回空；实际 pytest 为 2 Pass。
4. 平台前后源码采样均为 `captured A`，整体为 `verified`。真实 HTML 被接受为 A 的验证证据。
5. 交付 helper 的工作树检查也接受这个状态，推送 A 成功；从远端新克隆的提交 A 执行 pytest，退出码为 1。

提交 A 为 `160af640883e5e4d1fabc41e1ba444f4061d1e88`。结果文件同时保存已提交文件内容、实际工作树内容、源码审计和交付后实际 pytest 退出码。

影响：受检文件实际不同，但审计仍显示匹配提交；真实通过报告可以被归给实际失败的交付代码。

建议：核对受检工作树的实际内容，或明确拒绝会隐藏受检文件变化的索引标记；有不确定性时不能产生 `captured/verified`。执行采样和交付检查应共享同一套工作树一致性规则，并补充索引标记下的真实 pytest 回归。

证据：`/tmp/round4-review-20261209-index-flags-result.json`。

```sh
node /tmp/round4-review-20261209-index-flags.cjs
```

## 3. [P2] 不同 collectionRoot 的同名 Case 会合并成一个验证实例

位置：[feature-workflow.js:43](../src/feature-workflow.js#L43)，关联 [store.js:7347](../src/store.js#L7347)。

计划允许不同仓库路径和不同 `collectionRoot` 的 Case；`caseTarget()` 去掉收集目录前缀后得到相对 NodeID。编写阶段将这些 NodeID 平铺去重，验证阶段也只保存 HTML 中的裸 NodeID，实际执行的收集目录丢失。

隔离复现：

| Case | 仓库路径 | collectionRoot | 实际相对 NodeID |
| --- | --- | --- | --- |
| C1 | `first/test_config.py` | `first` | `test_config.py::test_update` |
| C2 | `second/test_config.py` | `second` | `test_config.py::test_update` |

两个 Case 均可登记为 implemented，但编写阶段的总 NodeID 被去重成一个。
实际仅在 `first/` 中运行 pytest，生成含一个实例的真实通过 HTML；源码审计的实际目录也为 `first/`。
使用这个裸 NodeID、上述报告和 `gaps=[]` 完成验证及交付，均成功。随后实际运行 `second/` 的 Case，退出码为 1。

影响：一个收集目录的结果能够覆盖另一个目录中的同名实例，缺少的执行不会被要求记录为缺口。单目录回归无法暴露此问题。

建议：收集、报告和验证使用包含实际 pytest 根目录／仓库相对路径的实例身份，按计划 Case 映射结果；对无法消除的名称歧义拒绝跨目录匹配。保留聚焦执行及显式缺口能力，不能用同一个裸 NodeID 代表两个不同 Case。

证据：`/tmp/round4-review-20261209-collection-root-result.json`。

```sh
node /tmp/round4-review-20261209-collection-root.cjs
```

## 4. [P2] 通用 complete 可以将未推送分支登记成已交付，且阻断正常补推

位置：[feature-workflow.js:193](../src/feature-workflow.js#L193)，关联 [store.js:7330](../src/store.js#L7330)、[feature-branch.js:60](../src/feature-branch.js#L60)。

完成 delivery 时，只要求调用方填写的 `commit` 与 `remoteCommit` 相等、`verifiedAt` 为有效时间。`verifyDelivery()` 实际仅检查本地源码和 Review／验证提交的差异，没有检查 origin 的远端分支。

因此，通用 CLI：

```sh
codex-skill-use feature-writing -- codex-feature-workflow complete delivery --file delivery.json
```

以及调用相同工作流方法的 HTTP complete 路径，可以直接将 `HEAD` 同时填入两个 commit 字段，将尚未存在的远端分支登记为 `pushed`。

隔离复现使用真实 CLI：

1. 完成所有前置阶段；验证阶段如实登记无业务执行的显式缺口，没有伪造测试通过。
2. 本地 bare remote 无任何分支。
3. 启动 delivery，使用通用 `complete delivery` 和上述自报字段完成，退出码为 0，状态为 succeeded。
4. 远端仍无分支。
5. 再执行正常 `deliver --repo ...`，退出码为 1：`The remote ref changed after delivery; inspect it before retrying`。已完成 delivery 不允许 restart，无法通过正常流程补推。

影响：摘要会展示不存在的远端交付结果，并把本可正常推送的 Task 锁在已完成状态。

建议：交付完成必须绑定平台实际核对过的 origin／分支／完整 commit。可以限制普通 complete 直接写入 `pushed`，或在服务端核实远端引用；检查应位于写事务外，并在入库时核对工作流修订。补充无远端分支、错误远端 SHA 及核对失败后的可恢复重试。

证据：`/tmp/round4-review-20261209-delivery-result.json`。

```sh
node /tmp/round4-review-20261209-delivery.cjs
```

## 验证结果与范围

| 本轮验证 | 结果 | 日志 |
| --- | --- | --- |
| 相关后端，隔离环境、文件并发 4 | 351 通过、0 失败 | `/tmp/round4-review-20261209-tests.log` |
| 应用源码语法 | 116 个文件通过 | `/tmp/round4-review-20261209-source.log` |
| 前端 TypeScript | 通过 | `/tmp/round4-review-20261209-types.log` |
| 差异格式 | `git diff --check` 通过 | 当前工作区 |

后端范围包含 Feature、终端 UI／输出、Task Series、媒体与任务文件清理、删除响应、全局配置、连接器、Skill 报告、Test Round 和生命周期。
本轮没有重跑全量后端、前端单测或浏览器套件；[上一轮修复记录](CODE_REVIEW_2026-12-09_ROUND3.md)中的全量结果不计入本轮。
四个复现均运行实际 pytest 或真实交付 CLI，使用独立 SQLite、Session 克隆、快照、产物和本地 Git remote；未调用真实业务测试端点或推送业务仓库。

这几轮反复出现的问题集中在 Feature 证据校验边界：生产者、源码、Case 和远端状态分别由命令名、Git 状态、裸 NodeID 和调用方字段推断。建议统一保留并校验实际生产者身份、工作树内容、带收集目录的实例身份和已核对的远端引用，避免不同阶段反复丢失归属信息。

## 修复与复查

2026-12-09 完成四项修复，改动保留在工作区，未提交、部署。

| 问题 | 实施与回归覆盖 |
| --- | --- |
| 登记调用冒认生产者 | External Attempt 增加独立的 `producer_invocation_id`；API 使用 `producerInvocationId`，CLI 保留 `--producer-invocation-id`。`skillInvocationId` 继续保存登记归因，不再自动供应 Feature 源码快照。实际命令及显式启动器均核对 Task／Turn／Attempt，补关联及终态重登记使用同一规则。直接／bash 包装登记、真实启动器、缺失 ID、版本冲突及迟到生产者均有回归。结果早于生产者时保持未验证，结束时间证明持久化，删除源 DONE 后也不会重新认领。 |
| 索引标记隐藏受检变化 | [feature-branch.js](../src/feature-branch.js) 的共享检查识别 `assume-unchanged`／`skip-worktree`；源码前后采样、分支准备和交付共用此规则，不修改用户索引。新快照保存 `worktreePolicy=visible-index-v1`，缺少此证明的旧快照不能补记为新版已核验。测试覆盖两类标记、恢复普通索引后的正常采样、拒绝 push 时远端仍为空及原索引保持不变。 |
| 跨根目录实例合并 | 新增 [feature-test-instances.js](../src/feature-test-instances.js)。编写总表及验证以仓库相对 NodeID 区分实例；Case 明细仍保留原 pytest NodeID。报告从实际生产命令的明确 `--rootdir` 确认根目录，不根据 cwd 猜测；不能确认范围时允许显式缺口，不允许认领已验证实例。后台登记时固定保存 `execution_command`，原 `.cmd` 后续改变不影响历史归属。真实 pytest 覆盖只执行 first 时不能覆盖 second、聚焦执行加缺口、两个根目录分别执行后完整验证，以及参数文本、目录逃逸、符号链接和不透明启动命令。 |
| 无远端也能完成交付 | [feature-branch.js](../src/feature-branch.js) 异步核对真实 origin／远端分支／完整 commit，Store 保存平台实际核对时间。通用 complete 与正常 deliver 共用证明检查，远端网络操作在写事务外，入库以工作流修订及 Task 身份约束。首次 push 前重新检查固定报告 ID／修订、源码和实例范围；后续同名报告不会替换原证明。CLI 在检查、开始、完成及失败记录之间保留修订约束。测试覆盖缺失远端、错误远端 SHA、失败后正常补推、异步核对期间重开验证、旧证明在 push 前被拒绝、固定报告复用及旧版四阶段的真实交付。 |

### 兼容性与集成合同

- 普通业务执行继续按原归因／报告流程工作，新增严格证明用于 Feature 验证与交付。
- 旧 Task、旧报告、已完成阶段及已交付记录保持可读，精确重放不改写原证据。
- 新验证需要明确生产者、通过新版索引检查的源码快照、真实 pytest HTML 及明确 `--rootdir`。缺少这些证明的执行应重新运行，或只登记缺口。
- `caseResults[].nodeids` 仍为相对 pytest 根目录的原始实例；平台派生的总表和验证 `nodeids` 为仓库相对实例。旧编写证据可结合冻结计划中的 `collectionRoot` 构造新验证列表。
- 真实失败、聚焦执行、显式缺口、同源码且证明有效的报告复用、只补交允许文档的交付和非强制推送行为均继续通过回归。

上述合同和使用示例已更新到 [Feature 使用文档](FEATURE_TASK_WORKFLOW.md)、[API](API.md#feature-task-流程与测试点文件) 和运行时 Feature 指令，包括两个同名 Case 位于不同根目录的示例。

### 验证结果

| 验证 | 结果 | 日志 |
| --- | --- | --- |
| 新增回归在修复前执行 | 索引隐藏、远端伪交付、跨目录去重三个断言如预期失败；bash 误归属的真实复现保留在审查证据中 | `/tmp/round4-fixes-red.log` |
| Feature 专项 | 34 通过 | `/tmp/round4-fixes-final-feature.log` |
| 最终全量后端，隔离环境、文件并发 4 | 1,063 项：1,062 通过、1 项既有 Native Codex observer hook 跳过、0 失败 | `/tmp/round4-fixes-backend.log` |
| 前端单测 | 118 通过 | `/tmp/round4-fixes-frontend.log` |
| 真实后端与浏览器，含 TypeScript 前置检查 | 34 通过 | `/tmp/round4-fixes-browser.log` |
| 最终应用源码语法 | 117 个文件通过 | `/tmp/round4-fixes-source-final.log` |
| 差异格式 | `git diff --check` 通过 | 当前工作区 |

全量后端包含最后补充的结束时间持久化及源 DONE 删除后仍拒绝认领的验证。此前专项中出现的提前交付错误文案不兼容已修正，保留原 CLI 错误合同；最终全量无失败。

复查确认：生产者、源码策略、实例身份及远端结果不再通过当前登记命令名、裸 NodeID 或自报 SHA 自动补全。Git 网络请求与 HTML 解析均位于数据库写事务外；固定报告修订、工作流修订和 Task 身份在对应提交边界再次核对。此次修复范围内未发现新增阻断问题。
