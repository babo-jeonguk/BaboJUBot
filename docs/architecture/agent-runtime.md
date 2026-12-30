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

#### Connections, Concurrency, Sessions, and Dispatch

- **Connection Registry & Selection:** The server registers named Provider connections; admission pins the Agent's connection and Model onto the Run, and that connection's adapter executes it. Distinct connection IDs of the same adapter type are independent connections.
  - Lead connection/Model: selected during Organization creation (copies global Lead defaults if omitted).
  - Worker connection/Model: proposed by Lead (empty locks to global Worker defaults at request time) and confirmed per Worker on Approval—or applied immediately when `작업자 추가` Approval Policy is off.
  - Post-creation edits are Owner-only and take effect on the next Run.
- **Per-Connection Concurrency Limit:** Default 2 (`0` = unlimited). Admission locks the Agent row followed by the connection limit row, counts active Runs, and leaves Wakes pending when at capacity. Lowering the limit never cancels running Runs; saving Run completion or raising the limit nudges waiting Agents on that connection (FIFO order not guaranteed).
- **Session Management:** Sessions are stored per `(Agent, Task)`. Admission selects the Task session when all admitted Wakes belong to one Task, and the Agent session otherwise. If the session's recorded instruction bundle version or connection differs from the current Run, admission clears the session state before invoking the Provider (handling Providers that cannot swap instructions on resume and preventing cross-connection reuse). Changing an Agent's connection clears all of its sessions and increments a generation counter so late completions from pre-change Runs cannot resurrect old sessions.
- **`실행 중 끼워 넣기`:** Persists the message and Wake first, selects the active target Run, then invokes the adapter post-commit and records accepted (bound to that Run) or declined (reverts to `Queued Message`). While steering is in flight, no subsequent Run may admit that Wake.
- **Readiness Checks:** Stored as global state decoupled from Run admission; only the most recently started check's result is persisted.
- **Assembly vs. Dispatch Split:** A dedicated server assembly module builds the Run request; the dispatcher handles only Provider invocation, cancellation, and termination persistence.
- **Adapter Contract Tests:** Every Provider adapter passes a shared contract suite verifying cancellation (`cancelled` within timeout), silence after return, activity/termination schemas, token non-exposure, and parity between declared capabilities and behavior. Phase 1 validates the full contract against the fake Provider before Phase 2 attaches real Providers. Real model calls require prior account, credential, and cost authorization.

## Provider Registry, Capabilities, Sessions, and Usage

- **Registry & Defaults:** Supports multiple named Provider connections (`BABOJUBOT_PROVIDERS` for real CLIs; `pnpm dev` registers `가짜 프로바이더`; E2E runs `BABOJUBOT_FAKE_PROVIDERS=2`). Each connection provides a model list, falling back to its fixed built-in list when fetching fails or returns empty. Global Settings configures Lead and Worker default Provider/Model (empty Model = `기본 모델`). Client-side validation catches unknown connections/models before sending, focusing the first invalid field; on stale-list `422`, refetches lists and highlights the field. Network and server failures display as a form-level notice below the form rather than bound to a field.
- **Lead & Worker Selection:** Lead copies global Lead defaults on creation. Lead queries `list_providers` (returns Worker defaults, connection names, model lists, and readiness status—never concurrency limits) to propose Worker Providers/Models. Omitting Provider freezes current global Worker defaults into the proposal; specifying a Model without a Provider, or an unregistered connection/Model, returns `422` (`unknown_provider` / `unknown_model`). Approval Detail and Inbox Detail let the Owner override per Worker (`choices` → `decidedWorkers`), validating only cells changed by the Owner (matching the server), offering a revert control alongside the `변경` badge, and persisting drafts across navigation (channel replies accept the same `choices`). Network, server, already-decided, and aborted-organization errors on the decision form display as a form-level notice below the form rather than bound to a field. The Lead's original request stays intact; after decision, each Worker displays `Lead 제안` and `결정` side by side with `변경` only on overridden cells.
- **Agent Switch & Concurrency:** Only the Owner changes an Agent's Provider/Model under Agent Detail › `프로바이더` (`agent.provider_changed`, applies next Run; switching Provider resets Model to `기본 모델` and clears all sessions; changing Model alone keeps sessions). Run list rows and Run Detail display the `프로바이더 · 모델` pinned at admission. Per-connection concurrency limit (default `2`, `0` = unlimited) applies across Organizations; global setting updates emit `settings_changed` without org Event rows.
- **Capabilities, Readiness, and Sessions:**
  - Adapters must explicitly declare all capability flags (missing flags fail server startup), verified behaviorally by `@babojubot/runtime/runtime-contract` (`describeRuntimeContract` checks real session memory isolation and steered-message effect on replies).
  - Model-free readiness checks store `준비됨`, `준비안됨`, or `알수없음` plus reason code on startup, Global Settings open, `다시 확인`, and login-required Run failure (non-blocking; never falls back to another connection). Global Settings shows `로그인 명령 복사` only when reason is missing product login; badges also show on creation/approval/agent forms (`준비안됨` remains selectable).
  - Sessions key by `(Agent, Task)` (Task session if all Wakes target one Task, else Agent session) and reset on connection or instruction bundle version mismatch, and resume only in the execution (`격리 실행` or this computer) that made them ([providers.md](../providers.md#per-organization-product-folders)); unresumable sessions fall back to a fresh session within the same Run with an activity note.
- **Usage Reporting:** Run Detail `사용량` shows input, output, cache-read, cache-write tokens (non-negative safe integers) and estimated cost (`추정`, non-negative finite number) or muted `보고 안 됨`. Invalid, overflowing, or regressive cumulative values null out only the affected metric (and dependent derived metrics like uncached input), logging the reason to server logs without failing the Run or losing session/termination state; once tainted by an invalid value, a cumulative sum never recovers even if later values are valid. Termination-contract violations outside usage are still recorded as Run failures. Cancelled/empty Runs record partial usage under the same rules. `BABOJUBOT_FAKE_PROVIDER_SETTINGS` configures fake Provider capabilities (E2E `fake-2` disables steering and product login).
- **Tool Registry & Language:** Single tool registry drives HTTP routes, MCP, fake tool client, and Role/Stage gating (the "currently available tools" list is computed by the same predicate though not yet injected into Run requests). Agent instructions and tool descriptions are English; Owner-facing records are instructed in Korean.
