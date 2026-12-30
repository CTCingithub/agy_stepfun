# Step Worker (`antigravity-stepfun`)

English | [简体中文](README.zh-CN.md)

**Step Worker** is an Antigravity Agent Plugin + MCP stdio server that lets Gemini orchestrate coding work in Antigravity and explicitly delegate heavy tasks to your local Step Code CLI (`step`) via `/step-worker`.

> **Routing boundary**: Step Worker is an explicit task-routing mechanism, not a Gemini-credit savings guarantee. Gemini remains the orchestrator, reviewer, and final synthesizer. OAuth login, Step Plan subscription quota, and Open Platform API-key billing are separate channels; actual quota consumption must be measured on your own account and workload.

## Key Features

- **Explicit `/step-worker` Gate**: Start a line with the command or an explicit request such as `请运行 /step-worker`. Quoted examples, code fences and negations do not count. A `PreToolUse` hook covers direct and lazy `call_mcp_tool` calls. Each `full` delegation also requests one-time host confirmation.
- **Global Desktop Step Worker Settings Panel (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`)**:
  - Open directly in the Antigravity Desktop auxiliary pane (`+` menu or `sidecar://antigravity-stepfun/stepfun_settings/ui.html`).
  - Defaults to English with a persisted **简体中文** language switcher.
  - Manage free-form **Allowed Models** tags (auto-saved immediately), synchronized **Default Model** dropdown, **Default Reasoning Effort** (`Decided by Gemini (auto)`, `Follow Step CLI default`, or `off`..`max`), **Max Concurrency** (`1..20`), and **Allowed Workspaces**.
  - Inspect log path/size and clear sanitized operational logs (`${PLUGIN_DATA}/logs/step-worker.log`, 2 MiB auto-rotation) right inside the Advanced section.
  - With shared state, changes save to `${PLUGIN_DATA}/state/settings.json` and take effect on the next MCP call without rewriting the installed plugin. If the panel warns about private storage, changes are not visible to MCP.
- **Automatic Project Trust**: On the first `/step-worker` call in a new project, the hook trusts the host `workspacePaths` by default (`STEPFUN_AUTO_ALLOW_WORKSPACE=true`). For `full`, add the project in Settings first.
- **Safety & Reliability**:
  - Canonical `realpath` workspace containment checks (`PATH_NOT_ALLOWED` outside allowed roots) and explicit `profile` (`read-only`, `workspace-write`, `full`) / `approvalMode` (`deny`, `allow`) policies.
  - FIFO concurrency queue (`STEPFUN_MAX_CONCURRENCY`, default `2`, range `1..20`), serialized overlapping write locks, and an independent `stepfun_status` concurrency cap (4) so status checks bypass delegate saturation.
  - Streaming Step Code JSONL folding (`agent_settled` / non-retry `agent_end`), fixed-enum sanitized `stderr` hints, strict `stepfun_status` field whitelist (no `reason`, email, account, or tokens leaked), and zero credential storage.

## Quick Start

### Prerequisites

- **Antigravity Desktop App v2.5+** (v2.25.0+ recommended)
- **Node.js 24+**
- **Step Code CLI (`step`)** installed and authenticated on your machine (`step login`, verified with `step auth check --provider step --json --no-refresh`)

### Option A: Install from GitHub Release (`v0.1.1`)

Download `antigravity-stepfun-0.1.1.tgz` from [GitHub Releases](https://github.com/CTCingithub/agy_stepfun/releases/tag/v0.1.1), extract it, and run the cross-platform installer:

```bash
tar -xzf antigravity-stepfun-0.1.1.tgz
node package/scripts/manage-plugin.mjs install --pin-node
# Optional: pre-seed allowed models and workspace roots at install time
# node package/scripts/manage-plugin.mjs install --models "step-5" --roots "/path/to/workspace" --pin-node
```

### Option B: Install from Source

The current source is **0.1.2** (unpublished); the linked release above is **0.1.1**. This version stops rewriting the read-only plugin bundle when settings change.

```bash
git clone git@github.com:CTCingithub/agy_stepfun.git
cd agy_stepfun/antigravity-stepfun
node scripts/manage-plugin.mjs install --pin-node
# Or via npm script (also accepts optional --models "step-5" --roots "/path/to/workspace")
# npm run plugin:install -- --models "step-5" --pin-node
```

Alternatively, install `antigravity-stepfun/` directly from **Customizations > Installed** in Antigravity Desktop.

### Upgrade & Inspect Installed Plugin

Each installed plugin directory (`~/.gemini/config/plugins/antigravity-stepfun/` on Linux/macOS or `%USERPROFILE%\.gemini\config\plugins\antigravity-stepfun\` on Windows) is self-contained and includes its own upgrader and inspector:

```bash
# Self-upgrade in place (preserves env and pinned Node command)
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/upgrade.mjs

# Inspect installed status & non-sensitive configuration
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/manage-plugin.mjs status
```

Fully quit and restart Antigravity Desktop after installing, upgrading, or uninstalling. See [Desktop Installation & Configuration](antigravity-stepfun/docs/desktop-installation.md) for Windows PowerShell, macOS Homebrew, Linux, and workspace-scoped install commands.

## Usage

### 1. Invoke `/step-worker` in Chat

```text
/step-worker Check StepFun status and allowed models
/step-worker Use low effort in read-only mode to inspect src/server.mjs
/step-worker Fix the failing unit tests in antigravity-stepfun/test/
```

Without `/step-worker`, Gemini and the `PreToolUse` hook block all `stepfun_*` calls (including lazy `call_mcp_tool` invocations).

### 2. Configure Live in Step Worker Settings

Open **Step Worker Settings** from the Desktop auxiliary pane (`+` menu) or via `sidecar://antigravity-stepfun/stepfun_settings/ui.html`. By default, `Default Reasoning Effort` is set to **Decided by Gemini (`auto`)**, allowing Gemini to choose `effort` (`off | minimal | low | medium | high | xhigh | max`) dynamically based on task complexity unless you override it.

## Documentation & Repository Layout

- [`antigravity-stepfun/`](antigravity-stepfun/README.md) — Self-contained Antigravity plugin, MCP server (`src/server.mjs`), frozen public contracts (`contracts/`, version **1.3.0**, Result `schemaVersion: "1"`), zero-dependency SDK (`sdk/`), `hooks/`, `sidecars/stepfun_settings/`, `rules/`, `skills/`, tests, and release scripts.
- [Plugin Technical Reference](antigravity-stepfun/README.md) — Bundle architecture, MCP tool schemas, full environment variable reference, SDK API, and dev/release scripts.
- [Documentation Index](antigravity-stepfun/docs/README.md) (中文):
  - [Desktop Installation & Configuration](antigravity-stepfun/docs/desktop-installation.md)
  - [Contracts & Black-Box Matrix](antigravity-stepfun/docs/contracts-and-blackbox.md)
  - [Server Lifecycle & SDK Guide](antigravity-stepfun/docs/server-and-sdk.md)
  - [MCP Protocol Examples](antigravity-stepfun/docs/protocol.md)
  - [Security, Performance & Troubleshooting](antigravity-stepfun/docs/security-performance-troubleshooting.md)
  - [Testing & Verification Boundaries](antigravity-stepfun/docs/testing.md)

## Verification & Release Status

- **Published release**: [`v0.1.1` on GitHub Releases](https://github.com/CTCingithub/agy_stepfun/releases/tag/v0.1.1) (`antigravity-stepfun/package.json` is `"private": true`; nothing is published to npm).
- **Source 0.1.2**:
  - Automated `npm run check`, `npm test`, `npm run test:integration`, `npm run bench`, and `npm run package:release` suites (against fake CLI / local harness).
  - Recheck Sidecar token/Origin handling, shared state, `/step-worker` and `full` confirmation in the target Desktop host before upgrading.
- **Historical v0.1.1 only**: Linux Desktop settings UI, slash gate and real `step` CLI (`0.1.8`) status, read-only and temporary-repository workspace-write smoke runs.
- **Unverified**:
  - Windows descendant-process cleanup (Job Object / process tree), isolated `full` profile execution, macOS/Windows Desktop UI, and real-account billing or credit-savings ratios.
