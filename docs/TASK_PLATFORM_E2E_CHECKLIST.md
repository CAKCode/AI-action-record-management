# Task 平台逐项检查与 E2E 清单

目标：以当前代码为准检查前端、后端和产品操作链路。先列清单，再逐项检查、补充用例并记录执行证据。现有浏览器测试多数拦截了 API，只能证明页面交互，不能代替浏览器到真实 HTTP、SQLite、文件系统的端到端验证。

## 执行约定

- 每项都检查正常流程、适用的失败/重试/并发边界，以及刷新后的持久状态；没有页面入口的能力通过真实 HTTP 验证。
- 真实 E2E 使用临时数据库、独立端口和临时工作目录；命令执行器使用可控本地夹具，业务云服务与生产 Task 不参与。
- 发现缺陷先保留失败复现，再修复并回归。已有前端模拟测试和后端集成测试继续保留，避免以增加数量代替检查。
- “待检查”不能作为通过；完成时填写测试文件/用例、结果和发现。失败、跳过、依赖外部系统的验证分别记录。

## 检查清单

| 编号 | 范围与检查点 | 核对证据与结果 | 状态 |
| --- | --- | --- | --- |
| 01 | 测试隔离：数据库、Runtime、Skill、端口、浏览器资源；异常退出清理 | `real/fixtures.ts` 每例校验私有根目录；独立服务构建/端口；`platform-e2e-isolation.test.js` 验证只读目录和外部符号链接清理边界 | 通过 |
| 02 | 登录、错误密码、Unicode 凭据、Cookie、刷新与退出、API/静态资源鉴权 | `real/auth-task.spec.ts` 的 02：真实 Unicode 登录、错误密码 401、HttpOnly Cookie、清除 sessionStorage 后刷新、退出后 API 401、构建资源鉴权 | 通过 |
| 03 | 总览、执行器故障提示、Dashboard 超时与恢复；其他页面可继续使用 | `real/availability.spec.ts` 的 03：观察慢盘和慢 SQLite 开始后，并发读取仍在 1.5 秒内返回；维护提示、读可用/写 503、解除后恢复 | 通过 |
| 04 | 新建 Task、禁用后保存、编辑完整字段、必填校验、刷新持久化 | `real/auth-task.spec.ts` 的 04：必填校验、禁用保存不启动、编辑和刷新回读；`real/source-viewers.spec.ts` 验证独立源码；完整 payload 由 `workbench.spec.ts` 补充 | 通过 |
| 05 | Task 启动、重复提交、响应丢失后同键重放、任务创建代际 | `real/recovery-terminal.spec.ts` 的 05：真实提交后丢响应，刷新重放同键只有一轮 Turn；`real/auth-task.spec.ts` 验证启动；`review-fixes.test.js` 验证过期代际 | 通过 |
| 06 | 停止、重置、完成归档、恢复；不允许的状态转换 | `real/auth-task.spec.ts` 的 05-06、05-07 完整操作链；`real/source-viewers.spec.ts` 验证归档源码在新 Run 才恢复写入；回收 Runtime 后恢复返回 409 | 通过 |
| 07 | Task 删除：异步接受、完成轮询、刷新、重试、同名重建和关联文件 | `real/auth-task.spec.ts` 的 07 验证旧确认不能删除同名新代际、运行中删除 409、取消保留、确认后文件移除；异步轮询由 `workbench.spec.ts`，崩溃恢复/跨批引用由 `task-deletion-responsiveness.test.js` 补充 | 通过 |
| 08 | 媒体清理：按 Task 一次确认、保留日志/HTML、过期预览、共享引用、活动任务限制 | `real/media-runtime.spec.ts`、`real/boundaries-background.spec.ts` 的 08：无需逐个选择，报告/日志保留，共享媒体保护，旧预览 409 后重新确认成功；批处理互斥由 `task-platform-fixes.test.js` 补充 | 通过 |
| 09 | 列表、搜索、历史、业务入口、排序、分页/游标、深链接 | `real/navigation.spec.ts` 的 09：501 条真实数据、旧业务不被 Dashboard 窗口丢弃、100→200 分页无重复、筛选与历史深链接刷新；排序先创建时间，同时间按版本 | 通过 |
| 10 | 版本周期创建、模板、Cron/时区、列表和持久化 | `real/cycles-skills.spec.ts` 的 10-11：页面创建模板和 UTC Cron，刷新回读；`release-cycle-create.test.js` 验证无效 Cron/时区整体回滚和幂等 | 通过 |
| 11 | 周期暂停/恢复、立即执行、当天定时去重、关闭/重开 | `real/cycles-skills.spec.ts` 的 10-11：暂停刷新持久、暂停执行 409、恢复立即执行仅一 Task 且推进当日计划、关闭后重开；`review-fixes.test.js` 补充漏触发和计划启停 | 通过 |
| 12 | 周期删除：二次确认、异步作业、进行中阻止重复、关联 Task 和历史 | `real/cycles-skills.spec.ts` 的 12 删除真实周期、关联 Task 和文件；`management.spec.ts` 验证异步页面；`release-cycle-delete.test.js` 验证重试、替代代际、Cron 竞态和租约恢复 | 通过 |
| 13 | 周期图表：冷读取、不完整结果纳入、每 Task 折点、Feature 分离、轮询 | `real/reports.spec.ts` 的 13 从实际归档 HTML 生成图表，未收齐数据保留计划总数且入图、Feature 独立；`chart-components.spec.ts` 验证六 Task 六折点与图例轮询；`release-cycle-analysis-live.test.js` 验证冷读合并和文件更新 | 通过 |
| 14 | 测试进度与轮次：采集总数、并行分组、零用例、重跑、最终汇总 | `real/reports.spec.ts` 的 14-15 登记首轮、重跑和零用例组，最终结果 2/2/0；每轮一张卡，空组显示无需执行；`progress-outcomes.spec.ts`、`test-rounds.spec.ts` 补充渐进和并行未齐 | 通过 |
| 15 | 业务轨迹：按轮次聚合、不重复 HTML、转义与报告链接 | `real/reports.spec.ts` 的 14-15：真实报告到轨迹，去重复 HTML、恶意任务名保持文本、刷新不丢轨迹；`reports-display.spec.ts` 补充报告展示边界 | 通过 |
| 16 | Agent 记录、命令输出、Skill 归属修正和冻结快照 | `real/reports.spec.ts` 的 16：真实执行产生命令，在页面修正归属并刷新，源 Skill 更新和同步后冻结 contentHash 保持不变 | 通过 |
| 17 | 后台执行与检查计划：活动项置顶、分页、完成刷新、日志和产物 | `real/boundaries-background.spec.ts` 的 17：52 条历史加一个真实后台进程，翻页仍见活动项、停止后结束；`workbench.spec.ts` 验证终态刷新；`reliability-regression.test.js` 验证检查计划/租约恢复及最终日志归档 | 通过 |
| 18 | 终端：真实 WebSocket、只读输出、偏移重连、代际边界、完成后回放 | `real/recovery-terminal.spec.ts` 的 18：真实 WebSocket/PTY、输入回显、Ctrl+C、归档回放不新起进程、连接携带创建代际；`terminal.spec.ts` 和 `codex-terminal.test.js` 补充偏移、重连及过期事件 | 通过 |
| 19 | 运行库存：占用统计、冷扫描、并发响应、状态新鲜度、手工回收边界 | `real/availability.spec.ts` 的 03-19-21、`real/media-runtime.spec.ts` 的 19-21：冷扫描并发可用、完整 Session ID 确认才回收、Task 历史保留；`runtime-inventory-responsiveness.test.js` 验证并发共用扫描 | 通过 |
| 20 | 文件清理暂停/恢复、页面刷新、后台持续执行、暂停后停止扫描 | `real/availability.spec.ts` 的 20：700 文件真实作业，暂停跨刷新保留，恢复后完成；`workbench.spec.ts` 验证暂停停止轮询；`task-deletion-responsiveness.test.js` 验证自动保留清理不越过暂停 | 通过 |
| 21 | 健康/就绪：完整性、缓存、降级、冷检查期间接口可用 | `real/availability.spec.ts` 验证冷 SQLite 时其他请求可用和维护后 ready 恢复；`health-responsiveness.test.js` 验证只读检查、并发合并、缓存、写入可用；历史归档缺失仍应报告降级 | 通过 |
| 22 | Skill 新建/编辑/启停/删除、ZIP 导入冲突和覆盖、快照 | `real/cycles-skills.spec.ts` 的两项 22：真实文件 CRUD、启停刷新、真实 ZIP 冲突确认后才覆盖；`real/reports.spec.ts` 验证快照；`skill-archive.test.js` 补充 ZIP 越界/链接限制 | 通过 |
| 23 | 配置导出/导入、非法包、合并/替换、运行占用互斥 | `real/config-audit-backup.spec.ts` 的两项 23：真实下载、包内不含口令、页面导入新增 Task、非法格式 400；活动执行时 replace 409 且数据保留 | 通过 |
| 24 | 审计：操作后记录、Task/类型筛选、分页、敏感信息边界 | `real/config-audit-backup.spec.ts` 的 24：真实用户操作生成 actor/requestId、连续类型筛选、53 条分页；`storage-audit.test.js`、`utils.test.js` 补充持久重放与敏感错误消息脱敏 | 通过 |
| 25 | 数据备份/检查点：创建、验证、损坏检测、维护互斥与恢复证据 | `real/config-audit-backup.spec.ts` 的 25：实际 HTTP 创建并验证，损坏备份副本可检出；归档忙时先 409、空闲后创建检查点；`database-backup.test.js`、`recovery-checkpoint.test.js` 补充并发/故障/重启证据；产品入口为 API | 通过 |
| 26 | 平台 Skill/全局 MCP 解耦：错误配置不阻止平台基础读写，运行错误归属清晰 | `real/boundaries-background.spec.ts` 的 26：私有源配置原样保留、同步/总览/新建可用，执行夹具返回 MCP 错误只标记对应 Task；`task-session-history.test.js` 补充全局登录更新；未连接外部 MCP | 通过 |
| 27 | 产物访问：HTML/日志下载、媒体 Range、路径越界与跨 Task 隔离 | `real/boundaries-background.spec.ts` 的 27：206/HEAD/416、跨 Task 404、越界拒绝、未认证 401、观看状态持久化；`real/source-viewers.spec.ts` 验证源码/报告 iframe，媒体删除后 HTML 和完整日志仍可读 | 通过 |
| 28 | 全局交互：语言/字号持久化、窄屏、隐藏页轮询、离页取消、失效路由 | `real/navigation.spec.ts` 的 28：English/大字号刷新保留、390px 不横向溢出、失效路由回总览；`workbench.spec.ts`、`terminal.spec.ts` 补充隐藏页停止轮询、离页过期响应和终端重接 | 通过 |

以上 `real/` 文件均位于 `frontend/e2e/real/`；其余 `.spec.ts` 位于 `frontend/e2e/`，后端 `.test.js` 位于 `test/`。每项同时列明真实 E2E 与分层边界测试，避免把局部模拟测试描述为整条真实执行链路。

## 执行记录

清单建立时：保留当前工作树已有修改；尚未对以上项目声明检查完成。逐项结果在实施后补入本节。

已新增 `frontend/e2e/real/` 真实服务套件及独立配置。执行 `npm run web:e2e:real` 会校验应用和新增用例的 TypeScript，构建临时前端，启动 `127.0.0.1:18184` 的真实服务，并使用独立 SQLite、Runtime、Skill 和工作目录。`PLATFORM_E2E_BACKEND_NODE` 可指定与根目录原生依赖匹配的 Node；当前为系统 Node 20，前端构建继续使用仓库管理的 Node。原有模拟浏览器套件仍执行 `npm run web:e2e`，两套配置互不包含对方的用例。

新增用例通过真实 HTTP、Cookie、SQLite、文件归档和 WebSocket 验证行为；仅替换外部 Codex/云业务执行边界，使用本地 Python 执行夹具和真实 PTY 内的可控 CLI。断网只在“响应丢失”用例中注入，服务端仍实际提交操作。慢盘/慢 SQLite 在测试专用 preload 的文件系统和 SQLite 边界注入，必须观察到扫描开始后才测量并发响应。

第一轮完整执行为 33 项：30 通过，3 项需要补充分阶段断言。核对代码和实际响应后确认：恢复检查点必须等待日志归档；共享媒体必须遵循 `task/<run>/videos` 目录契约并显示“被其他任务引用，将保留”；恢复归档只恢复会话，提交新的 Run 才开放源码写入。保留了这些业务约束并补齐测试。第二轮发现报告夹具直接归档与真实 Worker 抢占作业，已按正式租约协议指定同一归档 owner；三个报告用例随后全部通过。最终完整复验 33 项全部通过（2.6 分钟）。

本轮已复现并修复按钮的可访问名称问题：Ant Design 退出动画中的隐藏加载图标仍携带 `aria-label=loading`，导致审计筛选和媒体失败后重试的按钮名称变成 `loading + 按钮文字`。统一采用 `aria-hidden` 的装饰加载图形，审计筛选额外提供稳定名称与忙状态；真实 E2E 保留连续筛选和媒体 409 后重试断言。


## 最终验证（2026-12-01）

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 真实服务 E2E | `npm run web:e2e:real` | 33/33 通过，包含应用与新增用例的 TypeScript 校验 |
| 原有模拟浏览器交互 | `npm run web:e2e` | 61/61 通过 |
| 前端单元测试 | `npm run web:test` | 13 个文件，110/110 通过 |
| 后端单元/集成测试 | `npm test` | 913 项，912 通过、0 失败、1 原有可选原生 Codex 契约跳过 |
| JavaScript 语法 | `npm run check` | 通过 |
| 前端构建与发布 | `npm run web:build` | 通过，原子切换构建 manifest，保留旧标签页所需的资源 |
| 差异格式 | `git diff --check` | 通过 |

真实 E2E 结束后：18184 端口已关闭，`/tmp/codex-platform-e2e-*` 目录为零，没有遗留 E2E server/runner/CLI 进程。清理只处理本次隔离目录，不接触线上 Task 或全局 Codex 配置。CI 已添加独立 `platform-e2e` job；本地解析和命令检查通过，远端 CI 尚未执行。

测试边界：真实浏览器连接真实平台服务、SQLite、归档文件和 PTY；Codex 模型、外部 MCP 与云业务使用本地夹具，不声称验证这些外部服务。本次检查也不修改此前线上发现的 9 条历史归档缺失记录，完整性探针应继续如实暴露该问题。

前端修复已发布，并使用线上真实浏览器再次核验：总览和审计页可打开，筛选按钮名称稳定；构建 manifest、当前入口脚本和认证探针均为 200，入口脚本包含本次加载图标修复。线上健康接口仍为 503：308 条外部日志记录中 299 条已归档、9 条历史记录验证失败，当前待归档/归档中/验证中均为 0。该历史数据缺失与页面可访问性分别记录，不将隔离 E2E 全绿描述为线上所有历史数据已恢复。
