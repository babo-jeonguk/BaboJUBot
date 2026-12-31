# Agent Runtime

## Features

Launches a Provider for an admitted Run, reports observable progress and settles termination. See the [adapter decision](../adr/0001-adapter-control-plane.md).

## Relationships

- **Control Plane** receives activity, usage, termination and authenticated tool calls.

### Control Plane to Agent Runtime: Runs

#### Run Contract

| Direction | Payload / Contract |
| --- | --- |
| Request | Identity (Organization, Agent, Run), per-run token, coalesced `Wake` reasons, assembled context bundle, instruction bundle version, workspace, Model (or Provider default), session state for the target session slot. |
| Progress | Observable activity event stream. Includes model reasoning only when publicly returned by the Provider. |
| Termination | Per-category usage (input, output, cache-read, cache-write tokens; estimated cost—each either a value or unreported), next session state or reset signal, summary, termination reason (distinguishing login-required failures). |
| Control | Cancel, in-run steer (when declared supported; returns accepted or declined). |
| Capabilities & Diagnostics | Declared support (steering, session resume, instruction refresh on resume, token/cost reporting, pre-compaction), model-free readiness check, product login command. |


### Connection selection

The server registers named [Provider connections](../providers.md). Two connections of the same adapter type have independent limits and sessions. Each connection falls back to its built-in model list when discovery fails or returns no models. An empty Model selects `기본 모델`.

```text
Global Lead defaults ──> Organization creation ──> Research Lead
Global Worker defaults ──> Lead proposal ──┬─> Owner decision ──> Worker
                                         └─> immediate addition when allowed
```

The Lead uses `list_providers` to see Worker defaults, connection names, models and readiness. Limits stay private. Omitting a Provider freezes the Worker defaults at proposal time. A Model without a Provider or an unknown selection fails validation. The Owner can override individual proposals during approval. Initial Research Approval is always required.

After creation only the Owner can change an Agent's selection. The new selection applies on the next Run. Switching connections resets the Model to its default and invalidates all sessions. A Model change alone preserves them.

### Admission and sessions

Admission pins the connection and Model to the Run. The assembly module builds the request. The dispatcher invokes the adapter, handles cancellation and persists termination.

- **Per-Connection Concurrency Limit:** Shared across Organizations. Default 2 (`0` = unlimited). Admission locks the Agent row followed by the connection limit row, counts active Runs, and leaves Wakes pending when at capacity. Lowering the limit never cancels running Runs; saving Run completion or raising the limit nudges waiting Agents on that connection (FIFO order not guaranteed).
- **Session selection.** When all admitted Wakes belong to one Task, use that Agent’s Task session. Otherwise use its Agent session. Resume only in the [execution environment](../providers.md#per-organization-product-folders) that created it.
- **Session invalidation.** Discard state on connection or instruction bundle mismatch. Changing connections advances a generation counter so late completions cannot restore stale state. If resume fails, start fresh within the same Run and record an activity note.
- **`실행 중 끼워 넣기`:** Persists the message and Wake first, selects the active target Run, then invokes the adapter post-commit and records accepted (bound to that Run) or declined (reverts to `Queued Message`). While steering is in flight, no subsequent Run may admit that Wake.

- **Steering boundary:** An accepted `실행 중 끼워 넣기` guarantees handoff to an active Run, not model incorporation if the Run finishes simultaneously. Missing ACK reverts the message to `Queued Message`, risking duplicate delivery on the next Run (Codex checks its transcript once for the message ID, but a message waiting behind a long tool call may not yet appear).
- Cancel-vs-Provider-registration race in `실행 중단` / `중단하고 보내기` is not reproduced in API tests.

### Adapter guarantees

Adapters declare every capability at startup. The shared contract suite checks cancellation deadlines, silence after termination, activity and termination schemas, token protection, session isolation and the effect of steering on replies.

Model-free readiness checks run at startup, on opening Global Settings, on explicit recheck and after a login-required failure. Only the most recently started check can update global readiness. Its result is advisory. It never redirects a Run to another connection.

- **Usage Reporting:** Run Detail `사용량` shows input, output, cache-read, cache-write tokens (non-negative safe integers) and estimated cost (`추정`, non-negative finite number) or muted `보고 안 됨`. Invalid, overflowing, or regressive cumulative values null out only the affected metric (and dependent derived metrics like uncached input), logging the reason to server logs without failing the Run or losing session/termination state; once tainted by an invalid value, a cumulative sum never recovers even if later values are valid. Termination-contract violations outside usage are still recorded as Run failures. Cancelled/empty Runs record partial usage under the same rules.
