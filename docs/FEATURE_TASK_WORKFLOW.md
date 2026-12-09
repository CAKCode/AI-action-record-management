# Feature Task 分步流程

本协议按 `version`、`business` 和真实提测来源区分业务，不依赖云录制字段。
其他业务先阅读[通用登记指南](TASK_PLATFORM_REPORTING.md#business-integration)，
再参考[订单服务 Schema v2 设计文件](examples/task-reporting/feature-plan.v2.json)。
该文件仅用于格式演练；用真实需求、已有覆盖、目标文件和环境缺口替换后，才能进入实际 Task 的设计登记。

Feature Task 默认依次执行：

1. 读取提测文档，按原始 Feature 顺序拆解需求、记录来源和验收边界。
2. 冻结指定基线的独立源码副本，阅读现有 case／helper，设计测试点和完整 Case 名称清单。
3. 登记并归档同一份设计 JSON，提供导图和 Case 清单预览。
4. 按登记的 Case 设计复用、扩展或编写代码，记录真实收集到的 NodeID。
5. 提交受检源码，再顺序完成需求完整性、实际断言及清理两轮 Review。
6. 执行适用的聚焦验证，登记真实测试结果与缺口。
7. 补交允许的分析／映射文档，推送临时分支，核对远端 commit 并登记交付。

步骤自动推进，不增加逐阶段人工批准。需求不清、源文档不可访问、环境不足或 push 失败时，记录真实原因；
不能虚报完成，也不以“所有产品测试必须通过”作为交付的前置条件。已有生效用例可以直接复用，不要求凑出新 Python 文件。

分支规则固定为 `temp/版本号-业务名`，例如 `temp/3.19.1-cloud-recording`，不保留括号，不追加 Task ID。
版本、业务、原文位置及文档修订／摘要在分析开始后冻结。既有 Skill 中的 `coverage/<...>` 示例不再决定 Feature Task 的交付分支。
分支在准备阶段即登记为尚未推送，只有远端 SHA 与交付 HEAD 一致后才显示已推送。

## 页面

任务摘要沿用回归的实际执行统计、Pass／Fail／Skip、pytest HTML 和失败分析入口。
未执行时显示“尚未执行测试”，设计数和工作阶段不计作执行结果。
“业务轨迹”Tab 使用原有业务事件时间线，不挂载独立 Feature 流程面板。
设计 JSON 归档并绑定到文件登记阶段后，提供导图、Case 清单及下载入口。
任务摘要在测试信息上方显示 Feature 流程卡片，包含步骤概览、交付分支和完整交付 Commit；分支与 Commit 均可单独复制。
未交付时明确显示尚未登记交付 Commit，不使用源码基线或验证提交代替。
导图预览和 Case 清单入口均在摘要的 Feature 卡片内，读取同一份已归档设计文件；点击或用键盘打开后，可在大窗查看完整导图及 Case 详情。

导图按“版本 → 原始需求 → 测试点 → Case”展开。可展开／收起、缩放、适应窗口、搜索；
点击测试点或 Case 查看前置、输入、业务步骤、预期、清理及代码位置，侧栏保留原文位置和文档版本。
清单可按中文业务名、函数名、文件或测试点筛选。一个 Case 可关联多个测试点，按 Case ID 去重计数。
计划名称与收集后的实际 NodeID 分开记录。
文件由现有托管报告链路保存，保留文件名、大小、SHA-256 和 Task 归属，刷新页面后继续可见。
已有流程保留四阶段、Schema v1 和原证据；新建流程为 workflowVersion 2、七阶段、Schema v2。
历史导图仍可打开，未记录独立 Case 清单的旧文件显示明确说明。

## 运行时命令

命令在平台托管 Task 内使用，写入操作通过实际业务 Skill 的 `codex-skill-use` 执行。
状态、阶段和文件归属存于当前 Task；分析步骤不创建 pytest Test Round 或 Step Run。

```bash
codex-feature-workflow status
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow configure --file configuration.json
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow start analysis
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow complete analysis --file analysis.json
# 先按业务 Skill 冻结独立源码，并向 Task source 登记原始 commit / manifest SHA。
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow start case-design
codex-feature-workflow template
```

`configuration.json` 的结构：

```json
{
  "version": "3.19.1",
  "business": "cloud-recording",
  "source": {
    "location": "https://example.invalid/submission",
    "title": "提测文档真实标题",
    "revision": "文档真实修订",
    "sha256": ""
  }
}
```

以上 URL 和内容仅说明格式，实际任务必须读取真实提测文档。`source.location` 也可为可访问的绝对文件路径；
至少记录真实文档修订或文件 SHA-256，URL 不得包含口令或 token。

`analysis.json` 包含 `summary` 和原始 `requirements` 数组，每项为 `{ id, title, locator, description }`。

## 测试点文件

`codex-feature-workflow template` 输出待填写的 JSON 骨架。新文件使用 Schema v2，在配置字段之外增加 `title` 和
`requirements`。每项需求保留第一步的 ID、标题、原文位置、描述及顺序，并增加 `points`：

```json
{
  "id": "TP-001",
  "title": "更新后查询新配置",
  "kind": "normal",
  "priority": "P1",
  "coverage": "extend",
  "preconditions": "已创建有效任务",
  "inputs": "本次变更的明确配置值",
  "steps": ["提交更新", "查询配置"],
  "expected": ["查询结果与本次输入一致"],
  "existingCases": ["test_config.py::test_update"]
}
```

`kind` 为 `normal/boundary/error/state/compatibility/performance/manual`，
`coverage` 为 `reuse/extend/new/manual/unclear`，优先级为 `P0` 至 `P3`。
最多 200 条需求、总计 1000 个测试点，文件不超过 2 MiB；每个测试点必须包含可见的操作和预期。
手工项、条件项和不明确规则应如实标记，不能用空断言或虚构用例表示覆盖。

根级 `cases` 数组必须在编写代码前列齐，例如：

```json
{
  "id": "CASE-001",
  "title": "更新后查询到新配置",
  "functionName": "test_update",
  "filePath": "test_config.py",
  "collectionRoot": "",
  "className": "",
  "strategy": "extend",
  "pointIds": ["TP-001"],
  "preconditions": "已有可查询的有效任务",
  "inputs": "与原值不同的有效配置",
  "parameters": "沿用该函数的合法模式参数",
  "steps": ["更新配置", "查询同一任务"],
  "expected": ["查询结果与本次提交的新值一致"],
  "cleanup": "由现有任务 fixture 回收本例资源",
  "existingNodeids": ["test_config.py::test_update"],
  "gapReason": ""
}
```

自动化 `reuse/extend/new` 必须指定真实拟定函数名和相对 `.py` 路径，`reuse` 还需实际已有 NodeID；
`filePath` 相对源码根目录，`collectionRoot` 显式记录 pytest 的根目录（相对源码仓库）；执行时用 `--rootdir` 指定同一目录。
计划中的 `existingNodeids` 和编写阶段的 `caseResults[].nodeids` 使用 pytest 原始 NodeID，从文件路径中去掉该根目录前缀。
平台派生的编写阶段总 `nodeids` 以及验证阶段 `nodeids` 使用仓库相对路径，保留根目录身份。
续跑旧版已编写记录时，用原 `caseResults` 与计划 `collectionRoot` 组合构造新的验证列表；不改写旧阶段证据。已完成验证的精确重放保留原格式。
例如文件 `cloud_recording/restful_api/test_config.py`、收集目录 `cloud_recording/restful_api` 对应 `test_config.py::test_update`。
`manual/unclear` 必须解释缺口，不能虚构函数名。每个测试点至少关联一个 Case，参数实例放在同一设计函数内，
不重复登记相同文件／类／函数目标。最多 1000 个 Case 和 5000 条 Case／测试点关联。

用真实前台命令生成完整文件后，冻结设计，再进入文件登记：

```bash
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow complete case-design --file feature-test-plan.json
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow start test-plan
```

按现有 Skill Report 约定发布同一文件，绑定其真实已完成产出命令：

```json
{
  "reportType": "business-result",
  "executionEvidence": { "commandExecutionId": "实际产出文件的已结束前台命令ID" },
  "artifacts": [
    { "key": "test-plan", "kind": "feature-test-plan", "path": "/Task输出目录/feature-test-plan.json" }
  ]
}
```

这是标准 Schema v2 报告的相关字段，完整报告还需标题、摘要、Skill 身份和 sections。
通过 `codex-skill-report publish --file REPORT.json --json` 发布并确认归档后，
将 `{ "reportId": "真实报告ID", "artifactKey": "test-plan" }` 保存为登记文件，再执行：

```bash
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow complete test-plan --file registered-plan.json
```

平台会验证文件属于当前 Task、种类正确、内容摘要有效，且文档身份、需求顺序与第一步一致，
并要求归档文件的规范化指纹与已登记 Case 设计相同。
仅在聊天中提供文件路径不算登记完成。测试点 JSON 始终托管复制，独立于后来对源文件的修改。

## Case 与交付

复用设计前已冻结的当前 Task 独立源码副本和不可变源码基线；
不要在共享仓库切分支，也不要把测试后的 HEAD 冒充初始源码 commit。

```bash
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow prepare-branch --repo "$SOURCE_ROOT" --base-branch "$BASE_BRANCH"
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow start cases
```

在原有合适文件中复用或补强 case，保留中文业务步骤及每条新增断言的说明、适用通用检查和清理。
`cases.json` 登记 `summary`、`gaps`、语法／收集 `validation` 证据和
`caseResults:[{caseId,status,nodeids,reason}]`，每个设计 Case 记录一次。
状态为 `implemented/reused/manual/blocked`；实际 NodeID 必须匹配登记的文件／类／函数，
手工／阻断项需解释原因且不得声称已收集。文件与 NodeID 总表由这些映射派生；总表中的 NodeID 已补回 `collectionRoot` 前缀。
实际测试、失败分析和 pytest HTML 继续使用已有业务 Skill 与 Test Round 合同。

```bash
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow complete cases --file cases.json
# 先提交实际受检的源码；评审／验证登记该完整 Git commit。
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow start review
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow complete review --file review.json
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow start validation
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow complete validation --file validation.json
# 可补交下文允许的交付文档，然后推送：
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow deliver --repo "$SOURCE_ROOT"
```

交付命令要求当前分支正确且工作树干净，使用普通 push 并核对 `ls-remote`。不强推、不合并 staging、不覆盖非快进提交。
失败保留分支及阶段原因；响应丢失后重复交付先检查远端，同一交付 commit 可安全重放。
首次交付会核对实际推送内容是否同时受到最后一轮断言 Review 和验证 commit 的覆盖。
后续只允许修改仓库根目录 `README.md`、`CHANGELOG.md`，或 `docs/` 下的 `.md`、`.txt`、`.xmind` 文件。
源码、配置、fixture 和生成数据变化均须重新审查、验证。推送固定使用检查过的完整 commit，避免本地分支移动后推送另一份内容。

`review.json` 为 `{summary,reviews:[{kind:"requirements",summary,revision,findings,corrections,gaps},
{kind:"assertions",summary,revision,findings,corrections,gaps}]}`；每轮 revision 为实际评审的完整 Git commit。
`validation.json` 为 `{summary,commit,collection,nodeids,reportKeys,gaps}`；记录实际测试提交、收集证据和本 Task 的测试报告键，
NodeID 必须是编写阶段实际登记的精确收集实例，并出现在关联报告已归档、通过摘要校验的 pytest HTML 结果行中。
验证文件使用仓库相对 NodeID；平台根据实际生产命令中明确的 `--rootdir`，将 HTML 原始 NodeID 转成同一身份后核对。
工作目录不一定等于 pytest 根目录，因此缺少明确 `--rootdir`、使用无法解析的启动命令或根目录位于独立源码目录之外时，不能据此声明已验证的实例。
仅有收集清单、命令选集、Pass/Fail 数量或报告摘要不构成已验证实例；无法读取结果、结果未知或 HTML 完整性失败时不能声明这些实例已验证。
报告必须是本 Task 中具备结束执行证据的 `test-result`，平台固定保存其 ID 与修订，并在异步解析后再次核对修订。
允许只执行部分 Case：`nodeids` 只填写有实际结果的实例，在 `gaps` 说明其余缺口；无实际结果时填写 `nodeids: []`。
不存在、其他 Task、非测试结果及仍在运行的报告都会被拒绝；真实失败结果可以登记，未执行时明确缺口。
测试执行记录还必须具备平台采集的源码证据：执行前后记录独立源码目录、Git commit 和受检文件指纹，验证时与 `validation.commit` 对照。
源码相同的旧报告可以复用；只补交允许的文档不影响复用。源码已变化、工作树存在未提交的受检文件，或只有结束事件而缺少执行前版本时，不能用该报告声明本次已验证。
采样及交付都拒绝会隐藏受检变化的 `assume-unchanged`／`skip-worktree` 索引标记；平台不会修改调用方索引。
新版前后快照带有 `worktreePolicy: "visible-index-v1"`，避免把缺少索引核验的旧快照补记为已核验。
旧 Task、旧报告继续可读；缺少新版工作树或明确根目录证据的旧执行应重新运行，或不声明其验证实例并在 `gaps` 明确记录缺口。
首次推送前会重新核对已固定的报告 ID／修订，后来的同名报告不会替换原验证证据；已交付记录保留原历史。
Review 和验证未完成，或受检源码后来变化时，交付命令在 push 前拒绝执行。

实际测试应从独立源码目录执行，通过冻结快照内的真实业务 Skill 启动。例如在工具的 `workdir` 中指定实际 `SOURCE_ROOT`，
命令使用单条、字面参数的 Skill 包装；下例的 Skill 和文件须替换为本项目实际值：

```sh
codex-skill-use order-service-test -- python3 -m pytest --rootdir=. tests/test_orders.py --html=.feature-output/orders-RUN_ID.html --self-contained-html
```

原生终端历史可能晚到，平台按 Task／Turn／Attempt、命令参数摘要、工作目录和时间范围关联实际 Skill 调用，使用子进程执行前后的源码证据。
不要在这条测试启动命令中拼接 `cd`、变量展开或多个 shell 命令；工作目录交给工具参数，环境值由业务 Skill 或子命令设置。
用于 Feature 验证的后台执行必须显式关联真实生产命令或启动器；登记调用的 `skillInvocationId` 只负责归因，不会自动充当生产者。加一层 bash／Python 包装也不会改变这一规则。
登记后补关联生产者会重新核对审计；验证时也重新解析实际生产者，旧记录中错误保存的 helper 版本不会被用作证明。真实生产命令与启动器版本冲突时保留为未验证。
结束时平台再核对源码。CLI 例如：

```sh
codex-skill-use order-service-test -- codex-background-track register \
  --pid 12345 --log /absolute/session/task/orders.log \
  --test-round-id ROUND_ID --step-run-id GROUP_RUN_ID \
  --artifact pytest-html:pytest-html:/absolute/session/source/.feature-output/orders-RUN_ID.html \
  --source-command-execution-id REAL_PRODUCER_COMMAND_ID --json
```

若实际启动器只有 Skill 调用记录，可改用 `--producer-invocation-id REAL_LAUNCHER_INVOCATION_ID`。
ID 必须属于该 Task／Turn／Attempt；API 对应 `sourceCommandExecutionId`／`producerInvocationId`。
这些 ID 指向执行历史中的真实生产者，不能填登记命令的 ID。没有生产者证据时重新执行，或只记录缺口。
若由实际启动器自己登记，可将启动器继承的 `CODEX_SKILL_INVOCATION_ID` 作为明确的 `--producer-invocation-id` 传给 helper；后补登记时使用启动器先前保存的 ID。
已完成结果早于所绑定生产者时，平台保留为未验证；该结束时间证明会持久化，源 DONE 文件清理后也不会被重新认领。
登记时 `.cmd` 应保存实际 pytest 命令及 `--rootdir`；平台固定保存该命令用于验证，后续修改 `.cmd` 不改变历史实例归属。
测试输出放到 Task 的输出目录或项目已有的 Git 忽略目录，保持受检源码可核对。源码证据由平台采集，不能通过报告自行填写 commit 来替代。
上述 `.feature-output/` 应已列入提交过的 Git 忽略规则；`RUN_ID` 每次运行替换成唯一值。后台 HTML 须位于 META 声明的实际执行目录内，示例中为独立源码目录下的忽略目录。

聚焦执行的 `validation.json` 示例（替换为实际提交、实例和已归档报告键）：

```json
{
  "summary": "已验证配置更新，非法输入场景待补环境",
  "commit": "实际测试的完整 Git commit",
  "collection": "实际收集 2 个实例，本次仅执行其中 1 个",
  "nodeids": ["tests/test_orders.py::test_update"],
  "reportKeys": ["orders:focused:initial"],
  "gaps": ["tests/test_orders.py::test_invalid_input：依赖故障注入环境，尚未执行"]
}
```

同一仓库中，不同 pytest 根目录的同名函数需要保留各自身份：

| Case 文件 | collectionRoot | `caseResults[].nodeids` | 验证 `nodeids` |
| --- | --- | --- | --- |
| `first/tests/test_orders.py` | `first` | `tests/test_orders.py::test_update` | `first/tests/test_orders.py::test_update` |
| `second/tests/test_orders.py` | `second` | `tests/test_orders.py::test_update` | `second/tests/test_orders.py::test_update` |

分别在工具工作目录 `SOURCE_ROOT/first`、`SOURCE_ROOT/second` 执行带 `--rootdir=.` 的实际命令。
若只执行 first，验证只填写 first 的仓库相对实例，并在 `gaps` 说明 second 未执行；first 的同名结果不能替代 second。

`complete delivery` 的 JSON 字段只作为待核对信息。平台会检查 origin、远端分支和完整 commit，并以实际核对时刻记录 `verifiedAt`；远端不存在或 SHA 不符时返回 `409`，阶段仍可重试。
推荐始终使用 `codex-feature-workflow deliver --repo SOURCE_ROOT` 完成正常推送与核对；它会在推送前复核验证证据，推送后再确认远端，失败可在原 Task 重试。旧版四阶段流程的新交付同样要求实际远端证明。

交付前修改了源码，可以在原 Task 内重开相关阶段：

```sh
# 源码变化：重开 Review，同时撤销后续 validation、delivery 的当前成功状态。
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow restart review
# 如收集实例也变化，应先重开 cases，再依次重做 Review、验证。
codex-skill-use write-readable-pytest-cases -- codex-feature-workflow restart cases
```

`restart` 仅支持 `cases/review/validation`，目标阶段进入运行中，后续阶段恢复待执行，历史证据仍保存在事件中。
已成功交付的流程不能重开；旧版四阶段流程继续按原合同续跑。
尚未交付的新版 Task 若曾用源码摘要代替 Git commit，应重开相关 Review／验证，补充真实提交后再交付。

## HTTP 合同

- `GET /api/sessions/:id/feature-workflow`：读取配置、源码基线、阶段状态、文件和交付证据。
- `PUT /api/sessions/:id/feature-workflow`：登记文档、版本和业务。
- `POST /api/sessions/:id/feature-workflow/baseline`：登记独立仓库、基线分支／SHA 和临时分支。
- `POST /api/sessions/:id/feature-workflow/stages/:stage/start|restart|complete|fail`：推进、重开阶段或记录失败。

新流程 `stage` 为 `analysis/case-design/test-plan/cases/review/validation/delivery`；
已存在旧流程仍为 `analysis/test-plan/cases/delivery`。沿用 Task 创建时间／UUID 请求头；
请求可携带 `expectedRevision`，过期状态返回 409。非 Feature Task 返回 400；已完成历史不能写入。
前序步骤未完成、导图未归档、源码分支未登记或远端 SHA 不匹配时拒绝推进。
Task 删除级联删除流程记录，状态和托管文件沿用平台备份／清理边界。

## 验证与应用记录（2026-12-08）

- 后端全量 1025 项：1024 通过，1 项既有 Native Codex observer hook 测试跳过。
- 前端 111 项单测、115 个应用源码文件语法检查及 TypeScript 检查通过。
- 模拟浏览器全量 81 项、真实后端浏览器全量 34 项通过。
- 最终版本另复验 6 项 Feature／Git 专项和 1 项真实 Feature 文件登记、导图及跨 Task 权限场景。
- 覆盖顺序约束、真实归档文件绑定、需求身份和顺序、文档不可访问后的恢复、阶段重试、Task 代际、
  流程删除级联、正常 push、远端 SHA、非快进保护、交付重放，以及导图转义、搜索、展开、刷新和窄屏。
- 首轮并行运行中，既有进程回收和大列表分页各出现一次时序失败；相关进程用例单独复验通过，
  随后以有界并发跑完后端，并独立重跑浏览器全量通过，没有放宽断言。

验证使用隔离 Task、本地 bare Git 远端和线上只读检查；具体业务版本的需求分析、case 与远端交付在相应 Feature Task 中执行。

应用通过空闲维护门控，切换时全部活动计数为 0。新 Launcher 为 `1833299`，实例为
`c09a455d-614a-4281-b8be-7ff1c96bc3f5`，前端入口 `assets/index-UHxjEf9M.js`。
线上浏览器已确认现有 Feature Task 能读取四阶段状态并显示流程面板，原生导图预览路由可访问，页面无 JavaScript 错误。
运行时、数据库及状态不变量正常；既有 9 条历史归档缺失仍使 Health/Ready 返回 503。

证据：

- `/tmp/feature-workflow-backend-verified.log`
- `/tmp/feature-workflow-final-focused.log`
- `/tmp/feature-workflow-frontend-unit.log`
- `/tmp/feature-workflow-browser-verified.log`
- `/tmp/feature-workflow-all-real.log`
- `/tmp/feature-workflow-final-real.log`
- `/tmp/feature-workflow-deployment.json`
- `/tmp/feature-workflow-production-verification.json`
- `/tmp/feature-workflow-production.png`

## 真实业务试运行（2026-12-08）

Task `cloud-recording-feature-410-20261208t040751z` 读取并冻结云录制 4.1.0 提测页修订 142：
原文 98,212 字节，SHA-256 为 `388ab4b189e139be1e3e023acb3b508b0c2f256899ba3e7dbe74cd7431a5430f`。
按原表顺序登记 24 条需求和 189 个测试点；176 个点的现有自动化覆盖待源码核实，
13 个点为手工／契约检查，设计数量不表示业务执行通过。

报告 `skill-report-7ff2d65a-62ac-41c6-8df4-bcda7fce4d51` 已归档导图 JSON，
SHA-256 为 `1b0a75fefee8c23bc0edb224256de553f7ca10afee062f8efc68dad1fa4d461d`。
真实浏览器确认全部 214 个节点可渲染，点击测试点可读取详情，刷新后仍可打开，页面没有 JavaScript 错误。
用户随后确认源码分支为 `test/3.19.0-cloudrecord`，在同一 Task 续跑源码准备、case 与交付，
交付分支为 `temp/4.1.0-cloud-recording`。

试运行暴露旧审计读取器只处理 `custom_tool_call`、忽略原生 `function_call` 的兼容问题：
文件已生成时，平台仍没有可绑定的前台命令 ID。修复同时识别原生 shell 调用和文本进程回执，
保留轮询的原始命令身份、退出码及分段输出；普通 Provider 调用不登记为 shell 命令，
也不会把 shell 打印的业务 JSON 当作进程回执。
新增复现先失败，再通过；命令解析、报告归档和运行恢复共 175 项检查全部通过。

当前 Task 已通过现有恢复工具从原始 rollout 补录真实产出命令并完成导图登记，没有构造执行证据。
常驻进程仍需在获准的空闲维护窗口加载修复；本次记录不表示已经重启平台。
证据位于 `/tmp/feature-native-audit-before.log`、`/tmp/feature-native-audit-after.log`、
`/tmp/feature-native-audit-live-recovery.json` 和 `/tmp/feature-410-demo-preview-verification.json`。

## 七阶段改版验证与应用（2026-12-08）

- 后端全量 1030 项：1029 通过，1 项既有 Native Codex observer hook 跳过；最终 Feature／Git 专项 8 项通过。
- 前端 113 项单测、类型检查、115 个应用文件语法检查通过。
- 浏览器全量 82 项通过；最终版导图、Case 清单、历史文件、窄屏及刷新专项 3 项通过。
- 真实后端浏览器全量 34 项通过。首次全量暴露测试夹具与后台归档的所有权竞争，
  夹具改为使用现有归档租约后全量复验通过，文件归属和摘要校验保留。
- 覆盖缺失 Case 名称、重复函数目标、未关联测试点、设计与归档指纹不一致、
  计划函数与收集 NodeID 不一致、Review／验证缺失、提前 push，以及源码目录与收集目录差异。

空闲维护切换的新 Launcher 为 `1891299`，实例为 `9b868e9d-0cc0-4d69-9fc4-ce5ce0589a33`，
前端入口为 `assets/index-CeBnoeqg.js`，切换时所有活动计数均为 0。
切换命令返回 `ok=true`；整体 `ready=false` 仍由原有 9 条缺失外部归档导致，
执行器 `runtime.ready=true`、数据库和状态检查正常，维护租约已释放。

用户确认作废旧远端临时分支后，按原 SHA `47f8e6cc5dca99a88caed1515bb6caf5226819f3`
校验删除 `temp/4.1.0-cloud-recording`，旧 Task 停用且保留历史，
旧提交保留于原独立仓库的 `retired/4.1.0-cloud-recording-20261208t071401z`。
替代 Task 为 `cloud-recording-feature-410-v2-20261208t071401z`，基线仍为用户确认的
`test/3.19.0-cloudrecord`，重新读取提测页并从基线独立克隆，不继承旧临时分支代码。

线上只读浏览器已确认新 Task 摘要不挂载 Feature 流程，七阶段仅在业务轨迹出现，
旧 Task 的四阶段历史保持可读，加载的是新前端且没有 JavaScript 错误。

证据：

- `/tmp/feature-case-design-backend-full.log`
- `/tmp/feature-case-design-final-backend.log`
- `/tmp/feature-case-design-final-unit.log`
- `/tmp/feature-case-design-browser-full.log`
- `/tmp/feature-case-design-browser-final.log`
- `/tmp/feature-case-design-real-verified.log`
- `/tmp/feature-case-design-retirement.json`
- `/tmp/feature-case-design-deployment.json`
- `/tmp/feature-case-design-production-readiness.json`
- `/tmp/feature-case-design-production-verification.json`

实跑继续核对时，还复现了设计命令的 Skill 名称含 `pytest`、被误识别为回归通过的问题。
Feature 的流程报告、设计附件及 `--collect-only/--co` 回执现已从测试执行来源中排除，
仍保留在业务轨迹；实际测试结果报告、Pass／Fail／Skip 及 pytest HTML 继续使用原有结果链路。
该复现先失败，修复后 113 项前端单测及 6 项 Feature／报告浏览器专项通过。
最终前端入口为 `assets/index-Cw4j_OAJ.js`，后端实例保持上述维护切换后的实例。

新 Task 实际冻结提测文档修订 144，正文 SHA-256 为
`240948074bcd300095b71553887c7e283ef9beec95a00366209e66014eabaef2`，
并从 `test/3.19.0-cloudrecord` 冻结 `d66d9decacae4bddfc61b633007b9cc2ed07327b`。
已归档 24 条需求、68 个测试点、68 项 Case 设计，其中 8 项计划自动化、60 项手工／条件验证。
设计文件 SHA-256 为 `0760d584e9c4b2333c959fa62e6ad88d58658cfdc2e6aa2604f294501413c6b0`。
文件于 `07:34:45 UTC` 完成归档、`07:35:08 UTC` 登记完成，编写阶段于 `07:35:29 UTC` 开始。
真实页面验证了全部 68 行清单、具名 Case 导图节点及详情、清单刷新恢复，页面没有 JavaScript 错误。
随后 Task 已实现 8 个函数并收集 87 个实际 NodeID；这些是收集结果，不表示业务验证通过。

补充证据：`/tmp/feature-case-design-summary-producer-before.log`、
`/tmp/feature-case-design-summary-final-unit.log`、`/tmp/feature-case-design-summary-browser.log`、
`/tmp/feature-case-design-before-authoring.json`，
以及 `/tmp/feature-case-design-production-case-list.png` 和 `/tmp/feature-case-design-production-map.png`。
