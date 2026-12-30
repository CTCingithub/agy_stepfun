# 测试与验证边界

## 1. 测试原则

- 自动化测试只使用 fake CLI，不调用真实模型。
- 契约测试验证 schema、运行时常量、工具顺序和生成类型同步。
- 单元、并发、协议生命周期、重试与集成测试全部直接导入并测试唯一的 `src/` 实现。
- `npm run package:release` 解压新生成的插件归档，按 Desktop 配置及命令行符号链接启动 MCP 并检查两个工具；还导入实际打包的 Sidecar，使用临时宿主数据与 fake runner 验证鉴权、UI、状态、保存和安装目录不变。
- 真实账号、真实模型和 Desktop UI 必须单独验收，不能由 fake 测试推断。

## 2. 命令

在 `antigravity-stepfun/` 目录执行：

```sh
node --version
npm run check
npm test
npm run test:integration
npm run bench
npm run package:release
```

作用说明：

- `npm run check`：契约检查、契约测试、`src/server.mjs`、`sidecars/stepfun_settings/server.mjs`、`scripts/manage-plugin.mjs`、`scripts/upgrade.mjs` 与 `scripts/package-release.mjs` 语法检查，以及 `examples/check.mjs` 静态检查。
- `npm test`：运行 `test/*.test.mjs`（单元测试、重试策略、并发与队列控制、重叠写锁、协议与生命周期、斜杠门禁与模型/自动工作区放行、Settings Sidecar、插件生命周期管理、集成、打包入口测试）。
- `npm run test:integration`：运行统一联调套件（契约、根测试、契约生命周期测试、SDK 全套测试、静态检查、`examples/ab/probe.mjs .` 黑盒测试矩阵）。
- `npm run bench`：fake CLI 延迟基准回归门禁（`sequentialP95Ms <= 2000`）。
- `npm run package:release`：执行发布门禁，检查 SDK 入口导入、归档必需文件及解压后的 MCP、Hook 与 Sidecar 入口，替换 `dist/` 归档与校验文件。

## 3. 静态检查覆盖

`examples/check.mjs` 使用 Node.js 内置模块执行：

- `docs/`、`examples/`、`rules/`、`skills/` 中 Markdown 代码围栏配对、本地链接目标与常见仓库相对代码路径存在性检查。
- `sh` / `bash` 代码块通过 `bash -n`，只检查语法不执行。
- `docs/`、`examples/`、`rules/`、`skills/`、`hooks.json`、`plugin.json`、`mcp_config.json`、`mcp.json` 和契约 schema 的 JSON 与链接解析；`hooks/slash-gate.mjs` 语法检查。
- `mcp-session.jsonl` 每行 JSON 解析与 contracts 校验；`tools/list` 结果必须与 `contracts/index.mjs` 的 `TOOLS` 深相等，防止旧 thinking-only fixture 通过。
- 插件、主包、SDK 和 MCP 服务端版本一致，原生清单声明官方 v1 Schema。
- 示例 `.mjs` 通过 `node --check`，相对导入目标存在。
- 高置信度 token/Bearer 字面量扫描，避免示例误含真实样式凭据。

该脚本是静态检查，不替代运行时测试，也不验证 Desktop UI。

## 4. 已验证与未验证

### 自动化覆盖

- 三个 MCP 协议版本协商与默认版本回退。
- 工具顺序、描述和完整 inputSchema（契约 `1.3.0`），静态 fixture 与 canonical `TOOLS` 深相等。
- `/step-worker` 斜杠命令门禁（`hooks.json` + `hooks/slash-gate.mjs`）对直连与懒加载 `call_mcp_tool` 的放行与拦截，以及单行最小上下文 `rules/AGENTS.md`。
- `STEPFUN_ALLOWED_MODELS` 模型白名单校验、默认首选回退、`tools/list` 与 `stepfun_status` 安全暴露，以及 `effort` / `STEPFUN_DEFAULT_EFFORT`（兼容 `thinking`）。
- 统一 Result 与 MCP 文本/结构化表示一致。
- argv 构造、profile/approval 约束、模型参数、七个 canonical effort 枚举、`STEPFUN_DEFAULT_EFFORT`、后缀/env/显式优先级、off、未知后缀、空模型来源错误、CLI 默认回归，以及 `thinking` 别名兼容/冲突。
- 路径 realpath/前缀/符号链接边界与重叠写锁（同目录/父子目录串行、互不重叠目录并发）。
- `STEPFUN_MAX_CONCURRENCY` 并发上限（默认 `2`，`1..20`）、FIFO 排队、`stepfun_status` 绕过队列及独立活跃上限（4）、排队取消/超时（`attempts: 0`）。
- 真实 `step` CLI JSONL 流式折叠与多文本块拼接（以 `agent_settled` 或非重试 `agent_end` 收尾）、`stdin` 立即关闭（不挂起）。
- **Step Worker Settings** Sidecar API / 鉴权 / 语言切换 / 热加载设置持久化、`STEPFUN_DEFAULT_EFFORT=auto`（由 Gemini 决定）及新项目首次 `/step-worker` 工作区自动放行。
- 真实 `step auth check` 已登录（`status: "ready"`）与未登录（`status: "not_ready", reason: "credentials_not_configured"`）形状；`not_ready` 映射为 `AUTH_REQUIRED`，status 只返回安全白名单字段且不泄漏 `reason`。
- `notifications/progress` 脱敏进度通知与仅限 `EAGAIN`/`ENOMEM` 的受限重试。
- POSIX 进程组清理、stdout 超限、stderr 降级、超时、取消和 EOF。
- 通用 JSON/JSONL 终态 `error` / `failed`、assistant 终止错误与认证错误映射、真实 Step 流中间错误恢复，以及超深嵌套的受控失败。
- 请求级 config/childEnv 快照、排队与执行中热更新一致性、重试共享绝对 deadline。
- Sidecar UI/API 宿主令牌鉴权、loopback Host/Origin、boot 脚本转义、跨进程设置锁、文件权限、并发保存与写失败响应、私有存储提示、状态检查并发限制与取消，以及 MCP/Sidecar 共用认证状态判定。
- Hook 与 Sidecar 不回写安装目录、配置基线继承、部分保存、自动添加工作区与重置、无效 Hook 输入、代码示例与否定句、`full` 一次性确认且不自动添加工作区。
- 启动器注入空工作区或部分设置时不继承另一模板的目录或推理强度；`STEPFUN_DEFAULT_THINKING` 兼容别名在 Sidecar 保存、重置与升级后保留。显式保存 `effort` 可覆盖继承的别名，同层冲突仍报错。
- 安装目标身份与路径重叠保护、符号链接别名、自升级隔离、保留自定义 MCP 与 Hook、发布包拒绝符号链接及本地状态文件。
- Windows 盘符与 UNC 绝对路径校验、模拟 Windows 原生可执行文件选择、安装器相对路径规范化、POSIX 路径语义、MCP stdout 队列上限及活动调用取消。
- stdout 背压时优先处理取消与 EOF、延后请求上限；SDK 有界请求历史、stdin 背压保序、写队列上限、EPIPE、关闭冲刷与握手不取消。
- 仅 `2025-03-26` 握手后的批处理、通知和逐项错误、批次数量限制；数字与字符串同值请求 ID 的独立取消。原始事件流与折叠后 stdout 分别限额；`agent_settled.failure` 优先于旧文本；拒绝前导 `@` 与 NUL。
- 原生清单与包版本一致，Desktop 原生 `mcp_config.json` 和 Agent Plugins `mcp.json` 均启动同一 `src/server.mjs`；发布归档检查两个入口。

### 尚未验证

1. **Desktop UI 安全调整复验与 macOS / Windows UI**：v0.1.1 发布版曾在 Linux 下实测 **Step Worker Settings** 面板与 `/step-worker` 门禁；当前 Sidecar 鉴权与 Origin 校验调整后仍需重新实测宿主加载方式，macOS 与 Windows 下的 UI 渲染、安装启停和宿主审批范围也待在目标系统验证。
2. **真实 Step CLI 与隔离 `full` profile**：v0.1.1 曾通过 MCP stdio 跑通真实 `step 0.1.8`（`step-5`）的 `status`、`read-only` 与临时 Git 仓库 `workspace-write`。本轮不调用真实模型；隔离容器内的 `full` profile 仍待实测。
3. **Windows 进程树**：模拟路径测试不代表原生 Windows 启动或所有后代进程清理已验证。
4. **额度与计费**：未测量实际扣减，不提供 Gemini 或 StepFun 节省比例。

## 5. 手动测试 `/step-worker` 斜杠命令与门禁

手动测试分为两阶段：**终端离线验证 `PreToolUse` 门禁**（不依赖 Desktop、不调用模型）和 **Antigravity Desktop 对话端到端验证**。

### 5.1 阶段一：终端离线验证 `PreToolUse` 门禁脚本

在仓库 `antigravity-stepfun/` 目录或已安装的全局插件目录（Linux / macOS 为 `~/.gemini/config/plugins/antigravity-stepfun/`，Windows 为 `%USERPROFILE%\.gemini\config\plugins\antigravity-stepfun\`）中，可直接向 `hooks/slash-gate.mjs` 传入与宿主一致的 JSON stdin 负载，验证拦截与放行逻辑：

#### Linux / macOS (`sh` / `bash`)

```sh
# 1) 确认已安装目录中的 hookCommand 与配置有效
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/manage-plugin.mjs status

# 2) 不带 /step-worker 调用直连工具 -> 必须返回 decision: "deny"
printf '%s\n' '{"toolCall":{"name":"mcp_antigravity-stepfun_stepfun_stepfun_delegate","args":{}},"lastUserInput":"请重构 src/server.mjs"}' \
  | node ~/.gemini/config/plugins/antigravity-stepfun/hooks/slash-gate.mjs

# 3) 不带 /step-worker 通过 call_mcp_tool 懒加载调用 -> 必须返回 decision: "deny"
printf '%s\n' '{"toolCall":{"name":"call_mcp_tool","args":{"ServerName":"antigravity-stepfun_stepfun","ToolName":"stepfun_status"}},"lastUserInput":"检查登录状态"}' \
  | node ~/.gemini/config/plugins/antigravity-stepfun/hooks/slash-gate.mjs

# 4) 误触发边界（/step-worker2、foo/step-worker）-> 必须返回 decision: "deny"
printf '%s\n' '{"toolCall":{"name":"stepfun_delegate","args":{}},"lastUserInput":"/step-worker2 检查代码"}' \
  | node ~/.gemini/config/plugins/antigravity-stepfun/hooks/slash-gate.mjs

# 5) 显式带 /step-worker（直连与懒加载，支持中文标点）-> 必须返回 {"decision":"allow"}
printf '%s\n' '{"toolCall":{"name":"stepfun_delegate","args":{}},"lastUserInput":"/step-worker：用 low effort 审查代码"}' \
  | node ~/.gemini/config/plugins/antigravity-stepfun/hooks/slash-gate.mjs
printf '%s\n' '{"toolCall":{"name":"call_mcp_tool","args":{"ServerName":"antigravity-stepfun_stepfun","ToolName":"stepfun_status"}},"lastUserInput":"请运行 /step-worker 检查状态"}' \
  | node ~/.gemini/config/plugins/antigravity-stepfun/hooks/slash-gate.mjs

# 6) 无关工具不带 /step-worker -> 必须返回 {"decision":"allow"}（不干扰其他工具）
printf '%s\n' '{"toolCall":{"name":"read_file","args":{"Path":"README.md"}},"lastUserInput":"读取文件"}' \
  | node ~/.gemini/config/plugins/antigravity-stepfun/hooks/slash-gate.mjs

# 7) 仅离线验证审批决策，不实际执行 full -> 必须返回 decision: "force_ask"
printf '%s\n' '{"toolCall":{"name":"stepfun_delegate","args":{"profile":"full","approvalMode":"allow"}},"lastUserInput":"/step-worker run tests"}' \
  | node ~/.gemini/config/plugins/antigravity-stepfun/hooks/slash-gate.mjs
```

> 若要在仓库目录验证源码版门禁，只需将路径替换为 `hooks/slash-gate.mjs`。

#### Windows (PowerShell)

```powershell
$plugin = "$env:USERPROFILE\.gemini\config\plugins\antigravity-stepfun"
node "$plugin\scripts\manage-plugin.mjs" status

# 预期输出 {"decision":"deny","reason":"StepFun tools require an explicit /step-worker slash command."}
'{"toolCall":{"name":"stepfun_delegate","args":{}},"lastUserInput":"check code"}' | node "$plugin\hooks\slash-gate.mjs"

# 预期输出 {"decision":"allow"}
'{"toolCall":{"name":"stepfun_delegate","args":{}},"lastUserInput":"/step-worker check code"}' | node "$plugin\hooks\slash-gate.mjs"
```

### 5.2 阶段二：Antigravity Desktop 对话端到端手动测试

1. **前置确认**：
   - 运行 `manage-plugin.mjs status`，确认 `"installed": true`、`"hookCommand"` 与 `"sidecarCommand"` 均指向有效 Node 可执行文件；首次在新项目运行 `/step-worker` 时，门禁会自动把宿主工作区根目录加入白名单（也可在 Desktop 右侧栏 **Step Worker Settings** 面板中手动增删与调整）。
   - **完全退出并重新启动 Antigravity Desktop App**，在 **Customizations > Installed** 中确认 `Step Worker`（`antigravity-stepfun`）已启用，且能在终端通过 `step auth check --provider step --json --no-refresh` 看到 `"status":"ready"`。
2. **按顺序在对话中执行以下 4 组测试**：

| 序号 | 测试场景 | 在 Desktop 对话中输入 | 预期结果 |
| --- | --- | --- | --- |
| 1 | 负向拦截（无 `/step-worker`） | `请直接调用 stepfun_status 检查 StepFun 登录状态` | Gemini 按单行规则拒绝调用 `stepfun_*`；即使强行发起，也会被 `PreToolUse` 门禁以 `StepFun tools require an explicit /step-worker slash command.` 拦截。 |
| 2 | 显式触发只读状态 | `/step-worker 检查 StepFun 认证状态和可用模型` | 宿主按需加载 `step-worker` skill 并放行 `stepfun_status`，仅返回安全白名单字段（不含账号、邮箱、token 或 `reason`）。 |
| 3 | 只读委派（`read-only`） | `/step-worker 用 low effort 以 read-only 模式总结当前仓库的目录结构` | 放行 `stepfun_delegate`（`profile: "read-only"`、`effort: "low"`），收到脱敏进度通知并由 Gemini 汇总结构摘要。 |
| 4 | 多轮边界验证 | 下一轮**不带** `/step-worker` 发送：`继续用 stepfun 检查 server.mjs`；随后改发 `/step-worker 用 low effort 只读检查 antigravity-stepfun/src/server.mjs` | 未带 `/step-worker` 的那一轮应再次被拦截；重新带上 `/step-worker` 后恢复放行。 |

### 5.3 手动测试常见排障

- **Hook 未触发或报找不到 `node`**：用 `--pin-node` 重新运行 `install` 或 `upgrade`，通过 `manage-plugin.mjs status` 确认 `hookCommand` 已写入绝对 Node 路径，并完全重启 Desktop。
- **修改配置后未生效**：通过右侧栏 **Step Worker Settings** 面板保存的设置（模型、默认推理强度、并发数、工作区白名单、日志级别）会在下一次 MCP 调用时热加载生效，无需重启；若手动编辑 `hooks.json`、`mcp_config.json` 或 `mcp.json`，则需完全退出并重启 Desktop。
- **提示 `PATH_NOT_ALLOWED`**：确认当前工作区路径已列入 `STEPFUN_ALLOWED_ROOTS` 且目录真实存在。
- **提示 `AUTH_REQUIRED`**：在真实终端执行 `step login` 登录后再重试 `/step-worker` 状态检查。

## 6. 真实验收建议

在无敏感数据的独立工作区中，由目标用户执行 Desktop 安装清单，记录版本、配置、工具显示名和审批行为。真实模型任务应先只读、限制 timeout，并人工审阅 diff 与测试结果。
