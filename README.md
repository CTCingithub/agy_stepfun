# agy_stepfun

Gemini orchestrates coding work in Antigravity and delegates heavy tasks to the local Step Code CLI / StepFun provider. This repository is a routing mechanism, not a guarantee of Gemini-credit savings.

## Current contract and invocation boundary

- Public contracts are frozen at **1.3.0**; the unified Result keeps `schemaVersion: "1"`.
- The only runtime is `antigravity-stepfun/src/`, entered through `src/server.mjs`. Historical race/candidate directories and root selectors are retired and must not be restored.
- StepFun tools may be called **only after the user explicitly types `/step-worker`**. The plugin combines a `PreToolUse` slash gate, a single-line rule, and an on-demand skill; the gate covers direct tool calls and lazy `call_mcp_tool` calls.
- Gemini chooses `model` from `STEPFUN_ALLOWED_MODELS` and sets canonical `effort` (`off | minimal | low | medium | high | xhigh | max`). `thinking` / `STEPFUN_DEFAULT_THINKING` are compatibility aliases only.
- `stepfun_delegate` is limited by `STEPFUN_MAX_CONCURRENCY` (default `2`, range `1..20`), queues excess work FIFO, and serializes `workspace-write` / `full` calls whose canonical paths overlap. `stepfun_status` bypasses the delegate queue.
- Desktop native mode uses `mcp_config.json`; Agent Plugins Spec mode uses `mcp.json`. Both start the same `src/server.mjs`.
- Real Step Code CLI JSONL events are parsed through `agent_settled` or non-retry `agent_end`. Authentication `not_ready` maps to `AUTH_REQUIRED`; status results expose only safe whitelist fields and never `reason`, account, email, token, or unknown fields.

## Antigravity Desktop

Use **Antigravity Desktop App v2.5+** (v2.25.0+ recommended). You can either install `antigravity-stepfun/` from **Customizations > Installed** in Desktop App, or run the cross-platform `node` CLI [`antigravity-stepfun/scripts/manage-plugin.mjs`](antigravity-stepfun/scripts/manage-plugin.mjs) directly (first `cd antigravity-stepfun`).

### Windows (PowerShell)

Target path: `%USERPROFILE%\.gemini\config\plugins\antigravity-stepfun\` (global) or `<workspace>\.agents\plugins\antigravity-stepfun\` (workspace). Quit Antigravity Desktop App before running `upgrade` or `uninstall` so locked files do not block replacement.

```powershell
cd antigravity-stepfun

# Global install
node scripts\manage-plugin.mjs install --models "step-3.5-flash" --roots "C:\path\to\workspace" --pin-node

# Workspace-only install
node scripts\manage-plugin.mjs install --scope workspace --workspace "C:\path\to\workspace" --models "step-3.5-flash" --pin-node

# Upgrade (preserves existing mcp_config.json / mcp.json / hooks.json env & pinned command)
node scripts\manage-plugin.mjs upgrade

# Or self-upgrade directly from inside the installed folder
node "%USERPROFILE%\.gemini\config\plugins\antigravity-stepfun\scripts\upgrade.mjs"

# Inspect installed status & non-sensitive configuration
node "%USERPROFILE%\.gemini\config\plugins\antigravity-stepfun\scripts\manage-plugin.mjs" status

# Uninstall
node scripts\manage-plugin.mjs uninstall
```

### macOS

Target path: `~/.gemini/config/plugins/antigravity-stepfun/` (global) or `<workspace>/.agents/plugins/antigravity-stepfun/` (workspace). `--pin-node` is recommended on macOS because Finder-launched apps usually do not inherit Homebrew or NVM `PATH`; if `step` lives outside default paths (e.g. Homebrew), also pass `--step-bin /opt/homebrew/bin/step`.

```bash
cd antigravity-stepfun

# Global install
node scripts/manage-plugin.mjs install --models "step-3.5-flash" --roots "/Users/you/projects/my-repo" --pin-node

# Workspace-only install
node scripts/manage-plugin.mjs install --scope workspace --workspace /Users/you/projects/my-repo --models "step-3.5-flash" --pin-node

# Upgrade (preserves existing mcp_config.json / mcp.json / hooks.json env & pinned command)
node scripts/manage-plugin.mjs upgrade

# Or self-upgrade directly from inside the installed folder
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/upgrade.mjs

# Inspect installed status & non-sensitive configuration
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/manage-plugin.mjs status

# Uninstall
node scripts/manage-plugin.mjs uninstall
```

### Linux

Target path: `~/.gemini/config/plugins/antigravity-stepfun/` (global) or `<workspace>/.agents/plugins/antigravity-stepfun/` (workspace). Pass `--pin-node` if your Node binary comes from NVM, Volta, or fnm.

```bash
cd antigravity-stepfun

# Global install
node scripts/manage-plugin.mjs install --models "step-3.5-flash" --roots "/home/you/projects/my-repo" --pin-node

# Workspace-only install
node scripts/manage-plugin.mjs install --scope workspace --workspace /home/you/projects/my-repo --models "step-3.5-flash" --pin-node

# Upgrade (preserves existing mcp_config.json / mcp.json / hooks.json env & pinned command)
node scripts/manage-plugin.mjs upgrade

# Or self-upgrade directly from inside the installed folder
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/upgrade.mjs

# Inspect installed status & non-sensitive configuration
node ~/.gemini/config/plugins/antigravity-stepfun/scripts/manage-plugin.mjs status

# Uninstall
node scripts/manage-plugin.mjs uninstall
```

Equivalent `npm run plugin:install -- ...`, `npm run plugin:upgrade -- ...`, and `npm run plugin:uninstall -- ...` aliases also invoke `node scripts/manage-plugin.mjs`. Each installed plugin directory is self-contained with its own `scripts/upgrade.mjs`, `scripts/manage-plugin.mjs`, `scripts/release-files.mjs`, and `.install-meta.json` (recording the source path so `scripts/upgrade.mjs` can upgrade in-place, and `--pin-node` pins both MCP configs and `hooks.json`). `agy` is optional, not required. Fully quit and restart Antigravity Desktop App after install, upgrade, or uninstall. See [the plugin guide](antigravity-stepfun/README.md) for all flags, MCP environment configuration, tool namespaces, permission boundaries, and the Desktop UI acceptance checklist.

## Repository layout

- **Antigravity Desktop Settings UI**: Includes a bundled `Step Worker Settings` Sidecar Web UI (`sidecars/stepfun_settings/`, default English with `简体中文` switcher) so you can configure allowed models (free-form tags), default effort, max concurrency, allowed workspaces (plus auto-allow on first `/step-worker` in a new project), and inspect/clear `${PLUGIN_DATA}/logs/step-worker.log` directly inside Desktop (Aux Pane) with live hot-reload.
- `antigravity-stepfun/` — Antigravity Agent Plugin (`plugin.json`, `hooks.json`, `hooks/slash-gate.mjs`, `sidecars/stepfun_settings/`, `rules/AGENTS.md`, `skills/step-worker/SKILL.md`, `assets/logo.svg`), single MCP stdio server (`src/`), SDK (`sdk/`), contracts (`contracts/`), release packaging (`scripts/`), tests, examples, and documentation.
- `doc/PLAN.md` — authoritative architecture, current state, verification record, and remaining acceptance work.

## Verification and release boundary

`npm run check`, `npm test`, `npm run test:integration`, and `npm run bench` validate the single runtime, contracts, SDK, examples, and release entry points. Existing local release archives are under `antigravity-stepfun/dist/`; **nothing has been published with `npm publish`**.

Antigravity Desktop UI installation/approval behavior, real-model end-to-end delegation, Windows descendant-process cleanup, and real-account billing or savings ratios remain **unverified**. See [`doc/PLAN.md`](doc/PLAN.md) and [`antigravity-stepfun/docs/testing.md`](antigravity-stepfun/docs/testing.md) for the exact boundary.
