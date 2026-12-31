# 安全、性能与排障

本文对齐公共契约 **1.3.0**（Result `schemaVersion: "1"`）与单一运行时。

## 1. 安全边界

### 触发、模型与路径边界

- 只有用户显式输入 `/step-worker` 后才允许调用 `stepfun_*`；`PreToolUse` 门禁覆盖直接工具与 `call_mcp_tool` 懒加载路径。行内代码、代码块、引用示例和否定句不算触发；`full` 额外请求一次性宿主确认。门禁不是 OS 沙箱。
- Gemini 从 `STEPFUN_ALLOWED_MODELS` 选择基础模型，并设置 canonical `effort`；`thinking` / `STEPFUN_DEFAULT_THINKING` 仅为兼容别名。
- 委派 `cwd` 必须是当前平台的绝对目录（Windows 支持盘符与 UNC），并经 `realpath` 解析后位于 `STEPFUN_ALLOWED_ROOTS` 内。
- 白名单按路径段比较；`/allowed-evil` 不属于 `/allowed`。符号链接逃逸会被拒绝。
- CLI 使用参数数组启动，`shell: false`，`stdio: ["ignore", "pipe", "pipe"]`，提示词位于 `--` 之后，不做 shell 拼接。`--` 只终止选项解析，不能阻止 Step CLI 展开 `@file`；以 `@` 开头的提示词在启动前返回 `INVALID_ARGUMENT`。请改用“审查 `src/server.mjs`”等任务描述。
- 未配置白名单时委派失败，不隐式放开当前目录。
- 写权限 profile（`workspace-write`、`full`）在路径存在包含关系（同目录或父子目录）时自动串行加锁。

### Settings Sidecar 与配置摘要

- Sidecar 在受信任的 loopback `Host`（`127.0.0.1`、`localhost`、`*.localhost`、`[::1]`）上提供 `/ui.html` 并注入 boot token；`/api/*` 始终使用恒定时间比对（`timingSafeEqual`）校验 `X-Sidecar-Token`（优先使用宿主注入令牌，宿主未注入时自动生成进程级随机 session token）。`OPTIONS` 预检在鉴权前处理。未授权响应不会包含真实 token。
- Sidecar 允许任意有效端口的 loopback Host/Origin（`http:`/`https:`）与桌面 Webview Origin（`vscode-webview:`、`app:`、`antigravity:`、`file:`），拒绝外部域名与 `Origin: null`，不使用通配符 CORS；boot 数据经过脚本转义并禁止 Referer 泄漏。
- Sidecar 与 Hook 共用状态目录和跨进程设置锁，仅原子替换共享 `settings.json`，不回写安装目录。新文件默认 `0600`，已有文件保留权限。自动信任保留已有工作区，不覆盖损坏或类型错误的设置文件。私有存储模式不提供 MCP 热更新。
- Sidecar 最多同时运行 4 个认证检查，超出返回 HTTP 429；请求断开或 Sidecar 关闭时取消对应检查。
- `manage-plugin` 的安装、升级和状态摘要仅输出公开配置白名单，自定义或凭据类环境变量不会进入摘要。

### Profile 与审批

| Profile | CLI 工具策略 | 审批要求 | 重试资格 |
| --- | --- | --- | --- |
| `read-only`（默认） | `read,grep,find,ls` | `deny` 或 `allow` | 符合条件时可重试 |
| `workspace-write` | 增加 `edit,write` | `deny` 或 `allow` | 从不重试 |
| `full` | 再增加 `bash,powershell` | 必须显式 `allow` | 从不重试 |

`read-only` 不是 OS 沙箱；Desktop 终端沙箱不自动覆盖 MCP 派生的 `step` 子进程。`full` 只使用预先允许的工作区；请先在面板中添加目录，再确认委派。仅在隔离环境中验证 `full`。

### 数据与凭据

- MCP 与 Sidecar 共用 status 严格字段白名单（`authenticated`、`loggedIn`、`isAuthenticated`、`provider`、`authType`、`status`，以及配置模型白名单时的只读 `allowedModels`、`defaultModel` 和具体配置时的 `defaultEffort` — 为 `auto` 时省略）；未知账号、邮箱、令牌、`reason` 和未来字段直接丢弃。只有明确 ready 状态或认证布尔值为 true 才能显示已认证，负向信号优先于包装层内的 ready。
- `status: "not_ready"`、已知未登录状态或认证原因映射为 `AUTH_REQUIRED`；status 不刷新凭据，也不证明模型、额度或计费通道可用。
- 真实 Step Code JSONL 以 `agent_settled` 或非重试 `agent_end` 收尾；流式解析实时折叠中间 `thinking` / `toolCall` / `tool_execution_*` 事件并只提取最终 assistant 文本，避免大工具输出触发误杀。通用终态 `error` / `failed` 返回失败，明确认证失败映射为 `AUTH_REQUIRED`。
- 委派失败时，仅对受控 stderr 尾部做固定枚举分类（如 `auth_required` 映射为 `AUTH_REQUIRED`，`rate_limited` / `model_not_found` / `network_error` 写入脱敏 `details.hint`），绝不把原始 stderr 文本放入 Result 或日志。
- 日志同时写入 MCP 进程 `stderr` 与 `${PLUGIN_DATA}/logs/step-worker.log`（达到 2 MiB 自动轮转为 `.1`，可在 **Step Worker Settings** 面板高级选项中查看路径并一键清理）；只保留 requestId、tool、错误码、耗时、attempts、退出码和截断标志，绝不记录提示词、完整 stdout/stderr、路径或账号信息。
- 进度通知（`notifications/progress`）仅发送脱敏后的阶段提示、安全事件名或运行秒数，绝不含提示词、文件路径或 CLI 响应文本。
- 子进程环境剥离所有匹配 `TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_KEY|PRIVATE_KEY` 的变量，并保留 XDG、代理、TLS 证书与非敏感 Step 配置变量。
- 不把 token、API key、密码或认证文件内容放入插件配置、示例、issue 或日志。

## 2. 硬性限制与性能门槛

### 契约/实现硬限制

| 项目 | 限制 |
| --- | --- |
| Node.js | 24+ |
| prompt | 1–32000 个字符，不能全为空白、含 NUL 或以 `@` 开头 |
| timeoutMs | 1000–600000，且不超过 `STEPFUN_MAX_TIMEOUT_MS` |
| 默认超时 | 120000ms（涵盖队列等待与 CLI 执行总时长） |
| 最大并发委派数 | `STEPFUN_MAX_CONCURRENCY` 默认 `2`，合法范围 `1..20`，超出按 FIFO 排队；`stepfun_status` 绕过 |
| 重叠路径写锁 | `workspace-write` / `full` 对同目录或父子目录的 canonical 路径串行 |
| 单连接活动请求上限 | `stepfun_delegate` 最多 20 个并发；`stepfun_status` 独立预留最多 4 个并发不受饱和阻断 |
| stdout 默认上限 | 1048576 字节（流式 Step JSONL 针对折叠后的终态与最新 assistant 消息生效）；可配置范围 1–67108864 |
| Step 原始事件流上限 | `STEPFUN_MAX_RAW_STREAM_BYTES` 默认 67108864 字节，不小于 `STEPFUN_MAX_OUTPUT_BYTES`，最大 1073741824；即使中间事件被折叠也计入 |
| stderr 默认上限 | 65536 字节；可配置范围 1–16777216 |
| MCP stdout 排队上限 | 4 MiB；客户端持续不读取时关闭连接并取消活动调用，避免内存无限增长 |
| 背压期间延后请求 | 默认最多 1 MiB；满额时仍优先接收单条或纯批次取消和 EOF，不启动已取消的延后请求 |
| 未完成 MCP 批次 | 默认最多 20 个；纯取消批次不占用配额 |
| 终止升级 | SIGTERM 后 2000ms 仍未退出则 SIGKILL |
| 自动重试 | 默认关闭；启用后最多 2 次，且仅限明确启动前 EAGAIN/ENOMEM；所有尝试共享请求绝对 deadline |
| 配置热更新 | 每个请求固定 config/childEnv 快照；更新只影响后续新请求，排队任务不混用新旧配置 |

这些是接受/拒绝边界，不是性能实测值。调高并发上限或输出上限会增加本机 CPU/内存压力，应按硬件与任务需要设置。

### 建议验收门槛（非契约、非当前实测）

在相同机器、Node/CLI 版本和 fake 场景下记录至少 20 次样本，并报告 p50/p95、峰值内存和失败率：

- fake status：p95 额外开销不超过 500ms。
- fake 短委派：p95 额外开销不超过 1000ms。
- 取消：通知后 3 秒内返回 `CANCELLED`；POSIX 无残留后代进程。
- EOF：活动操作清理后退出，不出现迟到响应或未处理 rejection。
- 内存：输出接近配置上限时不发生 OOM；生产默认上限下无异常增长。

真实模型耗时、账号额度与计费必须单独测量，不能用来证明插件性能或 Gemini 节省比例。

## 3. 错误码

| 错误码 | 含义与首要处理 |
| --- | --- |
| `INVALID_ARGUMENT` | 参数空白、类型/范围错误、未知字段、非法 effort/thinking、模型不在白名单或 full 缺少 allow；修正请求 |
| `CONFIG_ERROR` | 环境变量或设置文件非法（含 `STEPFUN_MAX_CONCURRENCY`、`STEPFUN_DEFAULT_EFFORT`/`STEPFUN_DEFAULT_THINKING` 冲突）、白名单根目录无效或默认超时超过上限；修正配置 |
| `PATH_NOT_ALLOWED` | 未配置白名单、目录不存在或不在白名单；检查 realpath |
| `CLI_NOT_FOUND` | 找不到 `step`；检查安装路径或显式配置绝对 `STEPFUN_STEP_BIN` |
| `CLI_START_FAILED` | CLI 未能启动；查看 `details.causeCode`，不要盲目重试 |
| `CLI_EXIT_NONZERO` | CLI 已启动但失败；检查本机 CLI，不泄漏原始 stderr |
| `TIMEOUT` | 超过 deadline（含队列排队超时）；缩小任务、降低并发或调整受控超时，不自动重试 |
| `CANCELLED` | 客户端取消或 EOF；视为正常终止 |
| `OUTPUT_LIMIT_EXCEEDED` | stdout 超限；缩小输出或调整上限 |
| `PROTOCOL_PARSE_ERROR` | CLI 输出未知/歧义或未完成；核对 CLI JSON 协议输出 |
| `AUTH_REQUIRED` | 需要登录；在真实终端运行 `step login`，不把凭据发给插件 |
| `AUTH_CHECK_FAILED` | 认证检查失败；检查 CLI/提供方状态 |
| `INTERNAL_ERROR` | 未预期内部错误；记录安全 requestId 并报告 |

`error.retryable` 是服务端对具体失败的标记。当前只有明确启动前 `EAGAIN`/`ENOMEM` 的 `CLI_START_FAILED` 可能为 true；即使如此，写操作和 full 也不会重试。

## 4. 降级与重试

- stderr 超限但 stdout 仍可解析：返回 `status: "degraded"`，`truncated: true`，`degradedReason: "stderr_truncated"`，`isError: false`。
- stdout 超限：终止并返回 `OUTPUT_LIMIT_EXCEEDED`，不是 degraded。
- 默认 `STEPFUN_ENABLE_RETRY=false`。只有精确值 `true` 启用。
- 仅 status/read-only 可在明确启动前 `EAGAIN` 或 `ENOMEM` 后尝试第二次。
- 已启动进程的失败、超时、取消、输出超限、协议错误、认证失败，以及 workspace-write/full 均不重试。
- 重试耗尽返回最终 `CLI_START_FAILED`，`meta.attempts` 记录实际尝试次数。

## 5. 排障速查

| 现象 | 检查 |
| --- | --- |
| Desktop 中找不到 node/step | 用 `command -v` 获取绝对路径，写入 MCP command 或 `STEPFUN_STEP_BIN`，完全重启 Desktop |
| export 不生效 | GUI 进程可能不继承 shell；检查当前清单加载的启动配置及共享设置覆盖值。使用全局 **Step Worker Settings** 面板保存后下一次调用生效；手动改 JSON 后完全重启 Desktop |
| 并发数调整未生效 | 检查 `STEPFUN_MAX_CONCURRENCY` 是否在 `1..20` 内；通过 **Step Worker Settings** 面板保存会在下一次调用生效，手动改 JSON 需完全重启 Desktop |
| delegate 返回 PATH_NOT_ALLOWED | `cwd` 是否绝对、存在、realpath 后仍在白名单内；新项目首次只读或工作区写入默认自动加入（`STEPFUN_AUTO_ALLOW_WORKSPACE=true`）；`full` 需预先在 **Step Worker Settings** 面板添加 |
| 设置面板提示私有存储 | 检查 `${PLUGIN_DATA}` 是否展开、`STEPFUN_STATE_DIR` 是否指向 MCP 和 Sidecar 共享的目录；不要将插件安装目录用作数据目录 |
| 返回 CLI_NOT_FOUND | 可执行文件路径、权限、Desktop 用户 PATH（自动探测 POSIX 与 Windows 常见安装路径，仍找不到可设 `STEPFUN_STEP_BIN`） |
| 返回 AUTH_REQUIRED | 在真实终端运行 `step login` 后重试 status；不要粘贴认证输出 |
| status 成功但模型调用失败 | status 只证明 CLI 可报告状态，不证明模型、额度或计费通道可用 |
| effort 未按预期生效 | 检查显式 `effort`、模型合法后缀、`STEPFUN_DEFAULT_EFFORT` 的优先级；仅后缀时不传 `--thinking` |
| 模型被拒绝 | 检查 `STEPFUN_ALLOWED_MODELS`；白名单只接受基础模型名，不含 `:effort` 后缀 |
| CONFIG_ERROR 且 attempts 为 0 | 检查 `STEPFUN_MAX_CONCURRENCY`、`STEPFUN_DEFAULT_EFFORT`/`STEPFUN_DEFAULT_THINKING` 及默认模型格式 |
| 返回 PROTOCOL_PARSE_ERROR | 核对 CLI JSON/JSONL 事件流输出；保存脱敏后的形状，不保存原始敏感输出 |
| TIMEOUT/CANCELLED 后仍有进程 | POSIX 检查进程组；Windows 需要 Job Object 或外部监督器 |
| 工具名与文档不同 | 记录 Desktop 实际命名空间；逻辑名仍是两个冻结工具名 |
| 示例无法执行 | 确认 Node 24+、当前目录、fake-step 执行权限；运行 `node examples/check.mjs` |

## 6. 未验证边界

- v0.1.2 在 Antigravity Desktop 中的 Sidecar 鉴权、共享状态、斜杠门禁与宿主审批交互（含 macOS / Windows）。v0.1.1 的 Linux Desktop 实测不代替本次验收。
- 隔离环境下的 `full` profile 真实执行。
- Windows 子进程树彻底清理。
- 真实账号下的实际额度、计费来源和任何节省比例。
