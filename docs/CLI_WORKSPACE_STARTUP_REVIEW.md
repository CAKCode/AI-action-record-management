# CLI 工作区初始化修复与复核

复核日期：2026-12-07（UTC）。

## 原因与范围

`cloud-recording-chart-20261207t064334z` 创建时未传入 `workingDir`，
兼容默认值 `.` 被解析为 `/home/jenkins`。Bridge 在创建 PTY 之前复制源目录，
因此把其他任务的历史媒体、缓存等一并复制到新任务工作区，CLI 尚未启动，
原始 Attempt 的 stdout/stderr 均为零字节。未完成副本大小为 75,164,320,845 字节。

`git blame` 显示，默认目录解析和 `prepare_session_run` 调用均可追溯至
2026-08-24 的 `590fb54`。本轮终端恢复和媒体清理修改没有改动这两处；
本次请求未指定目录、全局环境配置为空也已通过本机审计和配置确认。

修复限于本仓库的 `bin/bridge-stream-runner.py`，没有修改 Bridge 仓库：

- 在导入 Bridge、创建工作区或复制文件之前，拒绝用户主目录、文件系统根目录、
  平台源码祖先目录，以及包含 Bridge runtime 的目录；检查使用解析符号链接后的路径。
- 在初始化之前打开 Attempt 审计文件并输出准备状态。
- 初始化失败同时写入终端 stdout 和 stderr 审计，避免空白终端或停留在准备状态。
- `--dry-run` 保持纯 JSON 输出，不创建审计文件。

启动器按次加载，运行时防护直接生效，无需重启 Web 或 Worker。
正常项目目录的 Bridge team 工作区、Codex 会话恢复和 PTY 字节流行为保留。

## 实际任务验证

原复制进程停止后，核实该任务没有生成 Bridge 会话记录或工作区元数据，
再隔离未完成的 `workfile`，通过平台 API 将同一任务的工作目录改为专用目录，
以固定幂等键恢复原任务目标。

2026-12-07 07:00:56.505Z 开始的新 Attempt，
在 07:00:57.528Z 已产生 `session.runtime.pty.started`。
Chromium 实测终端有最新输出，刷新后恢复成功，页面无 JavaScript 错误。

随后平台收到管理员的停止和删除请求：

- 07:02:36.046Z：`session.stop.requested`。
- 07:02:46.211Z：`session.deleted`。
- 07:03:04.845Z：`bridge.session.cleanup.completed`。

删除状态得到保留，未自动重建任务。平台清理也已移除隔离的未完成副本。
修复证据保存在本机 `/tmp/cli-workspace-repair-20261207.json`，
浏览器验证截图为 `/tmp/cloud-recording-chart-cli-restored-20261207.png`。

## Review

未发现阻断问题或已验证路径的功能回退：

- 校验发生在 Bridge 导入之前，不会因校验本身扫描大目录或触发复制。
- 符号链接不能绕过 runtime 祖先目录检查。
- 正常项目启动、真实 PTY 输出、rollout 完成与退出行为有既有集成测试覆盖。
- 初始化错误保留退出码和审计内容；终端可读到同一错误。
- 本次未调整媒体清理、终端恢复协议、任务身份或历史清理语义。

验证包含新增的 3 项启动边界测试、真实 PTY 与工作区针对性测试、
全量后端回归，以及 13 项终端浏览器回归。
既有 native Codex hook 环境跳过项不属于本次修改。

最终验证结果：

- `npm test`：994 项，993 通过、1 项既有跳过、0 失败。
- `node --test test/bridge-workspace-startup.test.js`：3 项通过。
- `node bin/frontend.js e2e frontend/e2e/terminal.spec.ts`：13 项通过。
- Python AST、JavaScript 语法和 `git diff --check` 通过。
