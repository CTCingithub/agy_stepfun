# Antigravity + StepFun 单一运行时：权威计划与验收基线

- 文档日期：2026-12-05
- 当前分支：`main`
- 文档性质：**本项目唯一权威的新计划、当前状态与验收基线**
- 实现根目录：`antigravity-stepfun/`
- 当前契约：`contracts 1.3.0`；统一 Result 的 `schemaVersion` 仍为 `"1"`
- 当前交付边界：插件 bundles、单一 MCP stdio 运行时、SDK、契约、测试与本地发布产物均已存在；**未执行 `npm publish`**

> 本文取代此前 `doc/PLAN.md` 中的计划与状态结论。`antigravity-stepfun/contracts/` 仍是机器可读公共契约的唯一事实来源；任何其他文档、示例文件名、历史记录或遗留环境变量与本文冲突时，不得作为现行架构、版本或工作流指导。

## 1. 当前事实与旧约定废止

### 1.1 当前事实

1. 唯一运行时位于 `antigravity-stepfun/src/`，入口为 `src/server.mjs`。不存在 `race/`、`candidate-a/`、`candidate-b/`、根 `src/server.mjs` selector 或 A/B 切换逻辑。
2. 公共契约冻结于 `1.3.0`，Result `schemaVersion` 为 `"1"`；schema、运行时常量、生成类型和契约测试保持同步。
3. 插件 bundles 包含 `plugin.json`、`hooks.json`、`hooks/slash-gate.mjs`、`rules/AGENTS.md`、`skills/step-worker/SKILL.md`、`assets/logo.svg`，以及同一运行时的两份 MCP 启动配置。
4. StepFun 工具**仅允许用户在对话中显式输入 `/step-worker` 后触发**；门禁同时覆盖直接 StepFun 工具和 `call_mcp_tool` 懒加载路径。
5. Gemini 从 `STEPFUN_ALLOWED_MODELS` 中选择 `model`，并设置 `effort`；`thinking` 与 `STEPFUN_DEFAULT_THINKING` 仅为兼容别名。
6. `stepfun_delegate` 受 `STEPFUN_MAX_CONCURRENCY` 控制，默认 `2`、范围 `1..20`、超出后 FIFO 排队；`stepfun_status` 绕过该队列。写权限 profile 对同目录或父子目录加重叠路径写锁。
7. Desktop 原生模式使用 `mcp_config.json`；Agent Plugins Spec 模式使用 `mcp.json`。两者启动同一个 `src/server.mjs`。
8. 已采样并支持真实 Step Code CLI 的 JSONL 事件流，以及 `auth check` 的 `ready` / `not_ready` 形状；`not_ready` 映射为 `AUTH_REQUIRED`，不公开 `reason`。
9. 支持脱敏 `notifications/progress`、POSIX 常见 `step` 路径回退探测、stdin 立即关闭、取消/超时/EOF 清理和 POSIX 进程组终止。
10. Antigravity Desktop UI、隔离环境 `full` profile、Windows 后代进程清理和实际计费**尚未验证**；本机真实 `step` CLI（`0.1.8`）的 `read-only` 与临时 Git 仓库 `workspace-write` 端到端链路已完成验证。

### 1.2 明确废止的旧约定

| 已废止约定 | 当前状态 | 唯一现行替代 |
| --- | --- | --- |
| A/B 竞速、`race/server-a/`、`race/server-b/` | 已删除，不得恢复、回退或继续作为开发目标 | 单一 `antigravity-stepfun/src/` |
| `candidate-a/`、`candidate-b/` | 已删除，仅可作为历史资料提及 | 单一 `src/` |
| 根 `src/server.mjs` 作为 selector，导入或切换竞速实现 | 已废止；不存在根 selector | `antigravity-stepfun/src/server.mjs` 直接创建并运行 MCP 服务 |
| 将契约 `1.0.0`、`1.1.0`、`1.2.0` 视为当前契约 | 已废止；只可作为兼容历史 | `contracts 1.3.0`，Result `schemaVersion: "1"` |
| `thinking-only` 作为唯一推理强度入口 | 已废止 | canonical `effort` / `STEPFUN_DEFAULT_EFFORT`；`thinking` / `STEPFUN_DEFAULT_THINKING` 为兼容别名 |
| 以 A/B 黑盒或 A/B benchmark 作为发布门禁 | 已废止 | 只对单一 `src/` 运行契约、单元、联调、黑盒与基准门禁 |
| 以遗留 `STEPFUN_CANDIDATE_ID=root` 或 `examples/ab/` 文件名推断架构 | 无运行时选择语义，不得作为指导 | 以实际 `src/` 导入关系和本文为准 |

**上述旧约定全部废止。** 它们即使仍出现在历史提交、`contracts/FREEZE.md` 的兼容记录、旧文档、示例路径或遗留环境变量中，也只能作为历史，不得作为现行指导，不得据此重新引入竞速目录、candidate 目录、根 selector 或旧契约版本。

## 2. 目标与非目标

### 2.1 目标

- 保持 Gemini 作为 Antigravity 中的编排者：理解需求、拆解任务、选择工具、审阅结果并最终汇总。
- 将代码阅读、修改、命令执行等重活委派给本机 Step Code CLI / StepFun。
- 通过 MCP 暴露且只暴露两个边界清晰的工具：`stepfun_delegate` 与 `stepfun_status`。
- 提供可审计的统一 Result、稳定错误码、严格路径白名单、受限并发和可预测的子进程生命周期。
- 保持插件低常驻上下文：规则只保留一行，详细工作流放在按需加载的 `/step-worker` skill。
- 在不保存凭据、不承诺额度收益的前提下，提供可测试、可打包、可验收的路由机制。

### 2.2 非目标

- 不在插件内实现模型推理、对话编排或最终答案生成。
- 不把 Gemini 移出链路，也不把所有对话轮次无条件委派给 StepFun。
- 不承诺 Gemini 或 StepFun 的固定节省比例、成本比例或 token 比例。
- 不把 OAuth、Step Plan 订阅额度和 Open Platform API Key 当作同一计费通道。
- 不提供操作系统级沙箱；路径白名单和 CLI profile 不能替代容器或系统沙箱。
- 不在未完成外部验收前宣称 Desktop UI、真实模型链路、Windows 进程树或计费已经通过。

## 3. 目标架构

```text
用户显式输入 /step-worker
        │
        ▼
Gemini / Antigravity Agent
        │  需求理解、拆解、模型与 effort 选择、审阅、最终汇总
        ▼
Agent Plugin bundles
  plugin.json / hooks.json / slash-gate.mjs
  rules/AGENTS.md / skills/step-worker/SKILL.md / assets/logo.svg
        │  PreToolUse 门禁 + 按需 skill
        ▼
MCP stdio server：antigravity-stepfun/src/server.mjs
        │  JSON-RPC 2.0，newline-delimited JSON
        ▼
service → validation → paths → queue/write-lock → argv → runner/parser
        │  child_process.spawn(command, argv, { shell: false })
        ▼
本机 step CLI（--provider step --mode json --no-session ...）
        │
        ▼
StepFun 模型服务
```

### 3.1 职责边界

| 组件 | 职责 |
| --- | --- |
| Gemini | 仅在 `/step-worker` 流程中编排；从允许模型列表选择 model，并设置 effort；审阅 diff 与测试结果；输出最终答案 |
| Antigravity Desktop | 加载插件 bundles，展开 `${PLUGIN_ROOT}` / `${PLUGIN_DATA}`，启动 MCP 服务，呈现工具与宿主审批 |
| `hooks/slash-gate.mjs` | 在工具调用前检查最近用户输入；缺少显式 `/step-worker` 时拒绝 StepFun 工具调用 |
| MCP server | 协议协商、参数校验、路径校验、并发/写锁调度、argv 构造、子进程管理、输出解析、统一 Result 与进度通知 |
| Step CLI | 连接 StepFun、处理本机认证、按 profile 限制工具、执行模型任务 |
| StepFun | 执行被委派的模型推理与编码任务 |

### 3.2 单一运行时模块

| 文件 | 当前职责 |
| --- | --- |
| `src/server.mjs` | MCP stdio 协议、工具发现、活动请求、取消、进度通知、背压与关闭 |
| `src/service.mjs` | 工具执行编排、FIFO 队列、重叠写锁、状态映射、重试与进度阶段 |
| `src/config.mjs` | 环境变量校验、模型白名单、effort 默认值、并发限制、POSIX `step` 路径回退与子进程环境过滤 |
| `src/validation.mjs` | 工具参数、模型白名单、profile、审批模式和超时校验 |
| `src/argv.mjs` | 模型/effort 优先级解析与 Step CLI argv 构造 |
| `src/process.mjs` | `spawn`、stdio、超时、取消、输出限制、信号与进程组清理 |
| `src/parser.mjs` | JSON/JSONL/真实 Step JSONL 解析、文本拼接、status 解包与脱敏 |
| `src/paths.mjs` | `realpath`、目录校验、白名单包含判断与路径重叠判断 |
| `src/result.mjs` / `src/errors.mjs` / `src/contract.mjs` | 统一 Result、13 个错误码与契约再导出 |

## 4. 插件 bundles、双配置与触发流程

### 4.1 插件 bundles

| 文件 | 作用 |
| --- | --- |
| `plugin.json` | 插件元数据、logo 与 `/step-worker` 建议提示词 |
| `hooks.json` | 注册 `PreToolUse` 斜杠门禁 |
| `hooks/slash-gate.mjs` | 拒绝未显式 `/step-worker` 的 StepFun 工具调用 |
| `rules/AGENTS.md` | 单行低上下文规则：只有显式调用 `/step-worker` 才可使用 `stepfun_*` |
| `skills/step-worker/SKILL.md` | 按需加载的模型/effort 选择、profile、上下文与验收流程 |
| `assets/logo.svg` | Desktop 插件图标 |
| `mcp_config.json` | Antigravity Desktop 原生模式 MCP 启动配置 |
| `mcp.json` | Agent Plugins Spec 模式 MCP 启动配置 |

两份 MCP 配置都启动 `node` + `src/server.mjs`，使用 `${PLUGIN_ROOT}` / `${PLUGIN_DATA}`，并预置 `STEPFUN_MAX_CONCURRENCY=2`。`mcp_config.json` 用于 Desktop 原生模式；启用 `enable-agent-plugins-spec` 时由宿主读取 `mcp.json`。不得维护第三份启动配置。

### 4.2 唯一触发流程

1. 用户在对话中**显式输入** `/step-worker`，可附带任务、model 或 effort 要求。
2. `rules/AGENTS.md` 指示 Gemini 加载 `step-worker` skill；未触发时不得调用任何 `stepfun_*` 工具，包括 `stepfun_status`。
3. `hooks.json` 在 `PreToolUse` 阶段调用 `hooks/slash-gate.mjs`：直接 StepFun 工具和 `call_mcp_tool` 懒加载调用都必须通过同一 `/step-worker` 检查。
4. Gemini 从 `stepfun_delegate.properties.model` 或一次 `stepfun_status` 结果中读取 `allowedModels`，选择允许的 `model`，并设置 `effort`；用户显式指定的 model/effort 优先。
5. Gemini 设置白名单内的绝对 `cwd`，按任务选择 `read-only`、`workspace-write` 或 `full` profile 与审批模式。
6. MCP server 校验参数和路径；需要写锁或并发槽时先排队，并发送脱敏 `queued` 进度。
7. 获得调度资格后启动 `step` CLI，发送 `started` 进度、安全事件阶段和周期心跳。
8. server 解析真实 JSON/JSONL 输出，返回统一 Result；Gemini 审阅改动、运行针对性验证并汇总。

门禁是宿主工具调用约束，不是操作系统安全边界；不得依赖它替代路径白名单、profile、审批或系统沙箱。

## 5. 公共契约

### 5.1 版本与协议

- 契约版本：`1.3.0`。
- Result `schemaVersion`：`"1"`。
- MCP：JSON-RPC 2.0 over stdio，newline-delimited JSON；stdout 只输出协议消息，stderr 输出安全 JSON 日志。
- 支持协议版本：`2024-11-05`、`2025-03-26`、`2025-06-18`；缺失或不支持时返回首选版本 `2025-06-18`。
- 工具顺序与描述属于冻结契约：
  1. `stepfun_delegate` — “Run a coding task with the StepFun CLI under an explicit tool and approval policy.”
  2. `stepfun_status` — “Check StepFun authentication status without refreshing or exposing credentials.”

### 5.2 `stepfun_delegate`

| 参数 | 类型 | 必填 | 当前约束 |
| --- | --- | --- | --- |
| `prompt` | string | 是 | 非空白，1–32000 个 Unicode 字符 |
| `cwd` | string | 是 | 绝对目录，realpath 后必须位于 `STEPFUN_ALLOWED_ROOTS` 内 |
| `model` | string | 否 | 非空；设置白名单后基础模型必须在 `STEPFUN_ALLOWED_MODELS` 中 |
| `effort` | string | 否 | `off/minimal/low/medium/high/xhigh/max`，无 schema default |
| `thinking` | string | 否 | `effort` 的兼容别名；同时提供时必须一致 |
| `profile` | string | 否 | `read-only`（默认）/ `workspace-write` / `full` |
| `approvalMode` | string | 否 | `deny`（默认）/ `allow`；`full` 必须显式 `allow` |
| `timeoutMs` | integer | 否 | 1000–600000，默认 120000，且不得超过配置上限 |

未知字段、空白 prompt/model、非法 effort/profile/审批模式或非法超时均在启动 CLI 前返回 `INVALID_ARGUMENT`。

模型与推理强度优先级为：

```text
显式 effort/thinking
  > 选中 model 的合法 :level 后缀
  > STEPFUN_DEFAULT_EFFORT / STEPFUN_DEFAULT_THINKING
  > Step CLI 默认
```

- canonical 参数是 `effort`，canonical 环境变量是 `STEPFUN_DEFAULT_EFFORT`；`thinking` / `STEPFUN_DEFAULT_THINKING` 仅用于兼容。
- 仅使用合法模型后缀时保留 `--model model:high`，不传 `--thinking`。
- 显式 effort 覆盖合法后缀时拆为 `--model <base> --thinking <value>`。
- 未知后缀原样保留；空基础模型的合法后缀按来源返回 `INVALID_ARGUMENT` 或 `CONFIG_ERROR`。
- `stepfun_status` 不受 model/effort 配置选择影响。

### 5.3 `stepfun_status`

- 只接受空对象 `{}`。
- 固定执行：`step auth check --provider step --json --no-refresh`。
- 成功结果只允许安全白名单字段：`authenticated`、`loggedIn`、`isAuthenticated`、`provider`、`authType`、`status`。
- 配置 `STEPFUN_ALLOWED_MODELS` 时，可附加只读 `allowedModels`、`defaultModel`、`defaultEffort`。
- `status: "not_ready"`、已知未登录状态或认证原因映射为 `AUTH_REQUIRED`；`reason`、账号、邮箱、令牌和未知字段不进入 Result。
- status 不刷新凭据，也不证明真实模型、订阅额度或计费通道可用。

### 5.4 统一 Result 与错误

所有工具调用都返回同一 Result，并同时放入 `content[0].text` 与 `structuredContent`：

```json
{
  "schemaVersion": "1",
  "tool": "stepfun_delegate",
  "requestId": "1",
  "status": "ok",
  "result": { "text": "CLI response" },
  "error": null,
  "meta": {
    "durationMs": 43,
    "attempts": 1,
    "exitCode": 0,
    "truncated": false,
    "degradedReason": null
  }
}
```

- `status`：`ok` / `degraded` / `error`。
- `status: "error"` 时 `result: null`、MCP `isError: true`；参数或配置失败 `attempts: 0`。
- stderr 超限但 stdout 可解析时返回 `degraded`、`truncated: true`、`degradedReason: "stderr_truncated"`。
- 冻结错误码共 13 个：`INVALID_ARGUMENT`、`CONFIG_ERROR`、`PATH_NOT_ALLOWED`、`CLI_NOT_FOUND`、`CLI_START_FAILED`、`CLI_EXIT_NONZERO`、`TIMEOUT`、`CANCELLED`、`OUTPUT_LIMIT_EXCEEDED`、`PROTOCOL_PARSE_ERROR`、`AUTH_REQUIRED`、`AUTH_CHECK_FAILED`、`INTERNAL_ERROR`。

### 5.5 CLI 输出解析

- 接受单个 JSON 对象、含唯一终态事件的 JSONL，以及真实 Step Code CLI JSONL 事件流。
- 真实事件流以 `agent_settled` 或 `agent_end` 且 `willRetry !== true` 结束，从最后一个含可提取文本的 assistant `message_end` 提取并拼接文本块。
- 跳过 `thinking`、`toolCall`、`toolResult` 等结构块，避免把内部推理或工具负载当作最终回答。
- 空输出、非 JSON、多个终态事件、未完成事件流或缺少文本均返回 `PROTOCOL_PARSE_ERROR`，不猜测“最后一个事件”。

## 6. 配置与调度

### 6.1 环境变量

| 变量 | 默认值 | 当前行为 |
| --- | --- | --- |
| `STEPFUN_STEP_BIN` | `step` | 非空且非 `"step"` 时作为唯一可执行文件；未设置/空值/`"step"` 时先查 `PATH`，POSIX 探测 `~/.stepcode/bin/step`、`~/.local/bin/step`、`/opt/homebrew/bin/step`、`/usr/local/bin/step`，Windows 探测 `%USERPROFILE%\.stepcode\bin\step.exe`、`%LOCALAPPDATA%\stepcode\bin\step.exe` |
| `STEPFUN_ALLOWED_ROOTS` | 未设置 | 委派必需；逗号分隔的绝对目录列表，未配置即 `PATH_NOT_ALLOWED` |
| `STEPFUN_MAX_CONCURRENCY` | `2` | `stepfun_delegate` 最大并发，范围 `1..20`；超出 FIFO 排队，status 绕过 |
| `STEPFUN_ALLOWED_MODELS` | 未设置 | 可选基础模型白名单，不含 `:effort` 后缀；设置后未填默认模型则取第一项 |
| `STEPFUN_DEFAULT_MODEL` | 未设置 | 未传 model 时使用；空串按未设置，纯空白非法；配置白名单时必须在白名单内 |
| `STEPFUN_DEFAULT_EFFORT` | 未设置 | canonical 默认 effort；兼容别名 `STEPFUN_DEFAULT_THINKING`，两者同时设置必须一致 |
| `STEPFUN_DEFAULT_TIMEOUT_MS` | `120000` | 默认超时；对 delegate 覆盖排队等待与 CLI 执行总时长 |
| `STEPFUN_MAX_TIMEOUT_MS` | `600000` | 允许的最大 delegate 超时 |
| `STEPFUN_MAX_OUTPUT_BYTES` | `1048576` | CLI stdout 保留上限 |
| `STEPFUN_MAX_STDERR_BYTES` | `65536` | CLI stderr 保留上限 |
| `STEPFUN_ENABLE_RETRY` | `false` | 仅精确值 `true` 启用受限启动前重试 |
| `STEPFUN_LOG_LEVEL` | `info` | `debug/info/warn/error/silent` |
| `STEPFUN_STATE_DIR` / `STEPFUN_LOG_DIR` | 宿主提供 | 当前实现不用于持久化提示词、输出或凭据 |

Desktop GUI 启动的 MCP 进程不保证继承终端 `export`。优先在 Desktop MCP 配置界面设置非敏感变量；否则写入当前模式对应的 `mcp_config.json` 或 `mcp.json`，然后完全退出并重启 Desktop。不得把 token、API key、密码或认证文件内容放入任何配置文件。

### 6.2 并发、FIFO 与重叠路径写锁

- `STEPFUN_MAX_CONCURRENCY` 只限制 `stepfun_delegate`；`stepfun_status` 可直接执行，不被 delegate 队列阻塞。
- delegate 超出并发上限时按请求到达顺序 FIFO 排队；排队时间计入同一 `timeoutMs`。
- 排队取消返回 `CANCELLED`、`meta.attempts: 0`；排队超时返回 `TIMEOUT`、`meta.attempts: 0`。
- `workspace-write` 与 `full` 在 canonical `cwd` 同目录或父子目录重叠时串行；互不重叠的目录仍可并发。
- 锁与并发槽在成功、失败、取消或超时后都必须释放，不得阻塞后续请求。

## 7. 安全与生命周期

### 7.1 路径与命令执行

- 请求 `cwd` 与允许根目录都通过 `realpath` 解析，并要求是真实目录。
- 白名单按路径段比较，拒绝 `/allowed-evil` 伪装成 `/allowed` 子目录；符号链接解析后再次比较，拒绝逃逸。
- CLI 通过 `child_process.spawn(command, argv, { shell: false })` 启动，提示词是 `--` 后的单个 argv 元素。
- 子进程 stdin 使用 `ignore`，避免非交互 `step` 因等待输入而挂起。

### 7.2 Profile 与审批

| profile | CLI 工具策略 | 审批要求 | 重试资格 |
| --- | --- | --- | --- |
| `read-only`（默认） | `read,grep,find,ls` | `deny` 或 `allow` | 启用后仅限启动前 `EAGAIN` / `ENOMEM` |
| `workspace-write` | 增加 `edit,write` | `deny` 或 `allow` | 从不重试 |
| `full` | 再增加 `bash,powershell` | 必须显式 `approvalMode: "allow"` | 从不重试 |

`read-only` 是 CLI 工具白名单，不是 OS 沙箱；`full` 的能力取决于本机账号权限。Desktop 宿主审批、终端沙箱与插件 profile 是不同边界，不得假设 Desktop 沙箱自动覆盖 MCP 派生的 `step` 及后代进程。

### 7.3 凭据、日志与进度

- 插件不读取、打印或保存 OAuth token / API Key；status 使用严格字段白名单。
- delegate 文本保留 token / Bearer / key-value 脱敏作为防御纵深。
- 子进程环境过滤名称匹配 `TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_KEY|PRIVATE_KEY` 的变量，同时保留 XDG、代理、TLS 证书和非敏感 Step 配置变量。
- 日志只保留 requestId、tool、错误码、耗时、attempts、退出码和截断标记；不记录提示词、完整 stdout/stderr、路径或账号信息。
- `notifications/progress` 只发送阶段名、安全事件类型和运行秒数，不包含提示词、文件路径或 CLI 响应文本。

### 7.4 生命周期、限制与重试

- 超时、stdout 超限、`notifications/cancelled` 和 stdin EOF 都进入统一取消流程。
- POSIX 上 `step` 以独立进程组运行；先发 `SIGTERM`，2 秒后必要时发 `SIGKILL`，目标是进程组。
- Windows 当前只向直接子进程发信号；Job Object 或外部监督器及后代清理仍未实现/未验证。
- EOF 后取消所有活动与排队操作，等待子进程清理，不发送迟到响应；`close()` 幂等。
- 默认不重试。启用后仅 status/read-only 对明确启动前 `EAGAIN` / `ENOMEM` 最多尝试两次；已启动进程失败、超时、取消、输出超限、协议错误、认证错误和所有写操作都不重试。

## 8. 测试、发布与当前验证记录

### 8.1 当前验证基线

以下结果来自 2026-12-06 对当前工作区的实际执行：

| 命令 / 检查 | 实际结果 |
| --- | --- |
| `node --version` | `v24.16.0` |
| `step --version` | `0.1.8` |
| `npm run check` | 通过：9 schemas、2 tools、13 error codes、生成类型同步；契约测试 `11/11`；静态检查通过 |
| `npm test` | `74/74` 通过 |
| `npm run test:integration` | `7/7` 步骤通过；黑盒 `42/42` 通过 |
| `npm run bench` | fake CLI 50 次顺序调用：p50 `26.05ms`、p95 `29.24ms`；20 并发 p95 `90.04ms`；`<=2000ms` 门槛通过 |
| `step auth check --provider step --json --no-refresh` | `{"status":"ready","provider":"step","authType":"oauth"}` |
| `sha256sum -c SHA256SUMS` | 现有 `dist/` 中 5 个文件全部 `OK` |
| 真实 MCP stdio 端到端冒烟（`step 0.1.8` + `step-5`） | `stepfun_status`（含 `allowedModels`/`defaultModel`/`defaultEffort`）、`read-only`（6699ms，13 条进度通知）与临时 Git 仓库 `workspace-write`（16213ms，26 条进度通知，diff 与断言通过）全部成功 |

自动化测试只使用 fake CLI/fake server，不调用真实模型。真实 Step Code CLI 的 JSONL 事件流与 `ready` / `not_ready` 认证形状已完成本机采样，并由 fixture 和映射测试覆盖；当前真实认证采样为 `ready/oauth`。采样证据与边界记录在 `antigravity-stepfun/docs/testing.md`。

### 8.2 测试覆盖要求

- 契约：版本、schema、工具顺序/描述、13 个错误码、生成类型同步、Result 两种 MCP 表示一致。
- 触发：`/step-worker` 直连与懒加载门禁、单行规则、skill 存在性与低上下文约束。
- 模型：`STEPFUN_ALLOWED_MODELS`、默认首项、tools/list/status 安全暴露、effort 与 thinking 别名、后缀/env/显式优先级。
- 调度：默认并发 2、范围校验、FIFO、status 绕过、排队取消/超时、重叠路径写锁。
- 协议与生命周期：三种 MCP 版本、JSON/真实 JSONL、进度脱敏、stdout/stderr 限制、取消、超时、EOF、POSIX 进程组。
- 安全：realpath/前缀/symlink、shell=false、profile/approval、凭据与日志脱敏、受限重试。
- 发布：插件、SDK、contracts 归档、双 MCP 配置入口、bin symlink、禁止旧目录/凭据文件进入归档。

### 8.3 发布流程与边界

在 `antigravity-stepfun/` 目录执行：

```sh
npm run check
npm test
npm run test:integration
npm run bench
npm run package:release
```

`package:release` 会重新生成 `dist/`，执行 10 项发布门禁，打包插件、SDK、contracts 三个归档，检查归档入口、禁止项与凭据模式，并生成 `SHA256SUMS`、`RELEASE_NOTES.md`、`test-report.json`。

当前仓库已有 `0.1.0` 的三个归档与校验文件；现有 `dist/test-report.json` 记录发布门禁 `10/10`、归档 `3/3`、`realModelInvoked: false`、`npmPublished: false`。**最终验收已重新生成 `dist/`，未执行 `npm publish`，也未授权发布。** 后续任何发布都必须在代码、契约、测试和外部验收状态明确时单独授权。

## 9. 后续执行计划与待验收项

### 9.1 执行顺序

| 优先级 | 工作项 | 当前状态 | 完成标准 |
| --- | --- | --- | --- |
| P0 | 保持单一运行时与契约唯一来源 | 已完成 | 不重新引入 `race/`、candidate、根 selector 或旧契约现状 |
| P1 | Desktop UI 宿主验收 | 未验证 | 本地安装、启用、bundles 加载、env、工具发现、门禁、进度与取消均在目标 Desktop 实测 |
| P2 | 真实模型端到端验收（CLI 链路） | 部分完成 | 非敏感 `read-only` 与临时 Git 仓库 `workspace-write` 已通过（`step 0.1.8` + `step-5`）；Desktop 宿主内 Gemini 联调与隔离 `full` 待测 |
| P3 | Windows 进程树验收 | 未验证 | 实现并验证 Job Object 或外部监督器，取消/超时后无残留后代进程 |
| P4 | 实际计费与额度测量 | 未验证 | 在目标账号和相同任务集上记录 OAuth、Step Plan、API Key 通道与实际用量 |
| P5 | 发布 | 未发布 | 前置验收完成并获得明确发布授权后，才允许执行 `npm publish` |

### 9.2 Desktop UI 待验收清单

- [ ] 记录目标 Antigravity Desktop 版本（要求 v2.5+，建议 v2.25.0+）。
- [ ] 从本地目录安装 `antigravity-stepfun/`，确认插件启用，UI 展示名称、logo 与 `/step-worker` 建议提示词。
- [ ] 确认 `rules/AGENTS.md`、`hooks.json`、`hooks/slash-gate.mjs` 与 `skills/step-worker/SKILL.md` 被宿主加载。
- [ ] 未输入 `/step-worker` 时 StepFun 调用被拒绝；显式输入后直连与懒加载调用均放行。
- [ ] 完全重启后 MCP 服务启动，`${PLUGIN_ROOT}` / `${PLUGIN_DATA}` 展开正常，非敏感 env 生效。
- [ ] 验证当前模式实际读取 `mcp_config.json` 或 `mcp.json`，两者发现同一逻辑工具。
- [ ] 记录工具实际命名空间；逻辑名必须为 `stepfun_delegate` / `stepfun_status`。
- [ ] 调用 `stepfun_status`，确认只显示安全字段；配置白名单时显示允许模型与默认值。
- [ ] 执行一次带 `progressToken` 的调用，确认收到脱敏进度通知。
- [ ] 白名单外路径返回 `PATH_NOT_ALLOWED` 且未启动 CLI。
- [ ] 取消长任务并关闭会话，确认无残留 `step` 或后代进程。
- [ ] 记录 Desktop 宿主审批与终端沙箱的实际范围，不将其等同于插件 profile。

`agy` 仅可作为可选同步检查，不是 Desktop 安装或验收前置条件。

### 9.3 真实模型与写操作待验收清单

- [x] 在无敏感数据的独立工作区执行一次 `read-only` 真实委派，记录脱敏后的 Result、退出码与耗时（`step-5`、`effort: "low"`，`6699ms`，`exitCode: 0`，13 条脱敏进度通知）。
- [x] 确认真实 Step Code JSONL 事件流能提取最终 assistant 文本，且不暴露 thinking/tool 结构块。
- [x] 在可丢弃 Git 仓库执行 `workspace-write`，检查 diff 与目标验证通过（`step-5`、`effort: "low"`，`16213ms`，`math.mjs` 修复且测试通过；重叠路径串行仍由自动化覆盖）。
- [ ] 在 Antigravity Desktop 宿主会话中由 Gemini 对 StepFun 改动进行端到端审阅和汇总，确认编排边界。
- [ ] 仅在隔离 VM/容器、低权限账号和可丢弃工作区中验证 `full` profile。

### 9.4 Windows 与计费待验收清单

- [ ] 在 Windows 实现 Job Object 或外部监督器，验证取消、超时和 EOF 后直接子进程及后代全部终止。
- [ ] 分别记录 OAuth、Step Plan、API Key 三种通道的实际认证方式和计费来源。
- [ ] 在相同任务集上测量 Gemini 与 StepFun 的真实用量；测量前不宣传任何节省比例。
- [ ] 升级 Node、step、Desktop、插件或契约后，重跑本文第 8 节门禁，并重新执行相关外部验收。

## 10. 交付文件索引与最终声明

| 路径 | 当前角色 |
| --- | --- |
| `doc/PLAN.md` | 唯一权威新计划、当前状态与验收基线 |
| `antigravity-stepfun/src/` | 唯一 MCP 运行时 |
| `antigravity-stepfun/contracts/` | `1.3.0` 公共契约唯一事实来源 |
| `antigravity-stepfun/plugin.json` | Agent Plugin 元数据 |
| `antigravity-stepfun/hooks.json` | `/step-worker` 门禁注册 |
| `antigravity-stepfun/hooks/slash-gate.mjs` | 显式斜杠命令检查实现 |
| `antigravity-stepfun/rules/AGENTS.md` | 单行低上下文规则 |
| `antigravity-stepfun/skills/step-worker/SKILL.md` | 按需委派工作流 |
| `antigravity-stepfun/assets/logo.svg` | 插件图标 |
| `antigravity-stepfun/mcp_config.json` | Desktop 原生 MCP 配置 |
| `antigravity-stepfun/mcp.json` | Agent Plugins Spec MCP 配置 |
| `antigravity-stepfun/sdk/` | 零依赖 Node.js ESM SDK 与类型 |
| `antigravity-stepfun/test/`、`contracts/test/` | 运行时、生命周期、并发、门禁与契约测试 |
| `antigravity-stepfun/scripts/` | 联调、benchmark 与发布打包 |
| `antigravity-stepfun/dist/` | 本地生成的归档、校验文件与测试报告；未发布 |

**最终声明：** 当前项目只有 `antigravity-stepfun/src/` 一套运行时，契约为 `1.3.0`，Result `schemaVersion` 为 `"1"`。旧 A/B 竞速、candidate 目录、根 selector、旧契约作为当前状态以及 thinking-only 约定全部废止，仅可作为历史，不得作为现行指导。当前自动化与本机采样不构成 Desktop UI、真实模型端到端、Windows 进程树或计费验收；任何额度收益都必须在目标账号和真实任务集上另行测量。
