# antigravity-stepfun

A zero-dependency Node.js ESM implementation of an Antigravity Agent Plugin + MCP stdio server for **Antigravity Desktop App v2.5+** (v2.25.0+ recommended for the MCP configuration button). Requires **Node.js 24 or newer**. Package name: `antigravity-stepfun`; executable: `agy-stepfun-mcp`. The Antigravity CLI (`agy`) is optional for synchronous checks, not an installation prerequisite.

It bundles:

- **MCP tools**:
  - `stepfun_delegate` runs a coding task through the `step` CLI with an explicit tool, concurrency, and approval policy.
  - `stepfun_status` runs `step auth check --provider step --json --no-refresh` and returns a strict safe-field whitelist (`authenticated`, `loggedIn`, `isAuthenticated`, `provider`, `authType`, `status`, plus read-only configured `allowedModels`, `defaultModel`, and `defaultEffort` when set).
- **Slash-command-only & context-minimal bundle**: [`hooks.json`](hooks.json) + [`hooks/slash-gate.mjs`](hooks/slash-gate.mjs) (hard `PreToolUse` gate requiring `/step-worker` for direct and lazy tool calls, plus automatic trust of new project `workspacePaths`), single-line [`rules/AGENTS.md`](rules/AGENTS.md), on-demand [`skills/step-worker/SKILL.md`](skills/step-worker/SKILL.md), [`assets/logo.svg`](assets/logo.svg), Desktop settings UI in [`sidecars/stepfun_settings/`](sidecars/stepfun_settings/sidecar.json), and Desktop plugin metadata in [`plugin.json`](plugin.json).
- **Dual MCP launch configuration**: [`mcp_config.json`](mcp_config.json) is for Desktop native mode and [`mcp.json`](mcp.json) is for Agent Plugins Spec mode; both start the same [`src/server.mjs`](src/server.mjs).

## Contract and architecture

- `contracts/` is the single source of truth for the public contract, currently at version **1.3.0** (Result `schemaVersion` remains `"1"`). Schemas, runtime constants, generated types, and contract tests must stay synchronized.
- All runtime modules live directly in [`src/`](src/) (`server.mjs`, `service.mjs`, `config.mjs`, `validation.mjs`, `argv.mjs`, `parser.mjs`, `process.mjs`, `paths.mjs`, `result.mjs`, `errors.mjs`, `contract.mjs`). There is no root selector or runtime A/B switching; historical race/candidate directories are retired.

See [`docs/contracts-and-blackbox.md`](docs/contracts-and-blackbox.md) for contract rules and the single-runtime black-box probe matrix.

## Quota routing boundaries

Gemini remains the orchestrator and final synthesizer. This plugin delegates heavy coding work to the local Step Code CLI; it is a routing mechanism, not a billing guarantee. OAuth login, Step Plan subscription quota, and Open Platform API-key billing are distinct channels. The plugin does not convert between them, and an OAuth `ready` status does not prove Step Plan subscription or any particular billing source. No Gemini-credit savings ratio is claimed; actual usage must be measured on the target account and workload.

## Installation and usage

You can install directly from **Customizations > Installed** in Antigravity Desktop App, or run the cross-platform Node CLI (`scripts/manage-plugin.mjs`) inside `antigravity-stepfun/`. The official Desktop plugin paths are:

- Workspace: `<workspace>/.agents/plugins/antigravity-stepfun/` (`<workspace>\.agents\plugins\antigravity-stepfun\` on Windows)
- Global: `~/.gemini/config/plugins/antigravity-stepfun/` (`%USERPROFILE%\.gemini\config\plugins\antigravity-stepfun\` on Windows)

### Install, upgrade, and uninstall (`node`)

All lifecycle operations run through `scripts/manage-plugin.mjs` (and the convenience self-upgrader `scripts/upgrade.mjs`, plus `npm run plugin:install`, `npm run plugin:upgrade`, and `npm run plugin:uninstall`). It stages a self-contained plugin bundle (including `scripts/upgrade.mjs`, `scripts/manage-plugin.mjs`, `scripts/release-files.mjs`, and `.install-meta.json`, without `test/`, `dist/`, or `.tmp/`), pins `--pin-node` / `--node-bin` across both MCP configs and `hooks.json`, verifies the installed MCP entrypoint responds to `initialize` + `tools/list`, replaces directories atomically, and leaves `~/.gemini/config/config.json` untouched.

#### Windows (PowerShell)

Fully quit Antigravity Desktop App before running `upgrade` or `uninstall` on Windows so open file handles do not block directory replacement. Pass `--pin-node` to record `node.exe`'s full path, and pass `--step-bin` if `step.exe` is not on your system `PATH`:

```powershell
# Global install (%USERPROFILE%\.gemini\config\plugins\antigravity-stepfun\)
node scripts\manage-plugin.mjs install --roots "C:\path\to\workspace" --models "step-3.5-flash" --pin-node

# Workspace-only install (<workspace>\.agents\plugins\antigravity-stepfun\)
node scripts\manage-plugin.mjs install --scope workspace --workspace "C:\path\to\project" --models "step-3.5-flash" --pin-node

# Overwrite an existing install cleanly (resets env/command unless upgrade is used)
node scripts\manage-plugin.mjs install --roots "C:\path\to\workspace" --models "step-3.5-flash" --pin-node --force

# Upgrade (preserves existing command, hooks.json & env values, removes legacy STEPFUN_CANDIDATE_ID)
node scripts\manage-plugin.mjs upgrade

# Self-upgrade directly from inside the installed folder
node "%USERPROFILE%\.gemini\config\plugins\antigravity-stepfun\scripts\upgrade.mjs"

# Inspect installed status
node "%USERPROFILE%\.gemini\config\plugins\antigravity-stepfun\scripts\manage-plugin.mjs" status

# Upgrade if installed, or install fresh if missing
node scripts\manage-plugin.mjs upgrade --install-if-missing

# Uninstall (verifies plugin.json before deleting)
node scripts\manage-plugin.mjs uninstall

# Uninstall workspace copy without erroring if already absent
node scripts\manage-plugin.mjs uninstall --scope workspace --workspace "C:\path\to\project" --if-present
```

#### macOS

Finder-launched Desktop App usually does not inherit Homebrew or NVM `PATH`, so `--pin-node` is recommended on macOS. If `step` lives in Homebrew or another custom path outside `/usr/local/bin`, `~/.local/bin`, and `~/.stepcode/bin`, pass `--step-bin`:

```bash
# Global install (~/.gemini/config/plugins/antigravity-stepfun/)
node scripts/manage-plugin.mjs install --roots "/Users/you/projects/workspace" --models "step-3.5-flash" --pin-node

# If step is installed via Homebrew:
node scripts/manage-plugin.mjs install --roots "/Users/you/projects/workspace" --models "step-3.5-flash" --pin-node --step-bin /opt/homebrew/bin/step

# Workspace-only install (<workspace>/.agents/plugins/antigravity-stepfun/)
node scripts/manage-plugin.mjs install --scope workspace --workspace /Users/you/projects/project --models "step-3.5-flash" --pin-node

# Upgrade (preserves existing command, hooks.json & env values, removes legacy STEPFUN_CANDIDATE_ID)
node scripts/manage-plugin.mjs upgrade

# Self-upgrade directly from inside the installed folder
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/upgrade.mjs

# Inspect installed status
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/manage-plugin.mjs status

# Upgrade if installed, or install fresh if missing
node scripts/manage-plugin.mjs upgrade --install-if-missing

# Uninstall (verifies plugin.json before deleting)
node scripts/manage-plugin.mjs uninstall

# Uninstall workspace copy without erroring if already absent
node scripts/manage-plugin.mjs uninstall --scope workspace --workspace /Users/you/projects/project --if-present
```

#### Linux

Pass `--pin-node` if `node` is managed by NVM, Volta, or fnm so GUI Desktop App uses its exact executable path:

```bash
# Global install (~/.gemini/config/plugins/antigravity-stepfun/)
node scripts/manage-plugin.mjs install --roots "/home/you/projects/workspace" --models "step-3.5-flash" --pin-node

# Workspace-only install (<workspace>/.agents/plugins/antigravity-stepfun/)
node scripts/manage-plugin.mjs install --scope workspace --workspace /home/you/projects/project --models "step-3.5-flash" --pin-node

# Overwrite an existing install cleanly
node scripts/manage-plugin.mjs install --roots "/home/you/projects/workspace" --models "step-3.5-flash" --pin-node --force

# Upgrade (preserves existing command, hooks.json & env values, removes legacy STEPFUN_CANDIDATE_ID)
node scripts/manage-plugin.mjs upgrade

# Self-upgrade directly from inside the installed folder
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/upgrade.mjs

# Inspect installed status
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/manage-plugin.mjs status

# Upgrade if installed, or install fresh if missing
node scripts/manage-plugin.mjs upgrade --install-if-missing

# Uninstall (verifies plugin.json before deleting)
node scripts/manage-plugin.mjs uninstall

# Uninstall workspace copy without erroring if already absent
node scripts/manage-plugin.mjs uninstall --scope workspace --workspace /home/you/projects/project --if-present
```

Common flags across `scripts/manage-plugin.mjs`:

- `--scope global|workspace` (default `global`) and `--workspace <dir>` (default current directory when `--scope workspace`) or `--target <dir>` (exact plugin directory).
- `--roots <comma-separated>` (`STEPFUN_ALLOWED_ROOTS`; defaults to `--workspace` when installing with `--scope workspace`), `--models <comma-separated>` (`STEPFUN_ALLOWED_MODELS`), `--default-model <name>`, `--effort <off|minimal|low|medium|high|xhigh|max>`, `--concurrency <1-20>`.
- `--step-bin <path>`, `--node-bin <path>` / `--pin-node` (writes the resolved `node` executable path into `mcp_config.json`, `mcp.json`, and `hooks.json`).
- `--source <dir>` (explicit source `antigravity-stepfun/` directory; when upgrading from inside an installed plugin folder, `.install-meta.json` supplies the recorded source automatically).
- `--force`, `--install-if-missing`, `--if-present`, `--dry-run`, `--help` (and `status` action to inspect the installed bundle).

After installing, upgrading, or uninstalling, enable/check the plugin if needed and **fully quit and restart Antigravity Desktop App**. These installation steps are **not yet verified in the Desktop UI**. See the [official Plugins documentation](https://antigravity.google/docs/plugins).

`plugin.json` declares the plugin metadata (`displayName`, `logo`, `suggestedPrompts`), while `mcp_config.json` (native Desktop mode) and `mcp.json` (`enable-agent-plugins-spec` mode) start the same server (`src/server.mjs`) with `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` expansion plus default `"STEPFUN_MAX_CONCURRENCY": "2"`.

For a direct stdio client, run `node src/server.mjs` (or `agy-stepfun-mcp` after `npm link`). Standard output is reserved for newline-delimited JSON-RPC 2.0; operational logs are JSON lines on standard error. The server accepts MCP protocol versions `2024-11-05`, `2025-03-26`, and `2025-06-18`. An unsupported or missing requested version receives `2025-06-18`, the server's preferred version.

The `step` CLI must already be installed and authenticated. The server does not refresh credentials and never persists prompts, CLI output, or credentials. Closing stdin cancels every active operation, waits for child cleanup, and exits without emitting late responses.

## Configuration

Desktop GUI-launched MCP processes may not inherit shell `export` values. After installing the plugin, you can open the built-in **Step Worker Settings** Sidecar panel from the Desktop auxiliary pane (`+` menu or `sidecar://antigravity-stepfun/stepfun_settings/ui.html`) — English by default with a `简体中文` language switcher — to manage free-form allowed models, default effort, max concurrency, workspace roots (auto-allowed on first `/step-worker` in a new project by default), and operational logs (`${PLUGIN_DATA}/logs/step-worker.log`, with a Clear Logs button). Changes are saved to `${PLUGIN_DATA}/state/settings.json`, mirrored to `mcp_config.json` / `mcp.json`, and hot-reloaded by `src/server.mjs` without restarting Desktop. `stepfun.env.example` is a non-sensitive template only. Never put tokens or API keys in any of these files.

When `STEPFUN_STEP_BIN` is unset, empty, or `"step"`, and `"step"` is not on `PATH`, the server probes common POSIX user install locations (`~/.stepcode/bin/step`, `~/.local/bin/step`, `/opt/homebrew/bin/step`, `/usr/local/bin/step`) or Windows user locations (`%USERPROFILE%\.stepcode\bin\step.exe`, `%LOCALAPPDATA%\stepcode\bin\step.exe`) before falling back to `"step"`. If `node` or `step` is still not found, set absolute paths via `command` or `STEPFUN_STEP_BIN`.

Delegate calls require an absolute `cwd` contained by at least one root in `STEPFUN_ALLOWED_ROOTS`. Separate multiple roots with commas:

```sh
export STEPFUN_ALLOWED_ROOTS="/workspace/project,/workspace/shared"
```

Both the requested directory and allowed roots are resolved with `realpath`, so segment-prefix paths and symlink escapes are rejected. With no configured roots, delegation fails with `PATH_NOT_ALLOWED`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `STEPFUN_STEP_BIN` | `step` (with POSIX fallback probe) | CLI executable |
| `STEPFUN_ALLOWED_ROOTS` | unset | Required comma-separated absolute delegate roots |
| `STEPFUN_MAX_CONCURRENCY` | `2` | Maximum concurrent `stepfun_delegate` CLI runs (`1..20`); excess calls queue FIFO (`stepfun_status` bypasses) |
| `STEPFUN_ALLOWED_MODELS` | unset | Optional comma-separated allowlist of base StepFun model names; defaults `STEPFUN_DEFAULT_MODEL` to the first entry if unset |
| `STEPFUN_DEFAULT_TIMEOUT_MS` | `120000` | Default delegate timeout, including queue wait + CLI execution; status uses it as its deadline because status has no timeout argument |
| `STEPFUN_MAX_TIMEOUT_MS` | `600000` | Maximum accepted delegate timeout |
| `STEPFUN_DEFAULT_MODEL` | unset | Model used when a call omits `model`; empty is unset, whitespace-only is invalid |
| `STEPFUN_DEFAULT_EFFORT` | `auto` (templates) / unset | `auto` (Decided by Gemini), `off`..`max`, or empty (CLI default); alias `STEPFUN_DEFAULT_THINKING`; invalid or conflicting values return `CONFIG_ERROR` |
| `STEPFUN_MAX_OUTPUT_BYTES` | `1048576` | Maximum retained CLI stdout |
| `STEPFUN_MAX_STDERR_BYTES` | `65536` | Maximum retained CLI stderr |
| `STEPFUN_ENABLE_RETRY` | `false` | Opt-in bounded retry for eligible transient pre-start spawn failures |
| `STEPFUN_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, or `silent` |

`STEPFUN_STATE_DIR` and `STEPFUN_LOG_DIR` are supplied by the plugin host; this implementation does not use them for persistence. The legacy `STEPFUN_CANDIDATE_ID` has no runtime selection semantics: do not set or rely on it, and remove it from old non-sensitive configuration copies.

## Tools

### `stepfun_delegate`

```json
{
  "prompt": "Implement the requested change",
  "cwd": "/workspace/project",
  "model": "optional-model",
  "effort": "high",
  "profile": "read-only",
  "approvalMode": "deny",
  "timeoutMs": 120000
}
```

Only `prompt` and `cwd` are required. Unknown properties, blank prompts, and blank/whitespace-only models are rejected. When `STEPFUN_ALLOWED_MODELS` is set, `model` (after stripping any `:level` suffix) must belong to that allowlist and `tools/list` concisely lists the allowed models. Optional `effort` (and backward-compatible alias `thinking`) accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.

Reasoning effort is selected in order: explicit `effort`/`thinking` > recognized `:level` suffix on the selected model > `STEPFUN_DEFAULT_EFFORT`/`STEPFUN_DEFAULT_THINKING` > CLI default. When `params._meta.progressToken` is supplied by the MCP host, the server emits sanitized `notifications/progress` updates (`queued`, `started`, safe Step CLI lifecycle milestones, and periodic heartbeats).

Tools follow the official `<plugin-name>_<server-name>` namespace, expected here as `antigravity-stepfun_stepfun`. The logical tool names remain `stepfun_delegate` and `stepfun_status`.

| Profile | CLI tool policy | Retry eligibility |
| --- | --- | --- |
| `read-only` (default) | `--tools read,grep,find,ls` | Eligible when retry is enabled |
| `workspace-write` | `--tools read,grep,find,ls,edit,write` | Never retried; serialized across overlapping paths |
| `full` | `--tools read,grep,find,ls,edit,write,bash,powershell` | Never retried; serialized across overlapping paths |

`full` requires explicit `approvalMode: "allow"`.

### `stepfun_status`

Accepts `{}` only and invokes `step auth check --provider step --json --no-refresh`. Only whitelisted fields (`authenticated`, `loggedIn`, `isAuthenticated`, `provider`, `authType`, `status`) can appear in `result`; when `STEPFUN_ALLOWED_MODELS` is configured, read-only `allowedModels`, `defaultModel`, and `defaultEffort` may also appear. Unauthenticated states (including `{"status":"not_ready","reason":"credentials_not_configured"}`) map to `AUTH_REQUIRED` without leaking `reason`, account, email, token, or unknown fields. Status does not refresh credentials or prove model, quota, or billing availability.

## Result contract, lifecycle, and SDK

Every tool call returns the unified `Result` envelope (`schemaVersion: "1"`) in both `content[0].text` and `structuredContent`.

- **Concurrency & write locks**: `stepfun_delegate` calls exceeding `STEPFUN_MAX_CONCURRENCY` wait in a FIFO queue bounded by `timeoutMs` and client cancellation (`notifications/cancelled`); queued failures report `meta.attempts: 0`. Write profiles (`workspace-write`, `full`) also serialize whenever canonical `cwd` paths overlap (parent/child/same directory).
- **CLI output**: accepts a single JSON object, unambiguous JSONL with one terminal event, and real Step Code JSONL ending in `agent_settled` or non-retry `agent_end`; streaming Step Code JSONL folds intermediate `thinking`/`toolCall`/`tool_execution_*` events so long runs do not hit `STEPFUN_MAX_OUTPUT_BYTES` prematurely, and final assistant text is extracted without thinking/tool blocks.
- **Process lifecycle**: `stdio: ["ignore", "pipe", "pipe"]` ensures non-interactive `step` runs never hang waiting on stdin. Timeout, output overflow, cancellation, and stdin EOF send `SIGTERM`, then `SIGKILL` after two seconds if needed (targeting the process group on POSIX).
- **SDK**: The zero-dependency Node.js ESM SDK is in [`sdk/`](sdk/) (`connect()`, `McpClient`, `PendingCall`, `McpClientError`, `SDK_ERROR_CODES`, and re-exported contract types). Run `node sdk/examples/usage.mjs` to exercise the SDK against a fake server.

## Development and release

Run the full verification suite from this directory:

```sh
npm run check
npm test
npm run test:integration
npm run bench
npm run package:release
```

`dist/` contains generated release archives, `RELEASE_NOTES.md`, `test-report.json`, and `SHA256SUMS` after running `npm run package:release`. **No `npm publish` has been performed.** Desktop UI verification, real-model end-to-end delegation, Windows descendant-process cleanup, and real-account billing measurements remain pending.
