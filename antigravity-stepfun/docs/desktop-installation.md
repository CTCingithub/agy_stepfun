# Desktop 安装与配置

本文对齐公共契约 **1.3.0**（Result `schemaVersion: "1"`）与单一运行时。

## 1. 前置条件

- Antigravity Desktop App **v2.5+**；建议 **v2.25.0+**，以便使用 MCP 配置按钮。
- Node.js **24 或更高版本**，且 Desktop 启动进程中能够找到 `node`。
- 已安装 Step Code CLI `step`；真实委派前需在本机完成认证。插件不会安装 CLI，也不会刷新凭据。
- `agy` 是可选同步检查工具，**不是** Desktop 安装或使用前置条件。

先在本机终端确认：

```sh
node --version
command -v node
command -v step
step auth check --provider step --json --no-refresh
```

最后一条会读取本机真实认证状态，但不会调用模型。`ready` 只表示 CLI 可报告认证状态；`not_ready` 表示需要登录或认证不可用。不要把原始输出粘贴到 issue、日志或文档中。

## 2. 安装目录与 `/step-worker` 门禁

应安装集成后的 `antigravity-stepfun/` 根目录，其中包含 `plugin.json`、`hooks.json`、`hooks/slash-gate.mjs`、`sidecars/stepfun_settings/`、`mcp_config.json`、`mcp.json`、`rules/AGENTS.md`、`skills/step-worker/SKILL.md`、`assets/logo.svg` 与 `src/`。

> 在行首输入 `/step-worker` 或明确请求（如 `请运行 /step-worker`）。引用、行内代码、代码块和否定句不触发。`hooks.json` 在 `PreToolUse` 阶段调用 `hooks/slash-gate.mjs`，同时覆盖直接 StepFun 工具和 `call_mcp_tool` 懒加载路径；`full` 委派额外返回 `force_ask`，由宿主请求一次性确认。门禁是宿主工具调用约束，不是操作系统沙箱。离线与 Desktop 端到端验证步骤见[测试与验证边界](testing.md#5-手动测试-step-worker-斜杠命令与门禁)。

在 Desktop App 中打开 **Customizations > Installed**，选择从本地目录安装，指向：

```text
<repository>/antigravity-stepfun/
```

也可使用跨平台 Node 脚本 `scripts/manage-plugin.mjs`（以及安装后目录内置的 `scripts/upgrade.mjs`）安装、升级和卸载自包含插件包（除运行时文件外还内置 `scripts/upgrade.mjs`、`scripts/manage-plugin.mjs`、`scripts/release-files.mjs`、`sidecars/stepfun_settings/`、`LICENSE` 与 `.install-meta.json`，不复制 `test/` 或 `dist/`，不修改 `~/.gemini/config/config.json`，`--pin-node`/`--node-bin` 会同步写入 `mcp_config.json`、`mcp.json`、`hooks.json` 与 `sidecars/stepfun_settings/sidecar.json`，并自动校验安装后的 `src/server.mjs`）。请按操作系统执行对应命令：

- **Windows (PowerShell)**（升级或卸载前请先退出 Antigravity Desktop App，避免文件占用）：

```powershell
# 全局安装到 %USERPROFILE%\.gemini\config\plugins\antigravity-stepfun\（--models / --roots 均可选）
node scripts\manage-plugin.mjs install --roots "C:\path\to\workspace" --models "step-5" --pin-node

# 仅安装到指定工作区 (<workspace>\.agents\plugins\antigravity-stepfun\)
node scripts\manage-plugin.mjs install --scope workspace --workspace "C:\path\to\project" --models "step-5" --pin-node

# 升级（保留现有 command、hooks.json 与 env 配置）
node scripts\manage-plugin.mjs upgrade

# 或直接在已安装目录内就地自升级 / 查看状态
node "%USERPROFILE%\.gemini\config\plugins\antigravity-stepfun\scripts\upgrade.mjs"
node "%USERPROFILE%\.gemini\config\plugins\antigravity-stepfun\scripts\manage-plugin.mjs" status

# 卸载
node scripts\manage-plugin.mjs uninstall
```

- **macOS**：

```bash
# 全局安装到 ~/.gemini/config/plugins/antigravity-stepfun/（GUI 启动建议加 --pin-node；默认自动探测 /opt/homebrew/bin/step，更特殊路径可用 --step-bin 指定）
node scripts/manage-plugin.mjs install --roots "/Users/you/projects/workspace" --models "step-5" --pin-node

# 仅安装到当前工作区 (<workspace>/.agents/plugins/antigravity-stepfun/)
node scripts/manage-plugin.mjs install --scope workspace --workspace /Users/you/projects/project --models "step-5" --pin-node

# 升级（保留现有 command、hooks.json 与 env 配置）
node scripts/manage-plugin.mjs upgrade

# 或直接在已安装目录内就地自升级 / 查看状态
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/upgrade.mjs
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/manage-plugin.mjs status

# 卸载
node scripts/manage-plugin.mjs uninstall
```

- **Linux**：

```bash
# 全局安装到 ~/.gemini/config/plugins/antigravity-stepfun/（--models / --roots 均可选）
node scripts/manage-plugin.mjs install --roots "/home/you/projects/workspace" --models "step-5" --pin-node

# 仅安装到当前工作区 (<workspace>/.agents/plugins/antigravity-stepfun/)
node scripts/manage-plugin.mjs install --scope workspace --workspace /home/you/projects/project --models "step-5" --pin-node

# 升级（保留现有 command、hooks.json 与 env 配置）
node scripts/manage-plugin.mjs upgrade

# 或直接在已安装目录内就地自升级 / 查看状态
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/upgrade.mjs
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/manage-plugin.mjs status

# 卸载
node scripts/manage-plugin.mjs uninstall
```

也可手动放置到以下官方插件路径之一：

```text
<workspace>/.agents/plugins/antigravity-stepfun/
~/.gemini/config/plugins/antigravity-stepfun/
```

放置后启用插件，**完全退出并重启 Desktop App**。v0.1.1 曾在 Linux Desktop 实测；v0.1.2 的鉴权、设置共享和审批流程尚需在目标宿主复验。

安装与升级会拒绝替换非本插件的目录，并拒绝源目录与安装目录相等、互相包含或通过符号链接重叠。运行已安装副本中的 `upgrade.mjs` 时，默认只升级该副本；要升级其他安装，请显式指定 `--target` 或 `--scope`。升级保留附加 MCP 服务、非敏感配置和用户 Hook；安装状态摘要只展示公开配置白名单。

## 3. MCP 启动配置与共享设置

| 模式 | 配置文件 | 入口 |
| --- | --- | --- |
| Desktop 原生 v1 清单 | `mcp_config.json` | `node` + `${PLUGIN_ROOT}/src/server.mjs` |
| Agent Plugins 可移植清单 | `mcp.json` | `node` + `./src/server.mjs`，`cwd` 为 `${PLUGIN_ROOT}/` |

[Antigravity 按清单选择配置](https://antigravity.google/docs/build-plugins#agent-plugins-specification-100-and-110)：本包使用原生 v1 清单，只加载 `mcp_config.json`，不会因附带 `mcp.json` 再启动一份服务。新版宿主也支持声明 Agent Plugins `$schema` 的可移植包；本包的原生 Hook 和 `mcp.json` 的 1.0.0 声明不能直接混用为 1.1.0 可移植包。`${PLUGIN_ROOT}` 指向只读插件目录，安装或升级才会改写启动配置。

如果 Desktop 找不到 `node`，使用 `--pin-node` / `--node-bin` 将 `node` 绝对路径同步写入 `mcp_config.json`、`mcp.json`、`hooks.json` 与 `sidecars/stepfun_settings/sidecar.json`。不要使用仅存在于交互式 shell 别名中的命令。对于 `step`，当 `STEPFUN_STEP_BIN` 未设置、为空或为 `"step"` 且 `PATH` 中找不到 `step` 时，服务端会在 POSIX 上探测 `~/.stepcode/bin/step`、`~/.local/bin/step`、`/opt/homebrew/bin/step` 和 `/usr/local/bin/step`（在 Windows 上探测 `%USERPROFILE%\.stepcode\bin\step.exe` 和 `%LOCALAPPDATA%\stepcode\bin\step.exe`）；也可显式设置 `STEPFUN_STEP_BIN` 为绝对路径。

Windows 请使用原生 `step.exe`，不支持 `.cmd` / `.bat`。`--step-bin` 和 `--node-bin` 的含路径分隔符相对路径以执行安装命令时的目录为基准；裸命令名由宿主在 `PATH` 中查找。

GUI 启动的 MCP 进程不一定继承终端里的 `export`。仅**全局 Desktop App 插件**提供 **Step Worker Settings** 面板（辅助面板 `+` 菜单或 `sidecar://antigravity-stepfun/stepfun_settings/ui.html`），工作区安装和 Antigravity CLI 不启动 Sidecar。可配置模型、推理强度、并发数和工作区，在高级选项中查看和清理日志。

- `settings.json` 覆盖值优先于 MCP 启动环境。启动器注入任一受支持的设置后，MCP 不再从另一份模板补全缺项，空工作区列表保持为空。未注入设置时才读取对应模板；原生 Hook 与 Sidecar 以环境变量覆盖原生模板。不同启动器如需隔离权限，请使用不同的状态目录。
- 共享模式下仅原子替换 `${PLUGIN_DATA}/state/settings.json`；下一次 MCP 调用生效，无需重启。`full` 在宿主确认前不会自动信任工作区，请先在设置面板添加目标目录；拒绝审批不会留下新授权。
- 未提供共享路径时，Sidecar 使用 `ANTIGRAVITY_EXECUTABLE_DATA_DIR/state/settings.json`。面板会提示私有存储；此时修改对 MCP 不可见。无可用数据目录时不向插件目录写入。
- Sidecar 在受信任的 loopback `Host`（`127.0.0.1`、`localhost`、`[::1]`）上提供 `/ui.html` 并注入 boot token；`/api/*` 始终通过恒定时间比对校验 `X-Sidecar-Token`（优先使用宿主注入的令牌，未注入时自动生成进程级随机 session token）。`OPTIONS` 预检在鉴权前处理，避免跨域预检返回 401。
- **从 v0.1.1 升级**：先核对旧面板覆盖值与安装配置。重置会清除全部覆盖值（包括自动添加的工作区），恢复继承安装配置。仅在需要手动信任指定目录时设置 `STEPFUN_AUTO_ALLOW_WORKSPACE=false`。手动修改启动配置后请完全重启 Desktop。
- 旧配置仅使用 `STEPFUN_DEFAULT_THINKING` 时，升级脚本保留该值，不再叠加模板的 `STEPFUN_DEFAULT_EFFORT=auto`。显式传 `--effort` 或在面板保存推理强度可切换到新字段。同一配置层的两个字段若都非空则必须一致。

## 4. 委派必需项与非敏感配置

委派调用要求 `cwd` 是当前平台的绝对目录（Windows 支持盘符和 UNC 路径），并且位于至少一个允许根目录内：

```json
{
  "STEPFUN_ALLOWED_ROOTS": "/absolute/workspace/project,/absolute/workspace/shared",
  "STEPFUN_MAX_CONCURRENCY": "2",
  "STEPFUN_ALLOWED_MODELS": "step-5",
  "STEPFUN_DEFAULT_EFFORT": "medium"
}
```

未配置、根目录不存在或 `cwd` 不在白名单时，委派返回 `PATH_NOT_ALLOWED`。允许根目录和请求目录都会经过 `realpath`；符号链接逃逸与前缀路径绕过会被拒绝。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `STEPFUN_STEP_BIN` | `step`（自动探测 POSIX / Windows 常见路径） | CLI 可执行文件；找不到时使用绝对路径 |
| `STEPFUN_ALLOWED_ROOTS` | 未设置 | 逗号分隔的绝对目录；委派必需 |
| `STEPFUN_AUTO_ALLOW_WORKSPACE` | `true` | 首次执行非 `full` 的 `/step-worker` 时自动将 `workspacePaths` 加入允许工作区 |
| `STEPFUN_MAX_CONCURRENCY` | `2` | `stepfun_delegate` 最大并发（`1..20`）；超出 FIFO 排队，`stepfun_status` 绕过 |
| `STEPFUN_ALLOWED_MODELS` | 未设置 | 可选逗号分隔基础模型白名单，不含 `:effort` 后缀；设置后默认模型取第一项 |
| `STEPFUN_DEFAULT_TIMEOUT_MS` | `120000` | 默认委派超时，含排队与执行总时长；status 使用同一 deadline |
| `STEPFUN_MAX_TIMEOUT_MS` | `600000` | 允许的最大委派超时 |
| `STEPFUN_DEFAULT_MODEL` | 未设置 | 可选默认模型；空串按未设置，纯空白非法；配置白名单时必须在白名单内 |
| `STEPFUN_DEFAULT_EFFORT` | `auto`（模板）/ 未设置（CLI 默认） | `auto`（由 Gemini 按任务复杂度决定）、`off\|minimal\|low\|medium\|high\|xhigh\|max` 或留空（跟随 CLI 默认）；兼容 `STEPFUN_DEFAULT_THINKING`，冲突返回 `CONFIG_ERROR` |
| `STEPFUN_MAX_OUTPUT_BYTES` | `1048576` | 保留的 CLI stdout 上限 |
| `STEPFUN_MAX_RAW_STREAM_BYTES` | `67108864` | 折叠前 Step 事件流总字节上限，不小于保留上限，最大 `1073741824` |
| `STEPFUN_MAX_STDERR_BYTES` | `65536` | 保留的 CLI stderr 上限 |
| `STEPFUN_ENABLE_RETRY` | `false` | 仅精确值 `true` 启用受限重试 |
| `STEPFUN_LOG_LEVEL` | `info` | `debug`、`info`、`warn`、`error` 或 `silent` |
| `STEPFUN_UI_LANG` | `en` | 设置面板界面语言（`en` 或 `zh-CN`） |
| `STEPFUN_STATE_DIR` | `${PLUGIN_DATA}/state` | 保存非敏感 `settings.json`，用于面板配置热加载 |
| `STEPFUN_LOG_DIR` | `${PLUGIN_DATA}/logs` | 保存脱敏运维日志 `step-worker.log`（达 2 MiB 自动轮转为 `.1`，绝不写入提示词、输出或凭据） |

Gemini 从 `STEPFUN_ALLOWED_MODELS` 选择 `model`，并设置 canonical `effort`。优先级为显式 `effort`/`thinking` > 选中模型合法 `:level` 后缀 > 具体 `STEPFUN_DEFAULT_EFFORT`/`STEPFUN_DEFAULT_THINKING` > CLI 默认（`STEPFUN_DEFAULT_EFFORT=auto` 时由 Gemini 在调用侧决定）。显式值覆盖后缀时拆为 `--model <base> --thinking <value>`；仅后缀时保留 `--model model:high` 且不传 `--thinking`。status 不受 model/effort 选择影响。

`workspace-write` 与 `full` 在 canonical `cwd` 同目录或父子目录重叠时串行；互不重叠的目录仍可并发。锁与并发槽在成功、失败、取消或超时后释放。

插件不会持久化提示词、完整 CLI 输出或凭据。

**不要把 token、API key、密码、认证文件内容或含凭据的 URL 放进 `mcp_config.json`、`mcp.json`、`stepfun.env.example`、文档或命令历史。** 环境变量配置也不是密钥存储方案。

## 5. 不调用模型的直接启动检查

在 `antigravity-stepfun/` 目录执行以下命令。它使用仓库内的 fake CLI，只验证握手与工具发现：

```sh
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"install-check","version":"0.0.0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | env STEPFUN_STEP_BIN="$PWD/test-utils/fake-step" \
      STEPFUN_ALLOWED_ROOTS="$PWD" \
      STEPFUN_LOG_LEVEL=silent \
      node src/server.mjs
```

stdout 应只有换行分隔的 JSON-RPC 消息；运维日志只写 stderr。随后运行 fake CLI 示例验证 status、delegate、cancel 和 close：

```sh
node examples/sdk/demo.mjs
node examples/ab/probe.mjs .
```

## 6. status 安全字段与真实输出边界

`stepfun_status` 只接受 `{}`，固定执行 `step auth check --provider step --json --no-refresh`。成功结果只允许 `authenticated`、`loggedIn`、`isAuthenticated`、`provider`、`authType`、`status`；配置模型白名单时还可附加只读 `allowedModels`、`defaultModel`，并在配置了具体 effort（非 `auto`）时附加 `defaultEffort`。

`status: "not_ready"`、已知未登录状态或认证原因映射为 `AUTH_REQUIRED`；`reason`、账号、邮箱、令牌和未知字段不进入 Result。status 不刷新凭据，也不证明真实模型、订阅额度或计费通道可用。

真实 Step Code JSONL 已采样支持：以 `agent_settled` 或非重试 `agent_end` 结束，从最后一个含文本的 assistant `message_end` 提取最终回答，跳过 thinking/tool 结构块。

## 7. Desktop UI 验收清单

在目标机器记录 Desktop 版本与系统环境，并逐项确认：

1. 本地目录安装成功，插件启用，UI 展示名称、logo 与 `/step-worker` 提示词，rules/hooks/skill 已加载。
2. 未输入 `/step-worker` 时，直接与懒加载 StepFun 调用均被拒绝；显式输入后普通调用通过门禁，`full` 还需宿主一次性确认。
3. 完全重启后当前模式的 MCP 服务启动，`${PLUGIN_ROOT}` / `${PLUGIN_DATA}` 展开正常，非敏感 env 生效。
4. 工具列表包含 `stepfun_delegate` 与 `stepfun_status`，记录 UI 实际命名空间。
5. `stepfun_status` 只显示安全字段；`not_ready` 返回 `AUTH_REQUIRED` 且不显示 reason。
6. 全局安装面板能通过鉴权加载。保存语言与模型后从 MCP 核对设置；检查安装目录未变、重置后恢复继承值、私有存储警告符合实际状态。
7. 在非敏感项目中执行一次 `read-only` 真实委派，并由 Gemini 审阅结果。
8. 白名单外路径返回 `PATH_NOT_ALLOWED`；重叠写目录按预期串行。
9. 取消长任务并关闭会话，确认无残留 `step` 或后代进程。
10. 记录 Desktop 宿主审批与终端沙箱的实际范围，不将其等同于插件 profile。

以上步骤完成前，不应声称 Desktop UI 已验收。真实模型端到端、Windows 后代进程清理和实际计费也仍未验证，必须单独验收。
