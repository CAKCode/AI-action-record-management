# Task 平台登记与卡片使用指南

本文面向需要把测试、部署、失败分析或其他业务结果登记到 Task 平台的 Skill 作者和维护者。
平台登记由两部分组成：先登记真实执行，再发布结构化卡片。执行登记保存 PID、LOG、DONE、STATE、META
和 artifact 归属；结构化卡片负责展示状态、指标、业务结论和可展开详情。两者使用同一个真实执行身份
关联，不能用一个虚假的汇总执行代替多个真实执行。

平台卡片协议当前使用 **Card Templates v1 + Schema v2**。六种卡片类型决定展示方式，不限制业务 Skill
名称、项目名称或历史 `reportType`。固定字段和可运行示例见[固定上报卡片规范](REPORT_CARD_TEMPLATES.md)
和[字段参考](../skills/task-reporting/references/cards.md)。

<a id="business-integration"></a>

## 接入其他业务的最短路径

适用于订单接口、转码、播放器、部署、巡检等业务。业务负责实际命令、选集、断言和结论，
平台负责执行身份、报告修订、归档和页面展示。接入时复用以下入口，不需要为每个业务开发一套卡片页面。

| 步骤 | 业务维护者需要做什么 | 可直接使用的入口 |
| --- | --- | --- |
| 先看格式 | 在本项目根目录生成并校验演示报告，不连接线上平台 | [八份模板本地演练](REPORT_CARD_TEMPLATES.md#local-template-demo) |
| 准备 Skill | 让实际业务 Skill 和需要的辅助 Skill 可被新 Task 快照发现 | 本文“开始前的条件” |
| 创建 Task | 项目填写自己的业务名，测试类型按 Feature／回归选择，填写完整目标与工作目录 | 平台任务页；自动化调用见 [API 参考](API.md#任务接口) |
| 接入启动点 | pytest 先收集并规划完整轮次；原业务方式启动后登记真实进程和文件 | 本文“标准登记命令” |
| 接入结果点 | 业务适配器将实际结果写成模板输入，再发布同一逻辑报告的终态修订 | [输入字段及八份示例](../skills/task-reporting/references/cards.md#result-data-input) |
| 接入文件产出点 | 分析 HTML、Feature 设计文件绑定实际产出命令，再登记附件 | 本文“前台分析文件”和“其他业务 Feature 接入” |
| 验收 | 核对执行、报告、文件和页面属于同一 Task，刷新后仍可访问 | 本文“接入验收与排障” |

示例业务标识可以使用 `order-api-test`（Skill）、`order-service`（项目／Feature 业务名），
它们只是占位名称；真实发布时必须替换为已安装、已进入该 Task 冻结快照的 Skill。
项目、标签和 `reportType` 分别表示业务归属、检索标签和报告用途，不能互相代替。

不在托管 Task 中时，可以生成和校验报告；实际发布需要平台注入的运行上下文。
不要从另一个 Task 复制身份，或手工设置 `CODEX_TASK_*` 把本地演示当成真实执行。

### 先约定这些稳定身份

| 身份 | 订单业务示例 | 规则 |
| --- | --- | --- |
| `skillId` | `order-api-test` | 实际完成该操作的 Skill；不是 `task-reporting` |
| `reportKey` | `order:initial:api` | 同一逻辑报告的 running／terminal 不变，另一次业务重跑另用 key |
| 轮次 `key` | `initial`、`rerun-1` | 小写字母、数字、点、下划线或连字符；同一业务波次只有一轮 |
| 执行组 `key` | `api`、`profile-b` | 同一轮内唯一；不同机器、mark 或 profile 可以是不同组 |
| `scopeKey` | `order-api-staging` | 标识同一环境／配置范围，便于正确关联重跑 |
| artifact `key` | `api-initial-html` | 同一文件身份保持不变；CLI 的 `KIND:KEY:PATH` 中 key 不再含冒号 |

平台返回的 `roundId`、`stepRunId`、`externalAttemptId`、`commandExecutionId`、`reportId` 是真实身份，
应保存返回值，而不是从上述业务 key 拼接或推算。HTML 改名不代表新执行；Technical retry 也不是业务 rerun。

## 一次登记的完整链路

托管 Task 中，业务 Skill 应按下面顺序执行：

```text
pytest 实际收集选集并规划完整 Test Round（非测试命令跳过此步）
  -> 业务命令启动
  -> 登记 External Attempt、Step/Run 和已知 artifact
  -> 发布同一 reportKey 的 running 卡片
  -> 业务命令结束，Worker 核对 DONE/STATE/META
  -> 发布同一 reportKey 的 terminal 修订
  -> 平台归档已登记的 HTML、日志和媒体资源
```

一个逻辑 Run 使用一个稳定 `reportKey`。运行中和终态是同一张卡片的不同 revision；不要为终态另造
`final-result` 或 `final-evidence` 卡片。独立的业务重跑使用新的 Run 和新的 `reportKey`，技术重试仍是
同一个 Step Run 下的 External Attempt generation。

## 开始前的条件

### 让平台发现业务 Skill

平台管理的 Skill 可以在 Skills 页面创建或导入 ZIP；已有 Codex Skill 由服务实际使用的
`SOURCE_CODEX_HOME/skills`（用户级）或 `WORKSPACE_CODEX_SKILLS_DIR`（项目级）发现。
不是把 Skill 文件放进任意业务仓库，就会自动进入平台快照。来源和导入格式见[用户手册](USER_GUIDE.md#skills)。

新业务 Skill 的目录名与 `SKILL.md` 的 frontmatter 名称一致，例如：

```markdown
---
name: order-api-test
description: 执行订单接口测试，并在托管 Task 中登记测试轮次、执行、结果和 HTML。
---

# 订单接口测试

先按本业务约定准备环境、收集选集并执行测试，再按平台登记约定发布实际结果。
保留真实命令、退出码、断言结果和清理步骤；统计来自本轮实际输出。
```

将本文后面的接入约定和实际业务命令写入自己的 Skill；在平台确认该 Skill 已启用，再创建新 Task。
只生成本地模板时不需要安装此演示 Skill；真实 `codex-skill-use` 会验证它确实存在于任务快照。

### 运行上下文与目录

业务 Skill 在托管 Task 中必须能读取这些平台变量：

| 变量 | 用途 |
| --- | --- |
| `CODEX_TASK_ID` | 当前 Task ID |
| `CODEX_TASK_TURN_ID` | 当前 Turn ID |
| `CODEX_TASK_ATTEMPT_ID` | 当前 Attempt ID |
| `CODEX_TASK_SKILL_SNAPSHOT` | 当前 Task 冻结的 Skill 快照 |
| `CODEX_TASK_WORKSPACE_MODE` | `shared` 或 `session-clone` |
| `CODEX_TASK_SESSION_ROOT` | Session 模式的 Task 根目录 |

所有平台 CLI 都应通过实际执行业务的 Skill 包装：

```bash
codex-skill-use <实际业务Skill> -- <平台CLI> ...
```

这样平台才能记录真正执行命令的 Skill、版本和内容哈希。没有托管 Task 上下文时，不要伪造
`externalAttemptId`、`commandExecutionId` 或 Task ID；业务结果可以正常完成，但跳过平台卡片发布并在业务回复中说明。

`shared` 模式使用业务项目的当前工作目录；`session-clone` 模式登记范围使用
`CODEX_TASK_SESSION_ROOT`，源代码和 Run 输出分别位于 Session 的 `source/` 与 `task/` 子树。两种模式都必须让
LOG、DONE、STATE、META、HTML 和其他可变输出使用本轮唯一的 Run 路径，避免并行 Run 覆盖文件。

平台保存 stdout、stderr、CLI transcript、后台日志和报告文件的原始内容。卡片是这些原始证据的结构化索引，
不能用卡片摘要替换日志，也不能为了页面展示改写或屏蔽原始日志。卡片字段只填写业务结论、指标和可展示的执行信息。

需要后台执行时，快照还应包含业务实际使用的 `run-in-background`；需要查询平台时包含
`codex-task-platform-api`。模板生成和发布通过平台提供的 `codex-skill-report` 完成，
不把本机 `/home/...` 路径写进业务 Skill。源 Skill 更新对后续新 Task 快照生效，不重写已有快照。

### 页面展示由平台统一控制

| 页面 | 当前展示约定 |
| --- | --- |
| 任务摘要 | 实际测试统计、Pass／Fail／Skip／Error、HTML 与失败分析入口；无执行结果时显示尚未执行 |
| Feature 摘要卡片 | 七阶段概览、导图小窗及放大、Case 清单、可复制的交付分支和完整 Commit |
| 业务轨迹 | 原有业务事件时间线，不挂载独立 Feature 流程面板，不重复堆叠 HTML 附件 |
| Agent 记录 | 实际命令、Skill invocation、归因及执行详情 |
| 后台与调度 | 已登记后台执行、状态证据和既有后续检查 |

业务 Skill 填结构化事实，不通过标题、Markdown 或自定义 HTML 决定一个区块放在哪个 Tab。
通用 `workflow-progress` 阶段表也不会自动生成 Feature 卡片，后者需要专用阶段与文件登记。

## 六种卡片怎么选

| 类型 | `reportType` | 适用场景 | 主要内容 |
| --- | --- | --- | --- |
| 测试结果 | `test-result` | pytest、接口验证、兼容性回归、重跑 | 用例/结果/说明、Pass/Fail/Skip/Error/XFail、HTML |
| 部署结果 | `deployment-result` | 服务、组件或镜像部署 | 目标、组件、版本、开始/结束时间、结果 |
| 部署版本信息 | `deployment-version` | 部署涉及版本变更或核验 | 组件、版本、提交、镜像、核验状态 |
| 失败分析 | `failure-analysis` | 对已完成执行做归因、聚类和下一步判断 | Finding、分类、证据、预期/实际、下一步 |
| 流程进度 | `workflow-progress` | 多阶段提测、发布流程、最终汇总 | 阶段、完成数、失败数、累计与最终结果 |
| 通用业务结果 | `business-result` | 覆盖率、代码交付、巡检或其他业务结果 | 业务自定义指标、范围、证据和结论 |

`rerun` 和 `final-summary` 是填写预设，不是新的 `reportType`：

- `--preset rerun` 继续使用 `test-result`，展示 selected、passed、failed、recovered、persistent。
- `--preset final-summary` 继续使用 `workflow-progress`，区分 cumulative 和 final 结果。
- 业务结果不适合其他四类时使用 `business-result`，不要为了套模板伪造测试数量。

### 测试结果卡片

一个逻辑 pytest Run 只发布一张 `test-result` 卡片。一次执行产生多份 HTML 时，在同一个 External Attempt
上重复 `--artifact` 登记，并把所有 HTML 放入这一张卡片；不要按 mark、HTML、collect-only 或归档检查拆卡。

建议固定使用：

- `reportKey`：`<业务前缀>:<run-key>`。
- 指标：`total`、`passed`、`failed`、`skipped`、`error`、`xfailed`、`duration`。
- 主表：`case`、`outcome`、`detail`。
- 运行中：`status=running`、`artifacts=[]`、`executionEvidence.externalAttemptId=<TRACKING_ID>`。
- 终态：保留同一个 `reportKey` 和 `externalAttemptId`，填写真实退出码、计数和 artifact。

### 部署结果卡片

部署 Skill 使用 `deployment-result`，每个真实部署阶段保留开始和结束事实。目标表至少包含 target、component、version、outcome；
部署到多个主机时仍可在一张卡片中展示一批目标。不要按主机创建多个没有业务意义的卡片，除非它们是独立的真实执行。

部署页面默认登记 `deployment-result`，业务轨迹读取其部署事件。只有明确需要版本清单时才使用配套的 `deployment-version` 卡片；不为填充页面额外创建部署 revision。未知字段省略，真实 `executionEvidence` 和 running/terminal 修订规则保持不变。

### 失败分析卡片

失败分析必须建立在已经完成的测试或业务执行之上。分析卡片的 `executionEvidence` 应指向生成分析文件的实际前台命令：

```json
{
  "executionEvidence": {"commandExecutionId": "execution-that-wrote-analysis"},
  "artifacts": [{
    "key": "full-analysis",
    "kind": "failure-analysis-html",
    "path": "/absolute/run/failure_analysis.html"
  }]
}
```

分析 HTML 用 `failure-analysis-html`，Markdown 用 `failure-analysis-markdown`，不要把分析文件伪装成
`pytest-html`。多个测试 Run 的分析可以关联多个来源，但应绑定实际生成分析文件的那条前台命令。

### 流程进度卡片

`workflow-progress` 用于阶段型流程和最终汇总。阶段卡展示 planned stages、completed、failed 和每阶段详情；
最终汇总使用稳定的 `<operation-id>:summary`，不要再创建第二张 final 卡片。

如果一个阶段包含多个独立 External Attempt：

- 每个真实执行保留自己的子报告、Skill、Step Run、External Attempt 和 artifact。
- 父阶段卡使用 `relatedReportKeys` 关联子报告。
- 父阶段卡保持 `artifacts: []`，不设置 `executionEvidence`，不把某个子执行的 HTML 复制到父卡片。

### 通用业务结果卡片

`business-result` 适用于覆盖率、代码交付、巡检、配置核对和其他没有测试/部署语义的结果。指标和 sections
可以按业务定义，但仍需填写真实 `title`、`summary`、`status` 和执行证据；不要用 `business-result` 隐藏缺少执行证据的问题。

## 标准登记命令

### 1. pytest 先规划业务轮次

在实际业务仓库中收集选集；文件、mark、profile 和实际运行参数应与收集时一致。
业务适配器生成完整的 `round-plan.json`，包含所有执行组、真实 `targetCount`，必要时保留完整 NodeID。
[订单接口轮次示例](examples/task-reporting/test-round.initial.json)展示两个 NodeID 的格式，
不代表它们存在于你的项目，不能拿演示计数替代实际收集。

以下命令都在托管 Task 中执行。先为本轮创建独立输出目录；shared 模式在业务工作目录内，
session-clone 模式在该 Task 的 Session 内。`BUSINESS_SKILL` 必须替换为真实发布者：

```bash
set -euo pipefail
BUSINESS_SKILL=order-api-test
if [ "${CODEX_TASK_WORKSPACE_MODE:-shared}" = session-clone ]; then
  RUN_PARENT="$CODEX_TASK_SESSION_ROOT/task"
else
  RUN_PARENT="$PWD/task"
fi
mkdir -p "$RUN_PARENT"
RUN_DIR="$(mktemp -d "$RUN_PARENT/order-api.XXXXXX")"
RUN_PREFIX="order-api-$(basename "$RUN_DIR")"
```

将本轮真实选集写入 `"$RUN_DIR/round-plan.json"` 后执行：

```bash
codex-skill-use "$BUSINESS_SKILL" -- codex-test-round plan \
  --file "$RUN_DIR/round-plan.json" > "$RUN_DIR/round-registration.json"

ROUND_ID="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["roundId"])' < "$RUN_DIR/round-registration.json")"
STEP_RUN_ID="$(python3 -c 'import json,sys; print(next(g["stepRunId"] for g in json.load(sys.stdin)["groups"] if g["key"] == "api"))' < "$RUN_DIR/round-registration.json")"
```

此处 `api` 对应示例计划里的组名；有多组时分别取对应组的 `stepRunId`，全部复用同一个 `ROUND_ID`。
保存计划和返回文件；继续原 Task 时使用 `codex-test-round list` 恢复身份，同 key、同计划可重放，
同 key 换选集会被拒绝。规划为零且尚无执行证据的组无需启动，不生成占位 HTML，也不计为通过用例。

部署、巡检或前台分析不创建 pytest 轮次，使用后文的非测试登记方式。

### 2. 登记后台测试执行和 artifact

沿用业务的真实启动命令；若使用 `run-in-background`，可以从快照调用其 launcher：

```bash
codex-skill-use "$BUSINESS_SKILL" run-in-background -- bash \
  "$CODEX_TASK_SKILL_SNAPSHOT/run-in-background/scripts/launch_detached_with_log.sh" \
  "$PWD" "$RUN_PREFIX" \
  python3 -m pytest -v \
    tests/test_config.py::test_update_config \
    tests/test_config.py::test_reject_invalid_config \
    --html "$RUN_DIR/result.html" --self-contained-html \
  > "$RUN_DIR/launch.txt"

launch_field() {
  python3 -c 'import sys; values=dict(line.rstrip("\n").split("=",1) for line in sys.stdin if "=" in line); value=values[sys.argv[1]]; assert value; print(value)' \
    "$1" < "$RUN_DIR/launch.txt"
}
PID="$(launch_field PID)"
LOG="$(launch_field LOG)"
DONE="$(launch_field DONE)"
STATE="$(launch_field STATE)"
META="$(launch_field META)"
```

这里的测试路径只是业务接入示意，实际命令必须与本轮已规划的选集一致；`RUN_PREFIX` 每次启动唯一。
launcher 返回真实 `PID/LOG/DONE/CMD/PIDFILE/STATE/META`。保存并解析这些字段，不执行 `source` 或 `eval`。
下面的 `PID/LOG/DONE/STATE/META` 都取自该次启动返回，不能填写模板值：

```bash
codex-skill-use "$BUSINESS_SKILL" -- codex-background-track register \
  --pid "$PID" \
  --log "$LOG" \
  --done "$DONE" \
  --state "$STATE" \
  --meta "$META" \
  --test-round-id "$ROUND_ID" \
  --step-run-id "$STEP_RUN_ID" \
  --artifact "pytest-html:api-initial-html:$RUN_DIR/result.html" \
  --json > "$RUN_DIR/execution-registration.json"

TRACKING_ID="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["externalAttemptId"])' < "$RUN_DIR/execution-registration.json")"
```

同一次执行产生多份 HTML 时重复 `--artifact`，每份使用不同的稳定 key：

```bash
--artifact "pytest-html:api-initial-html:$RUN_DIR/result.html" \
--artifact "pytest-html:api-web-html:$RUN_DIR/web.html"
```

`--json` 返回 `schemaVersion=1, registrationType=external-attempt`，其中包含 `taskId`、`stepRunId`、
`externalAttemptId`、`generation` 和 `artifactCount`。这是登记响应版本，不是报告的 Schema v2。
检查命令成功并校验必需身份与预期附件数，再保存返回值到 Worklog。登记已存在时，先核对原
`STEP_RUN_ID`、`TRACKING_ID` 和 artifact 声明，再复用原登记；不要新建 Task、Run 或 artifact key。

pytest 必须同时传轮次和执行组身份；不能再用 `--step-key/--run-key/--run-kind` 代替，
这些创建参数也不能与 `--step-run-id` 混用。只有无业务结果的启动故障才按技术重试复用两项身份；
已有用例结果的失败部分重跑，需要规划新的业务 rerun。

### 非测试后台命令的登记

部署或巡检的后台执行仍使用业务 Step／Run，不传 `--test-round-id`，也不声明 `pytest-html`：

```bash
codex-skill-use "$BUSINESS_SKILL" -- codex-background-track register \
  --pid "$PID" --log "$LOG" --done "$DONE" --state "$STATE" --meta "$META" \
  --step-key deploy --step-label '订单服务部署' --run-key release-2.3.0 --run-kind initial \
  --json > "$RUN_DIR/execution-registration.json"
```

此例 `BUSINESS_SKILL` 应是实际部署 Skill，而不是测试 Skill。
同步部署命令可以沿用已有前台审计与开始／结束报告，不必为了上报改造成后台命令。

### 3. 发布运行中卡片

运行中的卡片必须使用真实 `TRACKING_ID`，并保持 `artifacts: []`：

```bash
REPORT_KEY=order:initial:api
codex-skill-use "$BUSINESS_SKILL" -- codex-skill-report template \
  --type test-result \
  --report-key "$REPORT_KEY" \
  --status running \
  --external-attempt "$TRACKING_ID" \
  --title '订单接口首轮验证' --summary '测试已启动，等待实际结果。' \
  --output "$RUN_DIR/report.json"

codex-skill-use "$BUSINESS_SKILL" -- codex-skill-report publish \
  --file "$RUN_DIR/report.json" --json > "$RUN_DIR/report-running-registration.json"
```

`template` 只生成 Schema v2 文件，不执行测试、不调用模型、不发布报告。实际业务 Skill 负责把真实状态、命令、计数和详情写入
模板输入文件，再由同一个 Skill 发布。运行中不填未知计数，不能将“已启动”解释成通过。
发布的 `--json` 响应使用 `schemaVersion=1, registrationType=skill-report`，包含真实 `reportId`、
`revision`、`reportKey`、`status`、`idempotent` 和 `artifactCount`。不把“进程退出码为 0”当成文件全部归档成功。

### 4. 发布终态修订

终态复用相同的 `reportKey` 和执行身份：

```bash
codex-skill-use "$BUSINESS_SKILL" -- codex-skill-report template \
  --type test-result \
  --report-key "$REPORT_KEY" \
  --external-attempt "$TRACKING_ID" \
  --data "$RUN_DIR/observed-terminal.json" \
  --output "$RUN_DIR/report-terminal.json"

codex-skill-use "$BUSINESS_SKILL" -- codex-skill-report publish \
  --file "$RUN_DIR/report-terminal.json" --json > "$RUN_DIR/report-terminal-registration.json"
```

终态状态按真实结果填写：`succeeded`、`failed`、`partial`、`cancelled` 或 `blocked`。不要因为平台登记失败就把业务测试结果改成失败；
登记失败单独写入 Worklog 和业务回复。

`observed-terminal.json` 由业务适配器从本轮实际日志、退出码、HTML 和断言结果生成；结构参考
[测试结果输入](../skills/task-reporting/examples/test-result.data.json)。至少填写实际标题、状态、结论，
有统计时再填写 `metrics` 和明细 `rows`，主命令写在 `primaryExecution`。不要原样发布示例中的 200 项统计。
启动时登记的 HTML 由终态报告继承，后生成的分析文件再显式追加。

pytest 有失败用例的退出码不等于发布命令失败；报告应保留真实测试状态。
命令被中止、选集未执行完或结果未收齐时，保留 `cancelled/blocked/partial` 等实际事实。

### 5. 前台分析文件

分析 HTML 由前台命令产生时，先查询当前 Task 的命令审计，选择真正写出该文件的 `commandExecutionId`：

```bash
codex-skill-use codex-task-platform-api -- node \
  "$CODEX_TASK_SKILL_SNAPSHOT/codex-task-platform-api/scripts/codex_task_api.js" \
  task executions "$CODEX_TASK_ID" --limit 100
```

然后通过分析 Skill 发布 `failure-analysis`，把该 ID 放进 `executionEvidence.commandExecutionId`，并把实际绝对路径放进
`failure-analysis-html` 或 `failure-analysis-markdown` artifact。只把文件路径写进普通 section 不会产生托管附件。

输入格式见[分析示例](../skills/task-reporting/examples/failure-analysis.data.json)。将其中的命令 ID、路径、
问题分类、预期与实际替换为本 Task 的真实记录后，使用实际分析 Skill：

```bash
codex-skill-use "$BUSINESS_SKILL" -- codex-skill-report template \
  --type failure-analysis --report-key order:analysis \
  --data "$RUN_DIR/analysis.data.json" --output "$RUN_DIR/analysis.report.json"
codex-skill-use "$BUSINESS_SKILL" -- codex-skill-report publish \
  --file "$RUN_DIR/analysis.report.json" --json
```

这里的 `BUSINESS_SKILL` 是实际完成分析的 Skill，既可为领域分析 Skill，也可为实际使用的 `analyze-failures`。
产出命令必须先结束，再在后续命令中查询该审计 ID；发布命令自身的 ID 不是文件产出证据。
文件必须在该命令允许的工作目录内，session-clone 可使用本 Task 的 Session 目录。

## 其他业务的常用接法

### 失败重跑与技术重试

真实业务重跑先收集失败选集，规划新的轮次。下面只说明结构；`sourceRoundId` 和 `sourceRunId`
分别填写实际首轮及来源执行组的返回 ID，`targetCount` 与 `nodeids` 来自真实失败选集：

```json
{
  "key": "rerun-1",
  "kind": "rerun",
  "sourceRoundId": "test-round-实际来源轮次ID",
  "groups": [
    {
      "key": "api-failed",
      "label": "订单接口失败部分重跑",
      "sourceRunId": "step-run-实际来源执行组ID",
      "targetCount": 1,
      "nodeids": ["tests/test_config.py::test_reject_invalid_config"]
    }
  ]
}
```

仍用 `codex-test-round plan --file` 规划，取新轮次和新执行组身份，再按前述启动／登记／发布流程执行。
`test-result` 模板增加 `--preset rerun`，填写实际 `selected/passed/failed/recovered/persistent`，
不是把首轮和重跑相加。不同主机、mark 或 profile 在同一重跑波次内拆组，不增加业务重跑编号。
没有失败选集时不创建空 rerun。详细语义见[测试轮次设计](TEST_ROUNDS_DESIGN.md)。

参数解析失败、依赖启动失败等尚未产生业务用例结果的技术故障，先核对原执行已终态，再复用原
`ROUND_ID` 和 `STEP_RUN_ID` 登记下一次真实启动；平台增加 generation，原日志和失败事实保留。
已有用例失败不能通过改名为“技术重试”绕开 rerun 记录。

### 部署、巡检与通用结果

| 场景 | 模板与输入 | 接入时保留的事实 |
| --- | --- | --- |
| 服务部署 | `deployment-result`；[部署输入](../skills/task-reporting/examples/deployment-result.data.json) | 目标、组件、指定与实际版本、开始／结束时间、实际结果 |
| 可选版本清单 | `deployment-version`；[版本输入](../skills/task-reporting/examples/deployment-version.data.json) | 完整 Commit、镜像、AppVersion／Release、核验来源与状态 |
| 环境巡检或配置检查 | `business-result`；[通用输入](../skills/task-reporting/examples/business-result.data.json) | 检查范围、发现、实际指标、未完成项及执行证据 |
| 多阶段进度 | `workflow-progress`；[流程输入](../skills/task-reporting/examples/workflow-progress.data.json) | 业务定义的阶段、真实状态和结论；不套用 pytest 计数 |

例如一个部署 Skill 的结果适配器生成了真实 `deploy.data.json` 后：

```bash
codex-skill-use "$BUSINESS_SKILL" -- codex-skill-report template \
  --type deployment-result --report-key order:deploy:2.3.0 \
  --data "$RUN_DIR/deploy.data.json" --output "$RUN_DIR/deploy.report.json"
codex-skill-use "$BUSINESS_SKILL" -- codex-skill-report publish \
  --file "$RUN_DIR/deploy.report.json" --json
```

后台部署在输入中关联实际 `externalAttemptId`，或用 `--external-attempt` 传入；前台部署关联自己的真实
`commandExecutionId`。开始和结束沿用同一个部署 `reportKey`，不为每次探测新增卡片。
需要独立版本清单时才增加 `deployment-version`；它不是部署的必选第二张卡，也不代替部署结果。

### 多执行阶段与最终汇总

同一阶段有多个独立执行时，父卡片只关联各子报告的真实 key：

```bash
codex-skill-use "$BUSINESS_SKILL" -- codex-skill-report template \
  --type workflow-progress --report-key order:stage:initial \
  --related-reports order:initial:api,order:initial:profile-b \
  --data "$RUN_DIR/stage.data.json" --output "$RUN_DIR/stage.report.json"
```

`stage.data.json` 填写真实阶段结论与统计，保持 `artifacts: []`，不设置虚构执行身份。
子报告继续保留各自的执行、Skill 和文件归属。父卡生成后仍需由实际工作流 Skill 发布。

测试最终计数直接读取平台的 typed CLI：

```bash
PLATFORM_API_CLI="$CODEX_TASK_SKILL_SNAPSHOT/codex-task-platform-api/scripts/codex_task_api.js"
codex-skill-use codex-task-platform-api -- node "$PLATFORM_API_CLI" \
  task pytest-summary "$CODEX_TASK_ID" > "$RUN_DIR/pytest-summary.json"

codex-skill-use "$BUSINESS_SKILL" -- codex-skill-report template \
  --preset final-summary --report-key order:summary \
  --data "$RUN_DIR/pytest-summary.json" \
  --status "$WORKFLOW_STATUS" --title '订单服务本轮最终汇总' --summary "$WORKFLOW_SUMMARY" \
  --output "$RUN_DIR/final.report.json"
codex-skill-use "$BUSINESS_SKILL" -- codex-skill-report publish \
  --file "$RUN_DIR/final.report.json" --json
```

`WORKFLOW_STATUS` 和 `WORKFLOW_SUMMARY` 由真实业务结果确定。`available=false` 不补零，
`complete=false` 不声称统计完整；`cumulative` 含重跑执行，`final` 用重跑覆盖对应旧结果。
不要再手工汇总失败子集或另发 `final-evidence`。先前阶段卡的引用放在业务详情中，
不把所有阶段卡都放进最终卡的 `relatedReportKeys`，以免阶段展示一起折叠掉。

## 其他业务 Feature 接入

Feature 使用通用 Skill Report 保存文件，但步骤和交付身份由 `codex-feature-workflow` 专门登记。
设置 Task `testType=feature`，代码交付工作流使用 `workspaceMode=session-clone`，
然后按[Feature 分步流程](FEATURE_TASK_WORKFLOW.md)处理：

```text
analysis → case-design → test-plan → cases → review → validation → delivery
```

[订单服务完整设计示例](examples/task-reporting/feature-plan.v2.json)包含原文、测试点、中文 Case 名称、
目标文件／函数、步骤、断言、清理和手工缺口。按真实需求替换；不得把手工设计数算作执行 Pass。

1. 读取真实提测文档，登记版本、业务名与文档修订／摘要，完成需求分析。
2. 在用户指定基线创建独立源码，登记原始 `sourceCommit` 和 manifest 摘要；此时只读现有覆盖。
3. 设计并登记完整 Case 名单，再用真实前台命令生成规范 JSON，完成 `case-design`。
4. 以实际产出命令的 `commandExecutionId` 发布终态 `business-result` 或 `workflow-progress`，
   附件 kind 使用 `feature-test-plan`、文件使用 `.json`。确认归档后用返回的 `reportId/artifactKey` 完成 `test-plan`。
5. 文件登记后才能准备交付分支、编写 Case。实际收集的 NodeID 必须匹配计划目标；手工／阻断项保留原因。
6. 顺序完成需求 Review、断言与清理 Review，再登记真实验证结果与报告键。
7. 提交本任务拥有的代码和设计／映射文档，用 `deliver` 普通 push 并核对远端完整 Commit。

分支统一为 `temp/版本号-业务名`，例如 `temp/2.3.0-order-service`，不带括号、不追加 Task ID。
摘要中的分支、Commit 和导图均读取上述登记数据；不能靠普通报告中的字符串生成交付状态。
业务轨迹保留事件时间线，Feature 卡片仅在任务摘要。

## 可写入业务 Skill 的接入约定

维护自己的 `SKILL.md` 时可复用以下约定，再填写本业务的命令、结果解析器与身份 key：

> 在托管 Task 中，实际业务命令和发布命令均使用本 Skill 的 `codex-skill-use` 包装。
> pytest 启动前收集并规划完整 Test Round，启动后立即登记真实执行与全部已知 HTML。
> 结果适配器从真实输出生成模板输入，同一逻辑报告的 running／terminal 使用相同 `reportKey`。
> 前台文件绑定实际产出命令；后台文件绑定实际 External Attempt；不复制其他 Task 的身份或文件。
> 多组结果保留子执行归属，最终计数使用平台 pytest-summary；业务失败与登记失败分别回报。
> Feature 先登记具名 Case 设计和归档文件，再编写、Review、验证并交付。

无平台上下文时仍可完成已授权的业务工作，但不伪造平台身份；先提供可读结果，再说明未登记项。
模板字段参考由 [task-reporting](../skills/task-reporting/SKILL.md) 提供，实际业务 Skill 始终是发布者。

## 通用接入示例

下面的阶段划分适用于测试、部署、分析和覆盖率等不同类型的业务流程：

| 阶段 | 平台卡片 | 登记方式 |
| --- | --- | --- |
| 单个逻辑测试 Run | `test-result` | 一个 External Attempt；所有本轮 HTML 用多个 artifact 登记到同一张卡 |
| 多分组初始阶段 | 每个真实阶段一张 `test-result` | 子执行保留真实 Skill、Step Run、External Attempt |
| 失败重跑阶段 | `test-result` + `rerun` | `selected/passed/failed/recovered/persistent`，不把首轮和重跑简单相加 |
| 多阶段流程最终汇总 | `workflow-progress` + `final-summary` | `<operation-id>:summary` 贯穿整个流程 |
| 服务或组件部署 | `deployment-result`，按需补 `deployment-version` | 目标、组件、版本、结果、版本身份和开始/结束时间 |
| 失败分析阶段 | `failure-analysis` | 使用生成分析文件的 `commandExecutionId` |
| 覆盖率或代码交付 | `business-result` | 记录分支、基线、验证范围和交付证据 |

一个全量 runner 即使产生多份 HTML，也只发布一张逻辑 `test-result` 卡片。多个独立 rerun 组由父流程用
`relatedReportKeys` 聚合；父卡片不接管子执行的 artifact。准备源码、collect-only、失败清单提取、轮询、归档核验和最终证据写入
阶段详情或 Worklog，不单独创建卡片。

## 报告字段最小要求

每张可见卡片至少应满足：

| 字段 | 要求 |
| --- | --- |
| `schemaVersion` | 固定为 `2` |
| `reportKey` | 同一逻辑报告的 running/terminal revision 保持不变 |
| `skillId` | 实际执行该业务的 Skill，不要写成 `task-reporting` |
| `reportType` | 优先使用六种标准类型；历史自定义值继续兼容，并非发布白名单 |
| `title` / `summary` | 写当前业务事实，不使用模板占位文本 |
| `status` | 写真实观测状态，不用平台 Task 状态代替业务结果 |
| `primaryExecution` | 实际命令、工作目录、开始/结束时间、退出码 |
| `executionEvidence` | 后台用 `externalAttemptId`，前台用 `commandExecutionId`；聚合父卡可为空 |
| `artifacts` | 运行中为 `[]`；终态只放已知且实际存在的文件 |
| `sections` | 业务事实、结果表、证据和下一步 |

未知数字省略，真实的零保留。首轮和重跑分别保留自己的结果范围；最终汇总使用 verified ledger 或
`GET /api/sessions/:id/pytest-summary` 的实际结果，不从失败子集推断全量结果。

<a id="integration-acceptance"></a>

## 接入验收与排障

### 接入检查

在业务 Skill 中新增平台登记时，逐项确认：

1. pytest 明确完整轮次、执行组、选集和 `reportKey`；非测试命令再使用独立的业务 Step／Run。
2. 为每个后台执行生成唯一 LOG/DONE/STATE/META/HTML 路径。
3. pytest 先规划完整 Test Round，再用返回身份登记真实 PID 和所有已知 HTML。
4. 保存原始计划、`roundId`、`stepRunId`、`externalAttemptId`、artifact key 和登记响应到 Worklog。
5. 先发布 `status=running` 卡片，再在终态发布同一 `reportKey` 的修订。
6. 让 `executionEvidence` 与真实 External Attempt 或命令审计 ID 一致。
7. 多份 HTML 放在同一逻辑报告；多个独立执行使用子报告和 `relatedReportKeys`。
8. 分析文件使用实际生产该文件的 `commandExecutionId`。
9. 不创建预检、轮询、归档核验、最终证据等重复卡片。
10. 验证平台页面能看到 running、terminal、artifact URL、原始日志和 Worklog 之间的关联。

至少用一个真实的最小业务任务验证：摘要和 HTML 统计一致，完整命令可追溯，
终态复用原卡片并增加 revision，刷新后文件仍可打开。验证范围在已有授权内选择，不为接入演练擅自部署生产环境。
Feature 还应检查导图放大、Case 名称清单、完整分支／Commit 复制，以及业务轨迹只有事件时间线。

已完成登记可以用 Task 自带的 API Skill 查询，结果中的身份必须与本轮保存的一致：

```bash
PLATFORM_API_CLI="$CODEX_TASK_SKILL_SNAPSHOT/codex-task-platform-api/scripts/codex_task_api.js"
codex-skill-use codex-task-platform-api -- node "$PLATFORM_API_CLI" task background "$CODEX_TASK_ID" --limit 100
codex-skill-use codex-task-platform-api -- node "$PLATFORM_API_CLI" task skill-reports "$CODEX_TASK_ID" --limit 100
codex-skill-use codex-task-platform-api -- node "$PLATFORM_API_CLI" task pytest-summary "$CODEX_TASK_ID"
```

需要旧修订时，报告查询增加 `--history true`；超过一页时按 `--offset` 继续读取。
查询得到报告不等于所有附件都已归档，应核对归档状态、实际 artifact URL 和页面打开结果。

### 常见错误

| 错误 | 正确处理 |
| --- | --- |
| Skill 不在当前快照 | 核对实际 Skill ID；新增或修改 Skill 后创建后续 Task，不改既有冻结快照 |
| 提示测试需要 planned round／Step Run | 先登记真实选集，再传返回的 `--test-round-id` 和 `--step-run-id`；不混用旧创建参数 |
| 解析登记结果时找不到 ID | `--json` 的字段为 `roundId/stepRunId/externalAttemptId/reportId`；不是旧行格式的变量名 |
| 终态重新生成一个 `reportKey` | 复用 running 的 `reportKey`，发布下一 revision |
| 运行中报告直接填写 HTML artifact | 运行中保持 `artifacts: []`，HTML 在启动登记时声明 |
| 一个 HTML 建一张卡 | 同一执行的多个 HTML 放入一张卡，使用不同 artifact key |
| 父阶段复制子执行的 HTML | 父卡保持 `artifacts: []`，用 `relatedReportKeys` 关联子卡 |
| 用 `.cmd`、日志或目录扫描补登记 | 在启动命令中显式重复 `--artifact`，平台不替你猜测文件 |
| 用 `pytest-html` 标记分析 HTML | 使用 `failure-analysis-html` 或 `failure-analysis-markdown` |
| 把平台登记失败改写成业务失败 | 分开记录平台登记错误和业务执行结果 |
| 把首轮和重跑数量相加 | 使用 rerun/final-summary 语义，按目标的最终结果计算 |
| 附件声明缺执行证据 | 查询并绑定实际后台执行或前台产出命令，保留文件声明后重试相同逻辑报告 |
| 报告可见但没有文件入口 | 核对声明 key/kind/path、所属 Task 和归档状态；聊天路径或 section 文本不算附件 |
| 运行中 HTML 返回 404／409 | 确认文件已生成且有文档结构；运行中保持实时快照，终态归档需文件完整 |
| 发布超时或返回归档错误 | 先按原 `reportKey` 查询已持久化报告／作业，保留原输入核对重试，不新建 Task 或伪造第二次执行 |
| 只发布 workflow-progress，摘要没有 Feature 导图 | 完成专用 Feature 设计、`feature-test-plan` 附件归档和 `test-plan` 阶段绑定 |

## 进一步阅读

- [固定上报卡片规范](REPORT_CARD_TEMPLATES.md)：卡片模板、指标和演示数据。
- [Skill 结构化报告](SKILL_REPORTS.md)：Schema、artifact 生命周期和归档边界。
- [task-reporting 字段参考](../skills/task-reporting/references/cards.md)：完整字段和前台分析 HTML 示例。
- 业务 Skill 的平台报告参考章节：应包含本 Skill 使用的卡片类型、阶段 key、External Attempt、artifact 和终态修订规则。
