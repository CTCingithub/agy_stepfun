# antigravity-stepfun

A zero-dependency Node.js ESM Antigravity Agent Plugin + MCP stdio server for **Antigravity Desktop App v2.5+** (v2.25.0+ recommended). Requires **Node.js 24 or newer**. Package name: `antigravity-stepfun`; executable: `agy-stepfun-mcp`. The Antigravity CLI (`agy`) is optional, not an installation prerequisite.

## Bundle Contents

- **MCP Tools (`src/server.mjs`)**:
  - `stepfun_delegate`: runs a coding task through the local `step` CLI under explicit `profile`, `approvalMode`, concurrency, and path constraints.
  - `stepfun_status`: runs `step auth check --provider step --json --no-refresh` and returns a strict safe-field whitelist (`authenticated`, `loggedIn`, `isAuthenticated`, `provider`, `authType`, `status`, plus read-only `allowedModels`, `defaultModel`, and `defaultEffort` when configured).
- **Slash Gate & Context Hygiene**:
  - [`hooks.json`](hooks.json) + [`hooks/slash-gate.mjs`](hooks/slash-gate.mjs): a `PreToolUse` gate for direct and lazy `call_mcp_tool` invocations. Start a line with `/step-worker` or a direct request such as `请运行 /step-worker`. The gate ignores quoted examples and negations.
  - [`rules/AGENTS.md`](rules/AGENTS.md) (1-line always-on rule) and [`skills/step-worker/SKILL.md`](skills/step-worker/SKILL.md) (on-demand delegation workflow).
- **Settings Sidecar & Plugin Metadata**:
  - [`sidecars/stepfun_settings/sidecar.json`](sidecars/stepfun_settings/sidecar.json): **Step Worker Settings** for global Desktop installs, English by default with a persisted `简体中文` switcher. Workspace installs and Antigravity CLI do not run this Sidecar.
  - [`plugin.json`](plugin.json) (`displayName`: `"Step Worker"`) and [`assets/logo.svg`](assets/logo.svg).
- **Dual MCP Launch Configuration**:
  - [`plugin.json`](plugin.json) uses the native Antigravity v1 schema. Desktop loads [`mcp_config.json`](mcp_config.json); [`mcp.json`](mcp.json) is for external Agent Plugins launchers, not a second native Desktop server.

## Contract & Architecture

- [`contracts/`](contracts/FREEZE.md) is the single source of truth for the frozen public contract, currently **1.3.0** (`Result.schemaVersion` is `"1"`). Schemas, runtime constants, generated TypeScript types, and contract tests must stay synchronized.
- MCP runtime modules live in [`src/`](src/). The hook and Sidecar share settings parsing and locking without modifying the installed bundle.

See [`docs/contracts-and-blackbox.md`](docs/contracts-and-blackbox.md) for contract rules and the black-box probe matrix.

## Quota Routing Boundaries

Gemini remains the orchestrator and final synthesizer. This plugin delegates heavy coding work to the local Step Code CLI; it is a routing mechanism, not a billing or credit-savings guarantee. OAuth login, Step Plan subscription quota, and Open Platform API-key billing are separate channels, and an OAuth `ready` status does not prove Step Plan subscription or any particular billing source.

## Plugin Lifecycle CLI (`manage-plugin.mjs`)

Install via **Customizations > Installed** in Antigravity Desktop (pointing to `antigravity-stepfun/`), or manage self-contained installations into `~/.gemini/config/plugins/antigravity-stepfun/` (Linux/macOS), `%USERPROFILE%\.gemini\config\plugins\antigravity-stepfun\` (Windows), or `<workspace>/.agents/plugins/antigravity-stepfun/` using [`scripts/manage-plugin.mjs`](scripts/manage-plugin.mjs) (and aliases `npm run plugin:install`, `npm run plugin:upgrade`, `npm run plugin:uninstall`):

```sh
# Install globally and pin Node across mcp_config.json, mcp.json, hooks.json, and sidecar.json
# (--models and --roots are optional; e.g. --models "step-5" --roots "/path/to/workspace")
node scripts/manage-plugin.mjs install --pin-node

# Upgrade existing install (preserves non-sensitive env & pinned commands)
node scripts/manage-plugin.mjs upgrade

# Self-upgrade directly from an installed plugin directory
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/upgrade.mjs

# Inspect installed state, pinned commands, and non-sensitive config
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/manage-plugin.mjs status

# Uninstall cleanly
node scripts/manage-plugin.mjs uninstall
```

Each installed directory bundles `scripts/upgrade.mjs`, `scripts/manage-plugin.mjs`, `scripts/release-files.mjs`, `sidecars/stepfun_settings/`, `LICENSE`, and `.install-meta.json` (leaving `test/`, `dist/`, `.tmp/`, and `~/.gemini/config/config.json` untouched). Fully quit and restart Antigravity Desktop after install, upgrade, or uninstall.

Key CLI flags (full Windows/macOS/Linux walkthrough in [`docs/desktop-installation.md`](docs/desktop-installation.md)):

- `--scope <global|workspace>` (default `global`), `--workspace <dir>`, `--target <dir>`, `--source <dir>`
- `--roots <d1,d2,...>`, `--models <m1,m2,...>`, `--default-model <name>`, `--effort <auto|off|minimal|low|medium|high|xhigh|max>`, `--concurrency <1..20>`
- `--step-bin <path>`, `--node-bin <path>` / `--pin-node` (pins `mcp_config.json`, `mcp.json`, `hooks.json`, and `sidecars/stepfun_settings/sidecar.json`)
- Relative executable paths containing a separator (e.g. `./tools/step`) are resolved against the installer's working directory. Bare names use the host's `PATH`. Windows requires a native `step.exe`, not a `.cmd` or `.bat` shim; no shell is used.
- `--force`, `--install-if-missing`, `--if-present`, `--dry-run`, `-h` / `--help`

### Direct stdio Client

Run `node src/server.mjs` (or `agy-stepfun-mcp` after `npm link`). Standard output carries newline-delimited JSON-RPC 2.0; sanitized operational JSON-line logs write to `stderr` and `${PLUGIN_DATA}/logs/step-worker.log` (auto-rotated at 2 MiB to `.1`). Accepted MCP protocol versions are `2024-11-05`, `2025-03-26`, and `2025-06-18` (defaulting to `2025-06-18`). Closing stdin cancels active calls, cleans up child processes, and exits without late responses.

## Configuration

Desktop GUI-launched MCP processes may not inherit shell `export` values. Open **Step Worker Settings** from the global Desktop plugin's auxiliary pane (`+` menu or `sidecar://antigravity-stepfun/stepfun_settings/ui.html`) to configure allowed models, default model and effort, concurrency, workspace roots, and operational logs. [`stepfun.env.example`](stepfun.env.example) provides a non-sensitive template. Never put tokens or API keys in configuration files.

`settings.json` overrides the MCP launch environment. Once the launcher injects a supported setting, MCP does not fill in missing values from another template: an empty root list stays empty. The native hook and Sidecar use environment values over the installed native template. With shared state, they atomically replace only `${PLUGIN_DATA}/state/settings.json` under a cross-process lock. The next MCP call picks up changes; queued calls keep their snapshots. **Reset clears overrides**, including auto-added roots, not the installed template. Use separate state directories for launchers that should not share overrides.

Host-managed Sidecars require the host token for both UI and API and accept only trusted loopback Host/Origin values. If no shared settings path is available, the Sidecar uses `ANTIGRAVITY_EXECUTABLE_DATA_DIR/state/settings.json` and warns that MCP will not see changes. It never falls back to writing into the plugin directory.

When `STEPFUN_STEP_BIN` is unset, empty, or `"step"`, and `"step"` is not on `PATH`, the server probes POSIX user paths (`~/.stepcode/bin/step`, `~/.local/bin/step`, `/opt/homebrew/bin/step`, `/usr/local/bin/step`) or Windows user paths (`%USERPROFILE%\.stepcode\bin\step.exe`, `%LOCALAPPDATA%\stepcode\bin\step.exe`) before falling back to `"step"`.

Delegate calls require a platform-absolute `cwd` (including Windows drive-letter and UNC paths) inside at least one root in `STEPFUN_ALLOWED_ROOTS` (verified via `realpath` against segment-prefix and symlink escapes). By default (`STEPFUN_AUTO_ALLOW_WORKSPACE=true`), non-`full` `/step-worker` calls add host `workspacePaths` (or `cwd` when absent) to the shared overrides on first use. To restrict delegation to preconfigured roots, set `STEPFUN_AUTO_ALLOW_WORKSPACE=false`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `STEPFUN_STEP_BIN` | `step` (auto-probes POSIX & Windows paths) | Step Code CLI executable |
| `STEPFUN_ALLOWED_ROOTS` | unset | Comma-separated absolute delegate root directories |
| `STEPFUN_AUTO_ALLOW_WORKSPACE` | `true` | Auto-add new project `workspacePaths` on first `/step-worker` |
| `STEPFUN_MAX_CONCURRENCY` | `2` | Maximum concurrent `stepfun_delegate` runs (`1..20`); excess queues FIFO (`stepfun_status` bypasses) |
| `STEPFUN_ALLOWED_MODELS` | unset | Optional comma-separated allowlist of base model names (no `:effort` suffix) |
| `STEPFUN_DEFAULT_MODEL` | unset | Default model when omitted (falls back to first allowed model if `STEPFUN_ALLOWED_MODELS` is set) |
| `STEPFUN_DEFAULT_EFFORT` | `auto` (templates) / unset | `auto` (Decided by Gemini), `off..max`, or empty (CLI default); alias `STEPFUN_DEFAULT_THINKING` |
| `STEPFUN_DEFAULT_TIMEOUT_MS` | `120000` | Default timeout (covers queue wait + CLI execution; shared deadline for status) |
| `STEPFUN_MAX_TIMEOUT_MS` | `600000` | Maximum accepted `timeoutMs` |
| `STEPFUN_MAX_OUTPUT_BYTES` | `1048576` | Maximum retained CLI stdout |
| `STEPFUN_MAX_RAW_STREAM_BYTES` | `67108864` | Raw Step event stream limit in bytes, from `STEPFUN_MAX_OUTPUT_BYTES` through `1073741824`; independent of retained text |
| `STEPFUN_MAX_STDERR_BYTES` | `65536` | Maximum retained CLI stderr |
| `STEPFUN_ENABLE_RETRY` | `false` | Opt-in bounded retry (`true` only) for eligible pre-start spawn errors |
| `STEPFUN_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, or `silent` |
| `STEPFUN_UI_LANG` | `en` | Settings panel UI language (`en` or `zh-CN`) |
| `STEPFUN_STATE_DIR` | `${PLUGIN_DATA}/state` | Stores non-sensitive `settings.json` for live hot-reload |
| `STEPFUN_LOG_DIR` | `${PLUGIN_DATA}/logs` | Stores sanitized `step-worker.log` (2 MiB auto-rotation; never prompts, output, or credentials) |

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

Only `prompt` and `cwd` are required. Unknown properties, blank prompts, blank/whitespace-only models and prompts starting with `@` are rejected (`INVALID_ARGUMENT`). The CLI treats `--` as the end of options but still expands leading `@file` references. Use task text such as `Review the file src/server.mjs` instead. When `STEPFUN_ALLOWED_MODELS` is set, the base model (after stripping any `:level` suffix) must belong to that allowlist. Optional `effort` (compatibility alias `thinking`) accepts `off | minimal | low | medium | high | xhigh | max`.

Effort precedence: explicit `effort`/`thinking` > recognized `:level` suffix on selected model > concrete `STEPFUN_DEFAULT_EFFORT`/`STEPFUN_DEFAULT_THINKING` > CLI default. When `STEPFUN_DEFAULT_EFFORT=auto`, `tools/list` signals `mode: auto` so Gemini selects `effort` per task while keeping the canonical `effort` schema unchanged. When `params._meta.progressToken` is provided, sanitized `notifications/progress` events (`queued`, `started`, safe CLI milestones, heartbeats) are emitted.

Host-namespaced tools follow `<plugin-name>_<server-name>` (typically `antigravity-stepfun_stepfun`); logical tool names remain `stepfun_delegate` and `stepfun_status`.

| Profile | CLI tool policy | Retry eligibility |
| --- | --- | --- |
| `read-only` (default) | `--tools read,grep,find,ls` | Eligible when `STEPFUN_ENABLE_RETRY=true` |
| `workspace-write` | `--tools read,grep,find,ls,edit,write` | Never retried; serialized across overlapping paths |
| `full` | `--tools read,grep,find,ls,edit,write,bash,powershell` | Never retried; serialized across overlapping paths |

`full` requires explicit `approvalMode: "allow"`; the Antigravity hook also returns `force_ask` for one-time confirmation. It does not auto-add workspaces for `full`: configure the root in Settings before confirming. The native `edit`/`write` tool set is retained for CLI compatibility. Do not assume the stale-write checks of newer Step-specific `edit_file`/`write_file` tools; review diffs and test after writes.

### `stepfun_status`

Accepts `{}` only and invokes `step auth check --provider step --json --no-refresh`. Has an independent active-call cap (4) so it is never blocked when `stepfun_delegate` reaches its 20-call saturation cap. A successful check requires an explicit ready state or a true authentication flag. Only whitelisted fields (`authenticated`, `loggedIn`, `isAuthenticated`, `provider`, `authType`, `status`, plus read-only `allowedModels` and `defaultModel` when an allowlist is set, and `defaultEffort` for a concrete configured level — omitted when `auto`) can appear in `result`. Unauthenticated states (such as `not_ready`) map to `AUTH_REQUIRED` without leaking `reason`, account, email, token, or unknown fields.

## Result Contract, Lifecycle & SDK

Every tool call returns the unified `Result` envelope (`schemaVersion: "1"`) identically in `content[0].text` and `structuredContent`.

- **Concurrency & write locks**: `stepfun_delegate` calls beyond `STEPFUN_MAX_CONCURRENCY` wait in a FIFO queue bounded by `timeoutMs` and client cancellation (`meta.attempts: 0`). Write profiles (`workspace-write`, `full`) serialize on overlapping canonical `cwd` paths.
- **CLI output**: accepts single JSON objects, unambiguous JSONL, and real Step Code JSONL ending in `agent_settled` or non-retry `agent_end`; streaming folding drops ephemeral intermediate `thinking`/`toolCall`/`tool_execution_*` events before `STEPFUN_MAX_OUTPUT_BYTES` checks and extracts only final assistant text.
- **Process lifecycle**: `stdio: ["ignore", "pipe", "pipe"]` prevents stdin hangs. Timeout, output limit, cancellation, and stdin EOF send `SIGTERM`, escalating to `SIGKILL` after 2 seconds (process group on POSIX).
- **SDK**: Zero-dependency Node.js ESM SDK in [`sdk/`](sdk/index.mjs) (`connect()`, `McpClient`, `PendingCall`, `McpClientError`, `SDK_ERROR_CODES`, and contract types). Run `node sdk/examples/usage.mjs` to exercise it against a fake server.

## Development & Release

Run verification from `antigravity-stepfun/`:

```sh
npm run check
npm test
npm run test:integration
npm run bench
npm run package:release
```

`npm run package:release` generates `dist/` archives, `RELEASE_NOTES.md`, `test-report.json`, and `SHA256SUMS` (`"private": true`; **no `npm publish` has been executed**). The v0.1.1 release previously passed Linux Desktop **Step Worker Settings** UI / `/step-worker` and local `step` CLI smoke runs. Recheck the updated Sidecar in Desktop before release; Windows descendant-process cleanup, isolated `full` profile, macOS/Windows Desktop UI, and real-account billing/savings remain unverified.
