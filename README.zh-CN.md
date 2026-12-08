# Step Worker (`antigravity-stepfun`)

[English](README.md) | 简体中文

**Step Worker** 是一个 Antigravity Agent Plugin + MCP stdio 服务，用于在 Antigravity 中由 Gemini 统筹编排，并通过显式输入 `/step-worker` 将重代码分析与修改任务委派给本机 Step Code CLI（`step`）。

> **职责与额度边界**：Step Worker 是显式任务路由机制，不承诺 Gemini 额度节省比例。Gemini 始终担任编排者、Diff 审阅者与最终汇总者；OAuth 登录、Step Plan 订阅额度与开放平台 API Key 计费相互独立，实际消耗与收益需在目标账号与真实任务上实测。

## 核心特性

- **显式 `/step-worker` 门禁控制**：未显式输入 `/step-worker` 时，禁止调用 `stepfun_delegate` 和 `stepfun_status`。通过 `PreToolUse` 钩子（`hooks/slash-gate.mjs`）同时拦截直连工具与懒加载 `call_mcp_tool` 调用，并配合单行常驻规则与按需加载的 Skill 控制上下文开销。
- **内置 Step Worker Settings 侧边栏面板（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`）**：
  - 可在 Antigravity Desktop 右侧辅助栏（`+` 菜单或 `sidecar://antigravity-stepfun/stepfun_settings/ui.html`）直接打开。
  - 默认界面为英文，支持一键切换 **简体中文** 并持久化语言偏好。
  - 支持自由添加 **允许的模型（Allowed Models）** 标签（增删即自动保存）、同步 **默认模型（Default Model）** 下拉列表、配置 **默认推理强度（Default Reasoning Effort）**（含 `由 Gemini 决定 (auto)`、`跟随 Step CLI 默认` 及 `off`..`max`）、调整 **最大并发数（Max Concurrency，1..20）** 与管理允许的工作区目录。
  - 可在 **高级选项** 中查看日志路径与大小，并一键清理脱敏运维日志（`${PLUGIN_DATA}/logs/step-worker.log`，达 2 MiB 自动轮转）。
  - 保存后写入 `${PLUGIN_DATA}/state/settings.json` 并同步到 `mcp_config.json` / `mcp.json`，`src/server.mjs` 在下一次调用时热加载生效，无需重启 Desktop。
- **新项目自动信任工作区**：在新项目首次使用 `/step-worker` 时，Hook 会自动将宿主传入的 `workspacePaths` 加入允许工作区列表（由 `STEPFUN_AUTO_ALLOW_WORKSPACE` 控制，默认开启）。
- **安全与稳定性保障**：
  - 使用 `realpath` 校验工作区路径边界（白名单外返回 `PATH_NOT_ALLOWED`），支持 `read-only`、`workspace-write`、`full` 三档工具策略与 `approvalMode` 审批约束。
  - 支持 FIFO 并发队列（`STEPFUN_MAX_CONCURRENCY`，默认 `2`，范围 `1..20`）、同目录/父子目录写锁串行化，以及独立的 `stepfun_status` 并发配额（4），确保状态查询不被 delegate 队列阻塞。
  - 流式 Step Code JSONL 折叠解析（`agent_settled` / 非重试 `agent_end`）、固定枚举 `stderr` 分类提示、严格白名单脱敏 `stepfun_status`（绝不泄漏 `reason`、邮箱、账号或令牌），且不存储任何凭据。

## 快速开始

### 前置要求

- **Antigravity Desktop App v2.5+**（建议 v2.25.0+）
- **Node.js 24+**
- 本机已安装 **Step Code CLI (`step`)** 并完成登录（`step login`，可通过 `step auth check --provider step --json --no-refresh` 检查）

### 方式一：从 GitHub Release（`v0.1.0`）安装

前往 [GitHub Releases](https://github.com/CTCingithub/agy_stepfun/releases/tag/v0.1.0) 下载 `antigravity-stepfun-0.1.0.tgz`，解压后执行跨平台安装脚本：

```bash
tar -xzf antigravity-stepfun-0.1.0.tgz
node package/scripts/manage-plugin.mjs install --pin-node
# 可选：安装时预置允许模型与工作区根目录
# node package/scripts/manage-plugin.mjs install --models "step-5" --roots "/path/to/workspace" --pin-node
```

### 方式二：从源码安装

```bash
git clone git@github.com:CTCingithub/agy_stepfun.git
cd agy_stepfun/antigravity-stepfun
node scripts/manage-plugin.mjs install --pin-node
# 或使用 npm 脚本（同样支持可选的 --models "step-5" --roots "/path/to/workspace"）
# npm run plugin:install -- --models "step-5" --pin-node
```

也可以在 Antigravity Desktop 的 **Customizations > Installed** 页面中选择本地目录 `antigravity-stepfun/` 安装。

### 升级与状态检查

已安装的全局插件目录（Linux / macOS 为 `~/.gemini/config/plugins/antigravity-stepfun/`，Windows 为 `%USERPROFILE%\.gemini\config\plugins\antigravity-stepfun\`）采用自包含结构，内置升级与检查脚本：

```bash
# 原地升级（保留现有环境配置与固定的 Node 路径）
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/upgrade.mjs

# 查看已安装状态与非敏感配置
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/manage-plugin.mjs status
```

安装、升级或卸载完成后，请**完全退出并重启 Antigravity Desktop**。Windows PowerShell、macOS Homebrew、Linux 及工作区级安装命令详见 [Desktop 安装与配置指南](antigravity-stepfun/docs/desktop-installation.md)。

## 使用方式

### 1. 在对话中使用 `/step-worker`

```text
/step-worker 检查 StepFun 认证状态与可用模型
/step-worker 用 low effort 以 read-only 模式分析 src/server.mjs
/step-worker 修复 antigravity-stepfun/test/ 中的失败单测
```

未显式包含 `/step-worker` 时，Gemini 与 `PreToolUse` 钩子会拦截所有 `stepfun_*` 工具调用（包括 `call_mcp_tool` 懒加载调用）。

### 2. 在 Step Worker Settings 面板实时调整设置

在 Desktop 右侧辅助栏点击 `+` 菜单打开 **Step Worker Settings**（或点击聊天中的 `sidecar://antigravity-stepfun/stepfun_settings/ui.html`）。默认的 **默认推理强度** 为 **由 Gemini 决定 (`auto`)**，由 Gemini 根据任务复杂度动态选择合适的 `effort`（`off | minimal | low | medium | high | xhigh | max`）；你也可以随时在面板中固定默认值并热生效。

## 文档与仓库结构

- [`antigravity-stepfun/`](antigravity-stepfun/README.md) — 自包含插件目录，包含 MCP 服务（`src/server.mjs`）、冻结公共契约（`contracts/`，版本 **1.3.0**，Result `schemaVersion: "1"`）、零依赖 SDK（`sdk/`）、`hooks/`、`sidecars/stepfun_settings/`、`rules/`、`skills/`、测试套件与打包脚本。
- [插件技术参考 (英文)](antigravity-stepfun/README.md) — 插件结构、MCP 工具契约、完整环境变量、SDK API 与开发命令。
- [中文文档导航](antigravity-stepfun/docs/README.md)：
  - [Desktop 安装与配置](antigravity-stepfun/docs/desktop-installation.md)
  - [契约与黑盒对照](antigravity-stepfun/docs/contracts-and-blackbox.md)
  - [服务端与 SDK 用法](antigravity-stepfun/docs/server-and-sdk.md)
  - [MCP 协议示例](antigravity-stepfun/docs/protocol.md)
  - [安全、性能与排障](antigravity-stepfun/docs/security-performance-troubleshooting.md)
  - [测试与验证边界](antigravity-stepfun/docs/testing.md)

## 验证与发布状态

- **已发布版本**：[`v0.1.0` (GitHub Releases)](https://github.com/CTCingithub/agy_stepfun/releases/tag/v0.1.0)（`antigravity-stepfun/package.json` 声明了 `"private": true`，未发布到 npm）。
- **已验证范围**：
  - 完整的自动化检查与测试：`npm run check`、`npm test`、`npm run test:integration`、`npm run bench` 与 `npm run package:release`（基于 fake CLI 与本地测试框架）。
  - Linux 环境下 Antigravity Desktop 的 **Step Worker Settings** 面板与 `/step-worker` 门禁流程。
  - 本机真实 `step` CLI（`0.1.8`）的 `stepfun_status`、`read-only` 与临时 Git 仓库 `workspace-write` 冒烟链路。
- **未验证边界**：
  - Windows 子进程树（Job Object）清理、隔离环境下的 `full` profile、macOS/Windows 桌面 UI，以及真实账号下的实际计费或额度节省比例。
