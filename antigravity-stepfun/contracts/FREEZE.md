# Public Contract Freeze

- Freeze date: 2026-12-01
- Status: Accepted and frozen
- Contract version: 1.3.0
- Decision owner: linche (captain / integration)

## Acceptance (historical record, 2026-12-01)

The user confirmed that the public contract tool descriptions match Chen Mo's specification and accepted the public contract.

Canonical tool order and descriptions:

1. `stepfun_delegate` — "Run a coding task with the StepFun CLI under an explicit tool and approval policy."
2. `stepfun_status` — "Check StepFun authentication status without refreshing or exposing credentials."

The accepted error-code set is exactly:

`INVALID_ARGUMENT`, `CONFIG_ERROR`, `PATH_NOT_ALLOWED`, `CLI_NOT_FOUND`, `CLI_START_FAILED`, `CLI_EXIT_NONZERO`, `TIMEOUT`, `CANCELLED`, `OUTPUT_LIMIT_EXCEEDED`, `PROTOCOL_PARSE_ERROR`, `AUTH_REQUIRED`, `AUTH_CHECK_FAILED`, `INTERNAL_ERROR`.

Acceptance evidence (historical counts from the freeze date, not the current test baseline):

- `npm run check:contracts`: passed; 9 schemas, 2 tools, 13 error codes, generated types synchronized.
- `npm run test:contracts`: 10/10 passed.
- Existing `npm test`: 43/43 passed.

## Compatibility update 1.1.0

- Added optional `stepfun_delegate.thinking` with exactly `off | minimal | low | medium | high | xhigh | max`; there is no schema default.
- Added model `:thinking` suffix selection and `STEPFUN_DEFAULT_THINKING`; explicit `thinking` takes precedence. Suffix-only selection preserves `--model model:high` without `--thinking`; explicit thinking strips a recognized suffix and emits `--model <base> --thinking <value>`.
- Result `schemaVersion` remains `"1"`; server/plugin/package versions remain `0.1.0`. Existing clients remain compatible; older clients cannot request the new field.
- Historical `candidate-a/` and `candidate-b/` are outside this update and have no current runtime semantics.

## Compatibility update 1.2.0

- Added safe `status?: string` field to `StatusResult` (`contracts/schema/status-result.schema.json` and `contracts/generated/types.d.ts`) to surface the ready state reported by `step auth check --provider step --json --no-refresh` (`"ready"`) without exposing `reason`, `account`, `email`, or credentials.
- Result `schemaVersion` remains `"1"`; server/plugin/package versions remain `0.1.0`.

## Compatibility update 1.3.0

- Added optional canonical `stepfun_delegate.effort` (`off | minimal | low | medium | high | xhigh | max`, no schema default); `thinking` remains a compatibility alias. Tightened schema descriptions to minimize context overhead.
- Added optional read-only `allowedModels`, `defaultModel`, and `defaultEffort` fields to `StatusResult`.
- Result `schemaVersion` remains `"1"`; server/plugin/package versions remain `0.1.0`.

## Change control

The files defining the accepted contract are frozen. Historical A/B candidates have no current runtime role; SDK work, examples, and documentation must consume this single contract rather than introduce competing definitions.

Any later contract change must be adjudicated by linche and must include:

- A documented reason and compatibility impact.
- Updated schema, runtime constants, generated types, and contract tests in one change.
- A contract-version decision.
- Passing `npm run check:contracts`, `npm run test:contracts`, and `npm test`.

This record does not authorize changes to the frozen contract by itself.
