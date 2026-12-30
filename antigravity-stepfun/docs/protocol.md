# MCP stdio 协议示例

## 1. 传输与消息边界

- JSON-RPC 2.0 over stdio。
- 每条消息是一行 JSON，以 `\n` 分隔；不要输出多行 pretty JSON。
- stdout 只放协议消息，日志放 stderr。
- 请求使用字符串或数字 `id`；活动请求与取消按原始类型和值匹配，数字 `7` 与字符串 `"7"` 可同时存在。通知没有 `id`，不得期待响应。
- 统一 Result 内的 `requestId` 始终是请求 `id` 的字符串形式。

调用前置：用户必须显式输入 `/step-worker`；`stepfun_delegate` 受 `STEPFUN_MAX_CONCURRENCY`（默认 `2`，范围 `1..20`）FIFO 调度，写权限 profile 对重叠 canonical 路径加锁，`stepfun_status` 绕过 delegate 队列。Desktop 原生清单使用 `mcp_config.json`；声明 Agent Plugins 的可移植清单使用 `mcp.json`。两者启动同一 `src/server.mjs`。

完整静态会话见 `../examples/protocol/mcp-session.jsonl`。其中路径是占位示例，实际调用必须改为允许根目录内的绝对路径；fixture 的 `tools/list` 必须与 `../contracts/index.mjs` 的 `TOOLS` 深相等，delegate 示例使用 canonical `effort`。

## 2. 握手

请求：

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"example-client","version":"0.0.0"}}}
```

响应：

```json
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{"listChanged":false}},"serverInfo":{"name":"antigravity-stepfun","version":"0.1.2"}}}
```

随后发送初始化通知：

```json
{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}
```

支持的版本为 `2024-11-05`、`2025-03-26`、`2025-06-18`。缺失或不支持的请求版本返回首选版本 `2025-06-18`。`ping` 返回空结果对象。

仅协商到 `2025-03-26` 且收到单独的 `notifications/initialized` 后支持 [JSON-RPC 批处理](https://modelcontextprotocol.io/specification/2025-03-26/basic#batching)。例如发送 `[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","method":"notifications/initialized"}]` 只返回一项 ping 结果。非空批次的响应合并为一行数组，纯通知批次无响应；进度通知仍独立发送。空数组、嵌套批次、握手前或错误版本的批次按无效请求处理。`initialize` 只能单独发送。`2025-06-18` 已移除批处理支持。

## 3. 工具发现

```json
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
```

响应中的 `result.tools` 必须与 `../contracts/index.mjs` 导出的 `TOOLS` **深相等**，包括工具顺序、描述和完整 inputSchema。静态检查会对该 fixture 执行 `deepEqual`，本文不重复维护第二份定义。

## 4. status 调用

请求：

```json
{"jsonrpc":"2.0","id":"status-1","method":"tools/call","params":{"name":"stepfun_status","arguments":{}}}
```

成功响应：

```json
{
  "jsonrpc": "2.0",
  "id": "status-1",
  "result": {
    "content": [{"type": "text", "text": "{\"schemaVersion\":\"1\",\"tool\":\"stepfun_status\",\"requestId\":\"status-1\",\"status\":\"ok\",\"result\":{\"status\":\"ready\",\"provider\":\"step\",\"authType\":\"oauth\"},\"error\":null,\"meta\":{\"durationMs\":1,\"attempts\":1,\"exitCode\":0,\"truncated\":false,\"degradedReason\":null}}"}],
    "structuredContent": {
      "schemaVersion": "1",
      "tool": "stepfun_status",
      "requestId": "status-1",
      "status": "ok",
      "result": {"status": "ready", "provider": "step", "authType": "oauth"},
      "error": null,
      "meta": {"durationMs": 1, "attempts": 1, "exitCode": 0, "truncated": false, "degradedReason": null}
    },
    "isError": false
  }
}
```

`stepfun_status` 只接受空对象。结果最多包含 `authenticated`、`loggedIn`、`isAuthenticated`、`provider`、`authType`、`status`（以及配置了 `STEPFUN_ALLOWED_MODELS` 时的只读配置字段 `allowedModels`、`defaultModel`；当 `STEPFUN_DEFAULT_EFFORT` 配置了具体枚举值 `off..max` 时还会附带 `defaultEffort`，为 `auto` 时省略），且类型必须匹配契约 `1.3.0`。当底层 CLI 返回未登录或过期状态（例如 `{"status":"not_ready","reason":"credentials_not_configured"}`）时，映射为 `AUTH_REQUIRED`；`reason`、账号、邮箱、令牌及未知字段一律丢弃。status 不刷新凭据，也不证明真实模型、额度或计费通道可用。

`not_ready` 的工具错误示例（注意 Result 中没有 `reason`）：

```json
{
  "schemaVersion": "1",
  "tool": "stepfun_status",
  "requestId": "status-not-ready",
  "status": "error",
  "result": null,
  "error": {
    "code": "AUTH_REQUIRED",
    "message": "StepFun authentication is required.",
    "retryable": false
  },
  "meta": {"durationMs": 1, "attempts": 1, "exitCode": 1, "truncated": false, "degradedReason": null}
}
```

## 5. delegate 调用与进度通知

请求：

```json
{"jsonrpc":"2.0","id":"delegate-1","method":"tools/call","params":{"name":"stepfun_delegate","arguments":{"prompt":"Return a deterministic example response.","cwd":"/absolute/allowed/project","model":"example-model","effort":"off","profile":"read-only","approvalMode":"deny","timeoutMs":120000},"_meta":{"progressToken":"prog-1"}}}
```

若请求携带合法 `_meta.progressToken`（字符串或有限数字），服务端会发送脱敏后的 MCP 进度通知（不含提示词、路径或 CLI 响应文本）：

```json
{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"prog-1","progress":1,"message":"started"}}
```

响应使用与 status 相同的 MCP 工具信封，但统一 Result 为：

```json
{
  "schemaVersion": "1",
  "tool": "stepfun_delegate",
  "requestId": "delegate-1",
  "status": "ok",
  "result": {"text": "fake delegate response"},
  "error": null,
  "meta": {
    "durationMs": 2,
    "attempts": 1,
    "exitCode": 0,
    "truncated": false,
    "degradedReason": null
  }
}
```

`content[0].text` 必须是同一个 Result 的 JSON 字符串。消费者可优先读取 `structuredContent`，但应验证两种表示一致。

`effort`（兼容别名 `thinking`）可选枚举为 `off | minimal | low | medium | high | xhigh | max`，无 schema default。当配置 `STEPFUN_DEFAULT_EFFORT=auto` 时，`tools/list` 会在描述中提示 `mode: auto` 以由 Gemini 按复杂度动态指定 `effort`；否则选择顺序为显式 `effort`/`thinking` > 选中模型合法 `:level` 后缀 > 具体 `STEPFUN_DEFAULT_EFFORT`/`STEPFUN_DEFAULT_THINKING` > CLI 默认。显式参数覆盖后缀时传 `--model <base> --thinking <value>`；仅后缀时传 `--model model:high` 且不传 `--thinking`；未知后缀保持原样。若配置了 `STEPFUN_ALLOWED_MODELS`，则选中模型的基础名称必须在白名单内，且 `tools/list` 会在 `model.description` 中简洁列出允许的模型。空基础模型的 `:high` 按来源返回 `INVALID_ARGUMENT`/`CONFIG_ERROR`，非法 env 始终为 `CONFIG_ERROR` 且 `attempts: 0`。status 不使用这些参数。

### CLI stdout 接受形式

插件可接受：

- 单个 JSON 对象，例如 `{"text":"done"}`。
- 含单个终态事件（`final` / `result` / `complete` / `completed` / `done` / `error` / `failed`）的 JSONL。
- Step Code CLI 真实 JSONL 事件流（以 `agent_settled` 或 `agent_end` 且 `willRetry !== true` 结束，从最后一个包含可提取文本的 assistant `message_end` 中提取并拼接文本块，跳过 `thinking` / `toolCall` / `toolResult` 结构块）。

多个终态事件、未完成事件流、空输出、非 JSON 输出或缺少可提取文本会产生 `PROTOCOL_PARSE_ERROR`。

## 6. 工具错误与 JSON-RPC 错误

工具参数、路径、CLI 或解析错误是**工具结果**：JSON-RPC 本身成功，`result.isError = true`，统一 Result 的 `status = "error"`。

```json
{
  "schemaVersion": "1",
  "tool": "stepfun_delegate",
  "requestId": "bad-1",
  "status": "error",
  "result": null,
  "error": {
    "code": "INVALID_ARGUMENT",
    "message": "prompt must contain a non-whitespace character.",
    "retryable": false
  },
  "meta": {"durationMs": 0, "attempts": 0, "exitCode": null, "truncated": false, "degradedReason": null}
}
```

JSON-RPC 层错误用于无效请求、未知方法、重复活动 ID、超过活跃请求上限（`stepfun_delegate` 为 `20`，`stepfun_status` 独立预留 `4`）或服务器内部错误：

```json
{"jsonrpc":"2.0","id":99,"error":{"code":-32601,"message":"Method not found."}}
```

常见 JSON-RPC 错误码：`-32700` parse error、`-32600` invalid request、`-32601` method not found、`-32602` invalid params、`-32603` internal error。不要把它们与契约中的 13 个工具错误码混用。

## 7. 取消与关闭

取消是通知，`requestId` 必须匹配活动 `tools/call` 的 `id` 及其类型。接收方不得取消 `initialize`；SDK 初始化超时或关闭时会清理本地请求，而不发送取消通知：

```json
{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"delegate-2"}}
```

无论任务正在运行还是处于并发队列/写锁等待中，被取消的调用都会返回统一错误 Result，错误码为 `CANCELLED`，`isError: true`（若尚未启动 CLI 则 `meta.attempts: 0`）。取消通知本身没有响应。

关闭 stdin/EOF 会取消所有活动及排队操作、等待子进程清理并退出；关闭后不会发送迟到响应。POSIX 上信号发送到独立进程组；Windows 只保证直接子进程，后代清理尚未验证。
