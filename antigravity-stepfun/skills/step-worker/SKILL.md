---
name: step-worker
description: ONLY use when the user explicitly types /step-worker. Delegate coding tasks to StepFun with chosen model and effort.
disable-model-invocation: true
compatibility: Antigravity with Step Worker MCP enabled, Node.js 24+, and an authenticated Step Code CLI.
---

# `/step-worker` Delegation Workflow

Only run `stepfun_*` tools when a line of the user's message starts with `/step-worker` or a direct request to run it. Do not treat quotations, examples or negations as requests.

1. **Pick model & `effort`**:
   - Choose `model` from the allowed list shown on `stepfun_delegate.properties.model` (or call `stepfun_status` `{}` once if unclear). Honor any model/effort the user typed after `/step-worker`.
   - Check `stepfun_delegate.properties.effort` for the active effort mode: if `mode: auto` (Decided by Gemini), set `effort` by task complexity (`low`/`minimal` for lookups or small edits, `medium` for routine coding/test fixes, `high`/`xhigh`/`max` for complex debugging or multi-file refactors); if a configured default is shown, omit `effort` unless the user explicitly specified one.
2. **Scope & context hygiene**:
   - Set `cwd` to an absolute directory inside `STEPFUN_ALLOWED_ROOTS`. Start `prompt` with task text, not an `@file` reference; the CLI would read the file before applying the tool profile.
   - Use `profile: "read-only"` (`approvalMode: "deny"`) for analysis; `profile: "workspace-write"` (`approvalMode: "allow"`) for scoped edits; `profile: "full"` (`approvalMode: "allow"`) only when shell commands are needed. Explain the command and scope: the Antigravity hook requests one-time confirmation for every `full` delegation. For a new project, ask the user to add the root in Settings first; `full` does not auto-add it.
   - Set `timeoutMs` according to task scope: keep default `120000` for routine queries/small edits; raise to `300000`-`600000` for `high`/`xhigh`/`max` multi-file refactors or test runs.
   - Instruct StepFun in `prompt` to return a concise structured summary (changed files, key findings, verification commands/results) rather than dumping full file contents. Each delegation runs stateless (`--no-session`), so pass relevant file paths or diff context on follow-ups.
3. **Verify & handle errors**:
   - After `workspace-write`/`full`, review `git diff` and run targeted verification in Gemini before reporting completion. If another StepFun turn is needed after a clarifying reply, remind the user to include `/step-worker` again.
   - `AUTH_REQUIRED` -> ask user to run `step login`; `PATH_NOT_ALLOWED` -> check `STEPFUN_ALLOWED_ROOTS`; disallowed `model` -> retry with an allowed model. Users can configure models, concurrency, and roots live via `[Step Worker Settings](sidecar://antigravity-stepfun/stepfun_settings/ui.html)`.
