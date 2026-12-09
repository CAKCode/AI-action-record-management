# Task 运行时解耦复查（2026-12-09）

复查基线为 `942655b`，覆盖平台自有 Session 准备、Bridge/API 边界、冻结 Skill、包同步，以及托管与交互续跑的生命周期。发现问题先添加失败用例，再修改实现；验证使用隔离目录、合成认证和 Codex 可执行文件替身，不调用线上业务部署或测试。

## 发现与修复

| 问题 | 影响及修复 | 复现与覆盖 |
| --- | --- | --- |
| P1：非 root 续跑不能清理只读 Skill | 实际快照目录为 `0500`、文件为 `0400/0500`，复制后直接 `rmtree` 导致 `Permission denied: run.sh`。通过目录描述符清理平台自身副本，只调整副本权限，不跟随链接、不修改原快照。 | `task-session-runtime.test.js`：用普通服务账户连续准备两次真实权限的快照，验证原快照权限保持不变。 |
| P1：复制 Skill 失败破坏旧挂载 | 原实现先清空旧目录，随后复制失败，导致旧 Skill 消失。现在先完整复制到暂存目录，成功后切换，异常时保留原挂载及 Session 记录；下次准备恢复中断状态并清理自己的暂存目录。 | 以非 root 读取不可读资产复现旧 `SKILL.md` 丢失；断言修复后旧挂载完整、无部分新文件，并能在修复输入后继续同一 Session；补齐中断、只读暂存和外部/悬空链接保护。 |
| P2：交互式续跑遗漏挂载恢复 | 管理执行的挂载切换被中断后，直接打开 CLI 没有恢复 `.skills-previous`，导致 Skill 缺失。交互入口现在先恢复缺失挂载，保留已发布的新挂载，并拒绝链接形式的恢复路径。Web 请求不做递归清理。 | `task-session-history.test.js`：修复前读取挂载报 `ENOENT`；修复后恢复成功、thread 不变、新挂载不回滚、外部链接不被访问。 |
| P2：新 Session 包仍引用全局目录 | Python 首次复制保留包内的绝对链接，可能继续访问全局安装；其启动路径也绕过既有包复制校验。现在通过平台自己的 `prepare-codex-package.js` 复用 `syncSessionDaemonPackage`，统一版本、链接及暂存发布规则。 | 普通服务账户运行真实 HTTP API / Worker / PTY；验证内部绝对链接改为 Session 内相对链接，包外链接在任务 CLI Turn 启动前被拒绝，外部文件保持不变。 |
| P2：校验与复制之间的版本竞争 | 全局 `current` 在 CLI 校验期间切换，原实现可能把另一版本复制进 Session。暂存包现在必须与本次校验版本一致，检查在替换原包之前进行。 | `codex-session-package-sync.test.js`：在版本查询返回时切换全局发布指针，修复前未拒绝；修复后明确报错并保留原版本。 |

## 能力保留与验证边界

- Bridge 继续只通过 Task 平台 API 操作，不提供 Python 模块、工作区或命令生成函数。启动代码仅使用平台发布目录。
- 非 root API 集成覆盖创建、启动、同 Session 续跑、Complete、Restore、Reset 后创建新 Session，以及 Bridge 源码异常和删除。平台 runner、工作区准备、真实 PTY、SQLite 与审计路径均使用真实实现，仅替换 Codex 可执行文件。
- 原 Session ID、thread、CWD、Codex Home、工作区修改、保留的 rollout、MCP 配置及认证刷新保持兼容。
- 原有后端和浏览器回归继续检查停止、重试、删除、归档、报告、Feature 流程、终端重连及归档回放、备份恢复和认证边界。
- Native Codex 观察钩子的既有跳过项不视为已验证。上述替身集成不代表真实模型或云录制业务用例已运行通过。

## 最终验证

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 后端全量 | `node --require ./test/fixtures/isolated-platform-env.cjs --test --test-concurrency=4 test/*.test.js` | 1074 通过、1 项既有跳过，0 失败、0 取消 |
| 应用源文件语法 | `npm run check` | 119 个文件通过 |
| 前端单元测试 | `npm run web:test` | 118 通过 |
| 真实浏览器回归 | `npm run web:e2e:real` | 34 通过 |
| 差异检查 | `git diff --check` | 通过 |

首次同时运行全后端、浏览器及终端专项时，出现两项后端超时/等待失败和四项浏览器状态断言失败。其中导入和恢复检查点请求返回了平台仍忙的 `409`。原断言逐项重跑后，两项后端和四项浏览器均通过；最终采用后端并发 4、浏览器随后独立执行的完整验证，全部通过。没有放宽这些旧用例的断言、超时或平台维护保护条件。

本轮新增或扩展的非 root 和故障注入用例已纳入上述后端全量。修复前失败证据保存在本次工作环境的 `/tmp/runtime-review-repro.log`、`/tmp/runtime-review-interactive-red.log` 和 `/tmp/runtime-review-package-race-red.log`；最终日志为 `/tmp/runtime-review-final-backend.log`、`/tmp/runtime-review-final-source.log`、`/tmp/runtime-review-frontend.log`、`/tmp/runtime-review-final-browser.log`。
