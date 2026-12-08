# 契约与黑盒对照

## 1. contracts 是唯一事实来源

公共契约当前版本为 **1.3.0**，统一 Result 的 `schemaVersion` 为 `"1"`。当 README、示例或本文出现歧义时，按以下优先级处理：

1. `../contracts/FREEZE.md` 与 `../contracts/schema/*.json`
2. `../contracts/index.mjs` 和 `../contracts/index.d.ts`
3. `../contracts/generated/types.d.ts`
4. 唯一运行时 `../src/` 与测试
5. 本文与其他 README

Schema 定义可接受的数据形状；运行时常量定义版本、工具顺序、错误码集合和协议常量；生成类型只反映 schema，不应手工修改。示例可以展示契约，但不能新增错误码、工具名、结果字段或协议版本。

契约变更必须在同一变更中更新 schema、运行时常量、生成类型和契约测试，同时通过：

```sh
npm run check:contracts
npm run test:contracts
npm test
```

### 冻结要点

- 工具顺序：`stepfun_delegate`、`stepfun_status`；描述与 inputSchema 以 `../contracts/index.mjs` 的 `TOOLS` 为准。
- MCP 传输：stdio，逐行 JSON-RPC 2.0；协议版本为 `2024-11-05`、`2025-03-26`、`2025-06-18`，默认 `2025-06-18`。
- 统一结果：`schemaVersion: "1"`，`requestId` 为字符串，状态为 `ok | degraded | error`；错误码恰好 13 个。
- canonical 推理强度参数是 `effort`，canonical 环境变量是 `STEPFUN_DEFAULT_EFFORT`；`thinking` / `STEPFUN_DEFAULT_THINKING` 仅为兼容别名。
- `effort` 枚举为 `off | minimal | low | medium | high | xhigh | max`，无 schema default。`STEPFUN_DEFAULT_EFFORT=auto` 时由 Gemini 在调用侧按任务复杂度决定；否则优先级为：显式 `effort`/`thinking` > 选中模型的合法 `:level` 后缀 > 具体 `STEPFUN_DEFAULT_EFFORT`/`STEPFUN_DEFAULT_THINKING` > CLI 默认。
- 仅使用合法后缀时保留 `--model model:high`，不传 `--thinking`；显式 effort 覆盖后缀时拆为 `--model <base> --thinking <value>`。
- 配置 `STEPFUN_ALLOWED_MODELS` 后，请求模型去掉合法后缀后必须在白名单内；未配置默认模型时取白名单第一项。
- `stepfun_delegate` 受 `STEPFUN_MAX_CONCURRENCY` 控制（默认 `2`，范围 `1..20`），超出 FIFO 排队；`stepfun_status` 绕过且享有独立活跃上限（4）。写权限 profile 对重叠 canonical 路径加锁。
- `stepfun_status` 只接受 `{}`，固定执行 `step auth check --provider step --json --no-refresh`，不受 model/effort 配置选择影响。
- status 成功结果只允许 `authenticated`、`loggedIn`、`isAuthenticated`、`provider`、`authType`、`status`，以及配置白名单时的只读 `allowedModels`、`defaultModel`、`defaultEffort`（仅当配置了具体级别 `off..max` 时返回，`auto` 时省略以保持契约兼容）。
- `status: "not_ready"`、已知未登录状态或认证原因映射为 `AUTH_REQUIRED`；`reason`、账号、邮箱、令牌和未知字段不进入 Result。
- 真实 Step Code JSONL 以 `agent_settled` 或 `agent_end` 且 `willRetry !== true` 结束，从最后一个含可提取文本的 assistant `message_end` 提取文本，跳过 thinking/tool 结构块。

## 2. 单一运行时黑盒探针

仓库以 `../src/` 作为单一运行时入口，黑盒探针脚本位于 `examples/ab/probe.mjs`。

探针只通过 MCP stdio 和 `examples/fake-step.mjs` 观察外部行为：

- 使用固定握手、参数、环境变量、fake 输出和断言，不调用真实模型，不传入凭据。
- 验证协议版本、工具顺序/描述/schema、统一 Result、错误码、attempts、降级原因、canonical effort、模型白名单、argv 顺序和取消行为。
- 对 `durationMs`、进程号、临时目录等易变量做归一化；不得忽略契约字段。

运行黑盒探针：

```sh
node examples/ab/probe.mjs .
```

## 3. 黑盒用例矩阵

| 用例组 | 输入/故障 | 契约预期 |
| --- | --- | --- |
| initialize / tools-list | 固定握手与空参数 | 默认协议版本；两个工具的顺序、描述和完整 inputSchema 与 `TOOLS` 一致 |
| status-ok / status-not-ready / status-check-failed | ready、`not_ready` + reason、非零无已知状态 | 安全白名单；`AUTH_REQUIRED` 且不泄漏 reason；`AUTH_CHECK_FAILED` |
| delegate-json / delegate-jsonl / delegate-step-jsonl | 单对象、通用 JSONL、真实 Step 事件流 | `ok`；只提取最终 assistant 文本，跳过 thinking/tool 块 |
| invalid-argument / path-not-allowed | 空白 prompt、白名单外 cwd | 启动前失败，`attempts: 0` |
| unknown-output / nonzero | 非 JSON、退出码 7 | `PROTOCOL_PARSE_ERROR`；`CLI_EXIT_NONZERO` |
| timeout / cancel | 1000ms 超时、活动取消 | `TIMEOUT` / `CANCELLED`，无迟到响应 |
| output-limit / stderr-limit | stdout 超限、stderr 超限但 stdout 有效 | `OUTPUT_LIMIT_EXCEEDED`；`degraded` + `stderr_truncated` |
| effort-off … effort-max | 七个合法枚举分别显式传入 | `--model model-x --thinking <level> --` |
| thinking-alias / thinking-conflict | 别名 high、effort 与 thinking 冲突 | 别名兼容；冲突为 `INVALID_ARGUMENT` |
| effort-invalid / effort-env-invalid | 非法显式值、非法 `STEPFUN_DEFAULT_EFFORT` | `INVALID_ARGUMENT` / `CONFIG_ERROR`，`attempts: 0` |
| effort-suffix-over-env / default-model-suffix | 合法模型后缀优先于 env | 保留完整 `--model model-x:high`，不传 `--thinking` |
| effort-explicit-over-suffix | 显式 effort 覆盖合法后缀 | 拆为基础模型并传 `--thinking <value>` |
| effort-env-default / effort-cli-default | canonical env 默认、无默认 | 仅传 `--thinking max`；不传 model/effort 参数 |
| effort-unknown-suffix | 未知模型后缀 + env effort | 模型原样，另传 `--thinking medium` |
| effort-empty-model | 参数或 env 模型为 `:high` | 参数 `INVALID_ARGUMENT`；env `CONFIG_ERROR` |
| model-allowlist / model-not-allowed | 白名单内/外模型 | 白名单内成功；白名单外 `INVALID_ARGUMENT`，不启动 |
| effort-status-unaffected | status + canonical env effort | 固定 status argv，无 `--thinking` |

所有工具响应还必须满足：`content[0].text` 与 `structuredContent` 解析后深相等；`status: "error"` 时 `isError: true`，否则为 `false`。

## 4. 文档与配置一致性边界

- `/step-worker` 门禁、模型白名单、`STEPFUN_AUTO_ALLOW_WORKSPACE`、Sidecar 设置热加载、FIFO 并发、重叠路径写锁与双 MCP 配置（`mcp_config.json` / `mcp.json`）均指向同一 `src/server.mjs`。
- Linux Antigravity Desktop 的 **Step Worker Settings** 面板与 `/step-worker` 门禁以及本机 `step` 的 `read-only` / 临时仓库 `workspace-write` 链路已完成验证；macOS/Windows Desktop UI、隔离 `full` profile、Windows 后代进程清理和实际计费仍需在目标环境单独验收。
