# 跨业务登记示例

这些文件只演示输入格式，不是业务执行结果，不得原样发布到真实 Task。

| 示例 | 用途 | 实际接入前需要替换 |
| --- | --- | --- |
| [test-round.initial.json](test-round.initial.json) | 一个业务初跑轮次、一个 API 执行组 | 实际收集的完整 NodeID、环境范围和数量 |
| [feature-plan.v2.json](feature-plan.v2.json) | 非云录制业务的需求 → 测试点 → 具名 Case 导图 | 真实提测文档、版本、已有覆盖、Case 设计和环境缺口 |
| [六类卡片及两个预设的数据文件](../../../skills/task-reporting/examples/) | 首轮、重跑、部署、部署版本、分析、流程、最终汇总和通用结果 | 真实状态、统计、执行身份、文件路径和结论 |

Feature 示例有 1 条需求、2 个测试点和 2 项 Case 设计，其中 1 项自动化、1 项手工；它不代表执行了 2 条测试。
测试轮次示例是独立的初跑选集示例，不是该 Feature 设计文件的执行记录。

从项目根目录生成全部卡片、校验 Feature 文件的本地演练，见
[固定模板的本地演练](../../REPORT_CARD_TEMPLATES.md#local-template-demo)。
真正登记到平台时，从[跨业务接入步骤](../../TASK_PLATFORM_REPORTING.md#business-integration)开始，
使用平台分配的真实执行 ID，保持报告与文件的 Task 归属。
