# 服务端与 SDK 用法

本文对齐公共契约 **1.3.0**（Result `schemaVersion: "1"`）与单一运行时。Desktop 原生清单使用 `mcp_config.json`；声明 Agent Plugins 的可移植清单使用 `mcp.json`。两者启动同一 `src/server.mjs`。

## 1. 服务端启动与生命周期

直接启动：

```sh
node src/server.mjs
```

安装后也可使用包内可执行入口 `agy-stepfun-mcp`。服务端从 stdin 读取逐行 JSON-RPC，向 stdout 写协议消息，同时向 `stderr` 与 `${PLUGIN_DATA}/logs/step-worker.log`（当配置 `STEPFUN_LOG_DIR` 时，达 2 MiB 自动轮转）写安全 JSON 日志，并从 `STEPFUN_STATE_DIR/settings.json` 热加载界面配置。

生命周期规则：

- 用户显式输入 `/step-worker` 后才允许调用 `stepfun_*`；宿主门禁覆盖直接工具与 `call_mcp_tool` 懒加载路径，并在新项目首次调用时按 `STEPFUN_AUTO_ALLOW_WORKSPACE` 自动放行工作区。
- Gemini 从 `STEPFUN_ALLOWED_MODELS` 选择 `model`，并按 `effort` 策略设置推理强度（`STEPFUN_DEFAULT_EFFORT=auto` 时由 Gemini 决定；`thinking` / `STEPFUN_DEFAULT_THINKING` 仅为兼容别名）。
- `initialize`、`notifications/initialized`、`ping`、`tools/list` 和 `tools/call` 由 MCP 客户端驱动。
- 同一类型、相同值的 `id` 不可复用于活动 `tools/call`，否则返回 `-32600` 并保留原活动请求。数字 `7` 和字符串 `"7"` 可并存；[批处理](protocol.md#2-握手)仅用于协商到 `2025-03-26` 的客户端，SDK 仍逐条发送。
- `stepfun_delegate` 受 `STEPFUN_MAX_CONCURRENCY`（默认 `2`，范围 `1..20`）控制，超出上限的请求进入 FIFO 队列；`stepfun_status` 不受并发限制阻塞并享有独立活跃请求上限（4）。
- 写权限 profile（`workspace-write`、`full`）在 canonical 路径存在包含关系（同目录或父子目录）时自动串行；锁与并发槽在成功、失败、取消或超时后释放。
- 超时、取消、stdout 超限和 stdin EOF 都进入统一终止流程；子进程以 `stdio: ["ignore", "pipe", "pipe"]` 启动，不会因等待 stdin EOF 而挂起。
- 每次工具调用固定配置与子进程环境快照；热更新只影响后续请求，排队任务不会混用新旧模型、命令或环境。
- POSIX：`SIGTERM`，2 秒后必要时 `SIGKILL`，目标是独立进程组。
- Windows：只保证直接子进程信号；后代进程清理未验证。
- EOF 后不发送迟到响应，关闭幂等。
- delegate 接受单 JSON 对象、无歧义 JSONL，以及以 `agent_settled` 或非重试 `agent_end` 收尾的真实 Step Code JSONL；只提取最终 assistant 文本。终止错误优先于旧文本，只有后续成功文本才能覆盖通用中间错误。
- stdout 背压期间继续接收取消与 EOF；普通请求最多延后 1 MiB，超出时关闭连接并取消活动调用。
- `stepfun_status` 只接受 `{}`，`not_ready` 映射为 `AUTH_REQUIRED`，结果只含安全白名单字段，不公开 `reason`、账号或凭据。

服务端不会安装 `step`、刷新凭据或持久化提示词。真实委派前必须由使用者配置并认证本机 CLI。

## 2. 零依赖 SDK

发布版零依赖 SDK 位于 [`../sdk/index.mjs`](../sdk/index.mjs)（包根导出 `.`），`../examples/sdk/client.mjs` 为示例客户端。无需 `npm install`。

主要 API（`sdk/index.mjs`）：

| 符号 / 方法 | 用途 |
| --- | --- |
| `connect(options?)` | 启动进程、initialize、发送 initialized 通知并返回已连接的 `McpClient` |
| `listTools()` | 返回 `tools/list` 工具数组并通过契约校验 |
| `delegate(args, options?)` | 调用 `stepfun_delegate`，返回 `PendingCall`（await 得统一 Result） |
| `status(options?)` | 调用 `stepfun_status`，返回 `PendingCall` |
| `cancel(requestId, reason?)` | 发送 `notifications/cancelled` |
| `close()` | 结束 stdin、等待退出，必要时终止进程 |

`PendingCall` 暴露 `requestId`、`promise` 和 `cancel(reason?)`，可直接 `await`。

SDK 的 stdin 写入使用有界 FIFO 队列并响应背压；队列满时返回 `TRANSPORT_ERROR`（`details.reason: "WRITE_QUEUE_FULL"`）。已完成与已过期请求 ID 各保留最近 1024 个，用于窗口内的重复/迟到响应检测。`close()` 会按序取消待处理工具调用（不对 `initialize` 发送取消通知），再通过既有 SIGTERM/SIGKILL 机制有界退出。

## 3. 完整 fake CLI 示例

以下示例不会调用真实模型：

```sh
node sdk/examples/usage.mjs
node examples/sdk/demo.mjs
```

`sdk/examples/usage.mjs` 与 `examples/sdk/demo.mjs` 依次执行 connect、listTools、status、delegate、cancel、close，并断言 fake 响应形状。SDK 的 TypeScript 类型从契约再导出 canonical `EffortLevel`；`ThinkingLevel` 仅作为兼容别名类型。

## 4. 取消示例

```js
const pending = client.delegate({
  prompt: "Wait until cancelled.",
  cwd: "/absolute/allowed/project",
  profile: "read-only",
  approvalMode: "deny",
  timeoutMs: 120000
}, { timeoutMs: 130000 });

// 在确认任务已经启动后取消；生产代码应使用明确的启动信号。
pending.cancel("user cancelled");
const result = await pending;
if (result.error?.code !== "CANCELLED") throw new Error("Unexpected cancellation result");
```

取消是通知，不返回独立 JSON-RPC 响应。无论任务正在运行还是处于队列等待中，被取消的 `tools/call` 都返回 `CANCELLED` 工具错误。若调用已经完成，再发送取消不会改变已完成结果。

## 5. 错误处理

SDK 将传输/JSON-RPC 失败表示为 `McpClientError`；工具业务错误仍是成功 JSON-RPC 响应中的统一 Result：

```js
import { McpClientError } from "antigravity-stepfun";

try {
  const result = await client.status();
  if (result.status === "error") {
    console.error(result.error.code, result.error.retryable);
  }
} catch (error) {
  if (error instanceof McpClientError) {
    console.error(error.code); // CLIENT_CLOSED、TRANSPORT_ERROR、PROTOCOL_ERROR 等
  } else {
    throw error;
  }
}
```

不要只捕获 JSON-RPC 异常；`isError: true` 不会让 SDK 自动 reject。`stepfun_status` 的 `AUTH_REQUIRED` 也是工具 Result，不保证表现为传输异常；调用方应检查 `result.error.code`。

## 6. 重试与关闭建议

- 默认不在 SDK 中自动重试。
- 服务端仅在 `STEPFUN_ENABLE_RETRY=true` 时，对 status/read-only 的明确启动前 `EAGAIN` 或 `ENOMEM` 做最多第二次尝试；重试共享同一绝对 deadline，不会重置完整超时。
- 只有 `error.retryable=true` 才可考虑客户端侧重试，并仍应使用幂等/只读操作。
- 写操作、full、已启动进程失败、超时、取消、输出超限、协议错误和认证错误不得盲目重试。
- `close()` 应放在 `finally` 中。若仍有活动请求，先取消并等待结果，再关闭，便于获得明确的 `CANCELLED`。

## 7. 安全使用边界

`read-only` 只是 CLI 工具 allowlist，不是 OS 沙箱。`workspace-write` 和 `full` 可能修改工作区或执行命令；`full` 必须显式传 `approvalMode: "allow"`。Desktop 宿主审批、终端沙箱与插件 profile 是不同边界，不能互相假定。
