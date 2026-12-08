# antigravity-stepfun 文档

本目录描述已冻结的公共契约、Desktop 部署、MCP stdio 联调、模型白名单、并发/写锁、安全边界与验证状态。唯一运行时位于 `../src/`；公共契约的唯一事实来源是 `../contracts/`，当前版本为 **1.3.0**，统一 Result 的 `schemaVersion` 为 `"1"`。

现行约定只有一套：

- 用户显式输入 `/step-worker` 后才允许调用 `stepfun_*`；门禁同时覆盖直接工具与 `call_mcp_tool` 懒加载路径。
- Gemini 从 `STEPFUN_ALLOWED_MODELS` 选择 `model`，并设置 canonical `effort`；`thinking` / `STEPFUN_DEFAULT_THINKING` 仅为兼容别名。
- `stepfun_delegate` 受 `STEPFUN_MAX_CONCURRENCY` 控制，默认并发 `2`、范围 `1..20`、超出 FIFO 排队；`stepfun_status` 绕过该队列并享有独立活跃请求上限（4）。写权限 profile 对同目录或父子目录的重叠 canonical 路径加锁。
- Desktop 原生模式使用 `mcp_config.json`，Agent Plugins Spec 模式使用 `mcp.json`；两者启动同一个 `src/server.mjs`，并内置 **Step Worker Settings** Sidecar 面板（`sidecars/stepfun_settings/`，默认英文、支持 `简体中文` 切换）用于在线热修改允许模型、默认模型、`STEPFUN_DEFAULT_EFFORT=auto`（由 Gemini 决定）、并发数、工作区白名单（默认首次 `/step-worker` 自动放行 `STEPFUN_AUTO_ALLOW_WORKSPACE=true`）与清理脱敏日志。
- 真实 Step Code JSONL 以 `agent_settled` 或非重试 `agent_end` 收尾；认证 `not_ready` 映射为 `AUTH_REQUIRED`，status 只返回安全白名单字段。

| 文档 | 用途 |
| --- | --- |
| [Desktop 安装与配置](desktop-installation.md) | 本地安装、双 MCP 配置、环境变量、模型白名单、并发/写锁与 Desktop UI 验收清单 |
| [契约与黑盒对照](contracts-and-blackbox.md) | 契约优先级、冻结规则与单一运行时黑盒探针矩阵 |
| [服务端与 SDK 用法](server-and-sdk.md) | 服务端生命周期、FIFO 队列、零依赖 SDK、委派/状态/取消/关闭示例 |
| [MCP 协议示例](protocol.md) | JSON-RPC 请求响应、canonical effort、真实 JSONL、status 安全字段、进度与错误分层 |
| [安全、性能与排障](security-performance-troubleshooting.md) | 权限边界、硬限制、建议性能门槛、错误码和降级/重试 |
| [测试与验证边界](testing.md) | 静态检查、fake CLI 测试、`/step-worker` 手动测试指南、真实 CLI 采样与未验证项 |

## 快速开始（不调用真实模型）

要求 Node.js 24+。在 `antigravity-stepfun/` 目录执行：

```sh
node --version
npm run check
npm test
npm run test:integration
node examples/sdk/demo.mjs
node examples/ab/probe.mjs .
```

`examples/sdk/demo.mjs` 和 `examples/ab/probe.mjs` 只启动 fake CLI，不会调用真实模型。协议静态样例位于 `examples/protocol/mcp-session.jsonl`，其中 `tools/list` 必须与 `../contracts/index.mjs` 的 `TOOLS` 深相等。

## 当前验证声明

自动化测试和 fake CLI 示例覆盖契约、`/step-worker` 门禁、Sidecar 设置热加载、模型白名单、canonical effort、`auto` 模式、并发限流、重叠写锁、路径隔离、真实 JSONL 流式折叠、`not_ready` 映射、status 脱敏和进程组清理。Linux 环境下 Antigravity Desktop 的 **Step Worker Settings** 面板与 `/step-worker` 门禁已完成实测，本机真实 `step` CLI 的 `read-only` 与临时仓库 `workspace-write` 链路已跑通；macOS/Windows Desktop UI、隔离 `full` profile、Windows 后代进程清理以及真实账号额度/节省比例仍属未验证边界，详见[测试与验证边界](testing.md)。
