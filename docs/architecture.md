# Architecture

Target module architecture, monorepo package boundaries, seams, product invariant enforcement, and implementation phases for BaboJUBot. Follows [GLOSSARY.md](../GLOSSARY.md), [ADRs](adr/), and the tech stack in [ADR-0004](adr/0004-paperclip-aligned-stack.md). Unresolved design questions live in [Deferred Decisions](#deferred-decisions).

## Modules

```text
+-------------------------------------------------------------------+
| Surface (Web Dashboard, Messaging Channels)                       |
|   No business rules; uses Control Plane commands + Event stream   |
+---------------------------------+---------------------------------+
                                  |
                                  v
+-------------------------------------------------------------------+
| Control Plane (Authoritative Research Record & State Mutator)     |
|   Enforces invariants, approvals, budgets, locks, Event log       |
+----------------+----------------------------------+---------------+
                 |                                  |
                 v                                  v
+---------------------------------+  +------------------------------+
| Memory Port                     |  | Agent Runtime                |
|   Org/Agent recall over         |  |   Provider & Job Runner      |
|   Research Records              |  |   adapters (no built-in loop)|
+---------------------------------+  +--------------+---------------+
                                                    ^
                                                    | loaded at Run assembly
                                     +--------------+---------------+
                                     | Research Harness             |
                                     |   Roles, Souls, Skills,      |
                                     |   Flow Templates (versioned) |
                                     +------------------------------+
```

| Module | Responsibility |
| --- | --- |
| Surface | Web dashboard and messaging channels. Contains no business rules; uses the same Control Plane command path and Event stream. |
| Control Plane | Single authoritative owner of the `Research Record` and all state mutations: Organizations, Agents, Tasks, messages, `Approval`s, budgets, `Research Map`, `Artifact`s, `External Job`s, `Owner To-do`s, `Event` log, and product invariant enforcement. |
| Agent Runtime | Delegates `Run`s and External Jobs to external execution backends. No custom in-process agent loop ([ADR-0001](adr/0001-adapter-control-plane.md)). |
| Memory Port | Recall layer over the Research Record. Storage engine and retrieval techniques are deferred to Phase 4. |
| Research Harness | Version-controlled research methodology assets and specialized tools. Agents own research judgment. |

Requirement mapping: (1) research environment → Control Plane, Agent Runtime, and Memory Port; (2) research harness → Research Harness; (3) observability and Owner intervention → Surface.

## Package Layout

Live implementation details are documented in [current-implementation.md](current-implementation.md); source files and test locations are indexed in [code-map.md](agents/code-map.md).

| Location | Contents | Module |
| --- | --- | --- |
| `apps/server` | HTTP and WebSocket API, Run admission/dispatch. Single process in Phase 1; worker process split deferred until needed. | Control Plane, Agent Runtime |
| `apps/web` | Web dashboard. Renders long Agent/Owner prose as GFM via `react-markdown`, `remark-gfm`, and `remark-breaks` (MIT); never renders raw HTML. | Surface |
| `packages/core` | Lifecycle, `Approval Policy`, and organization-boundary domain rules. Zero web-framework or DB dependencies. | Control Plane |
| `packages/contracts` | Per-seam Zod schemas (Control Commands, Owner Messages, Events, Runs, Organization tools), pure shared web/server decision helpers (e.g., `ownerActions` aligning composer buttons with server rejections), intent-explicit error-discard helpers (`failure.ts`), and the one entry every product diagnostic line goes through (`diagnostic.ts`), shared across all packages. | All seams |
| `packages/db` | Drizzle schema and migrations. | Control Plane |
| `packages/runtime` | Provider adapters (starting with fake), job runner adapters, channel adapters, Run transcript/state persistence, and `Server Restart` recovery. | Agent Runtime, Surface |
| `packages/files` | Safe file/folder access for untrusted mutable locations: `openRegularFile` (rejects symlinks/FIFOs/swaps, classifies open errors), `inFolder` (step-by-step verified traversal in-server; directory handles on Linux), `enterFolder` (pins working directory in a separate process), `sameEntry` (file identity check), `publishFile` (atomic temp-file write + rename with failure cleanup), `removeConfirmed` (rename to private name, verify identity, restore on mismatch), and `pipeWriters` (whether any process holds the writing end of a named pipe; `openPipeReader` with `openedPipeWriters` still tells after the pipe is removed; `openPipeWriter` holds that end). Used by workspace identity markers, Artifact reads, runtime login files, per-organization product folders, Antigravity config cleanup, and looking at whether anything holds the data folder of embedded Postgres. | Foundation (all modules) |
| `packages/process` | Process spawn and teardown foundation: `launchTree` and `runTree` (paired spawn + tree `stop()`), `runCommand` and `readCommand` (bounded short commands: exit only, or an output that is an answer only once it closed), cross-OS per-run `Supervisor` (Rust, `packages/process/supervisor`), restart-recovery cleanup via Supervisor, `Clock`, and shared test-cleanup helpers. | Foundation (all modules) |
| `harness/` | Role, Soul, Skill, `Research Flow Template`, and research philosophy assets. | Research Harness |

Phase 1 Memory Port consists of a `core` interface and a minimal `db` implementation.

### Package Boundaries and Entry Points

- **Exported entry points only (`product/package-entry-only`):** Cross-package imports must use the package name and an entry point declared in `package.json` `exports`. Relative paths into another package (including its entry file) and unexported subpaths are blocked across product code, dev scripts, tests, and configs. Self-imports by package name also resolve exclusively through `exports` (matching Node.js self-reference). Ownership-grouping rules (such as group teardown) evaluate the resolved target file rather than path spelling. When a needed symbol is missing from an entry point, add a meaningful export (or a test-only export).
- **Layer import scoping (`product/package-import-scope`):** Restricts which entry points each layer may import, evaluated by resolved target file. A package's own product code importing its entry file by package name or relative path follows the same allowlist, while relative imports of internal modules re-exported by the entry point remain allowed.
- **Lightweight failure entry point:** `@babojubot/contracts/failure` exports only failure-classification helpers so lightweight spawned test scripts avoid loading Zod schemas.
- **Diagnostic entry point:** `@babojubot/contracts/diagnostic` writes one line per diagnostic, `[group.event] fixed text {fields} (cause code)`. A cause that combines several failures gives their codes joined as `A+B`. It depends only on `failure.ts`, so helper processes can load it too.
- **DB entry points:** `@babojubot/db` (product code), `/testing` and `/test-cluster` (tests), `/admin` (`withClient`, `agentSessions`, `ephemeralCluster` for incident reproduction and live-model test scripts; for tools that wait on embedded Postgres, its stop/start limits such as `fastStopGraceMs` and `startLimitMs`, and `awaitClusterUse`, which tells whether anything still holds its folder, with `notReleased`, which picks the answers that keep a folder), and `/cluster-use` (`openClusterUse`, the same check for tests that go on looking after the folder is removed). The web E2E tests take only these three functions. Product code may import only `@babojubot/db`.
- **Runtime entry points:** `@babojubot/runtime` (product code), `/testing` and `/runtime-contract` (tests), and `/docker-fixture` (the script that prepares the Docker test image). `@babojubot/db` never imports `@babojubot/runtime`, even in tests.

### Process and Files Dependency Direction

```text
(arrows point from dependent to dependency)

apps/server ──> @babojubot/db ─────────┐
     │                                 v
     ├──> @babojubot/runtime ──> @babojubot/process ──> @babojubot/contracts
     │           │                                             ^
     └───────────┴──> @babojubot/files ────────────────────────┘

@babojubot/db ──> @babojubot/files
```

- `@babojubot/process` depends only on `@babojubot/contracts` and `which`; `runtime`, `db`, `server`, and dev scripts depend on it.
- `@babojubot/files` depends only on `@babojubot/contracts/failure` and `/diagnostic` (so it can run inside separate helper processes) and exposes a single entry point, `@babojubot/files`. Any open of a path modifiable by an untrusted party (such as an isolated Agent) must go through `@babojubot/files`; `product/no-own-untrusted-open` blocks a copy of its no-follow and identity checks outside, not a plain open. Tests use only `@babojubot/process` cleanup helpers.

| `@babojubot/process` Entry Point | Exports | Allowed Consumers |
| --- | --- | --- |
| `@babojubot/process` | `launchTree`, `runTree`, `runForAnswer`, `unconfirmedEnd`, `TreeLaunchRefused`, `prepareSupervisor`, `ensureSupervisor`, `requireSupervisor`, `runCommand`, `readCommand`, `boundChild`, `Clock`, `pauseOn`, `repeatOn`, `realClock` (in product code, chosen only by `apps/server/src/main.ts` and handed on as `clock`) | Product code, dev scripts, tests |
| `/remove-folder` | Folder deletion (retries transient Windows locks only), and which file failures are transient | Product code, dev scripts, tests |
| `/test-cleanup` | Test process and folder cleanup (`folderRemoval`, `awaitedLater`, `endLifeline`, etc.), the wait for a server state through its organization Events (`readOnEvent`), and dev-script waits (`pollFor`, `boundedBy`, `ownedUntil`, `observeWithin`) | Dev scripts, tests |
| `/owned-test` | `ownedTest`: one node:test test as one round of a tiered owner, refused (with the same `suiteRefusal` as Vitest) unless the node runner's suite context covers its tier | node:test tests |
| `/launcher-setup-node` | Per-file Supervisor setup for node:test files (a `before` hook bounded by `suiteSetupMs`) | node:test tests |
| `/test-tiers` | Derived test time limits and the CI step formula (`ciStepMs`, `suiteSetupMs`, tier values), the node runner's suite context variable (`suiteContextVariable`); not the margin | Test configs, suite definitions, the node runner, the CI gate |
| `/test-runner-adapter` | Opening and closing tiered owner rounds (`tieredRounds`, `roundRecord`, `runnerTimeoutRefused`) | Runner adapter modules only (Vitest `testFolders({ tier })`, `ownedTest`, the web Playwright owner fixture) |
| `/lifelines`, `/lifeline-holder` | Seeing and requesting the end of a program that is not your child through a connection it holds until it ends (the watching side, the holding side) | Dev scripts, tests |
| `/testing`, `/test-support`, `/launcher-setup` | Vitest helpers (`testFolders`, `ownedConnect`, etc.), non-Vitest environment/clock helpers (`probeEnvironment`, `fileLinks`, `commandFailure`, `manualClock`, `watchDiagnostics`), test deadline tiers and stage timeout failures (`StageTimeout`, `stagesOf`, `testBudgetOf`), per-test-file Supervisor setup | Tests |
| `/call-arming`, `/fs-swap` | Product-call fault injection and Run attribution: `callArming` (scoped to test cleanup), `callAttribution` (unbounded), `armSwap` (scoped to test cleanup), `swapAfter` | Tests |
| `/swap-race` | Swapping a path at a chosen file operation of a child program: `swapRacePreload` (loaded before the program), `swapRaceRounds` (fails when a planned swap did not happen), `plannedStepsPreload` (runs planned steps before or after one chosen file operation) | Tests |
| `/test-needs` | The closed table of behaviours a test may need, the record a skipped test leaves (`absenceOf`, `skipText`), and the verdict on a reported skip (`skipProblems`) | Runner entries (`needs` of `/testing` and `/owned-test`, the web `requires`), the report checkers, tests |
| `/run-folder` | The test run folder for folders a test keeps on purpose (`acquireRunFolder`, `testRunFolder`, `refuseRealUserInRunFolder`) and the Vitest globalSetup `setup` that creates and removes it | Tests |
| `/separate-cleanup` | A cleanup chain kept apart from the round's other resources (`separateCleanup`) | Test helper files that own one run's resources (test files outside `db` and `process` cannot import them) |
| `/recovery` | Supervisor cleanup of what an ended Run left (`cleanThroughSupervisor`, by the Run's marker and recorded Supervisor), which answers what was confirmed (`ended`, or only `supervisor-gone` on Windows), and this boot's ID | Runtime restart recovery (`providers/recovery.ts`) and tests only |

All other callers terminate spawned process trees solely through the `stop()` handle returned at launch.

A cleanup that ends what a Run left accepts only a Run that has ended: `LeftRun`, made by `unconfirmedEnd` when a stop is refused, or a record an earlier server wrote. A live Run of this server has neither, so a recheck cannot end it.

The supervisor acts through the identity it owns. Test and development observers do not regain that authority from a record. Embedded Postgres follows the same rule: its supervisor is the only one that stops it, and a start that finds the data folder still held waits for it to be let go, without signalling its holder, and refuses only when it did not see that in time. That supervisor holds the folder's stream together with Postgres until its stop is over, so a folder it is still working on is seen as held. Whether a folder that was let go can be used is answered by the new Postgres becoming ready.

## Seams

### Surface to Control Plane

#### Inbound: Control Commands, Messages, Edits, and Queries

- **Control Commands:** Approve, reject, or request revision; review results and confirm `Final Completion`; pause, resume, or abort an Agent or Organization; `Stop Run`; update budgets or `Approval Policy`. Take effect immediately and write an audit record.
- **Owner Messages:** Lead `Conversation`s and Task comments. Delivery modes:
  - `줄 세우기` (default): admitted on the next Run.
  - `실행 중 끼워 넣기`: Lead Chat only when the active Run's Provider supports steering; falls back to `줄 세우기` if declined.
  - `중단하고 보내기`: records a Stop Run command and the message separately; the next Run admits only this message.
  - `실행 중단`: message-free Control Command that cancels the active Run without pausing.
  - `Queued Message`s (not yet admitted to a Run) support `고치기` (in-place edit preserving queue position and delivery mode while logging previous text in an Event), `취소` (kept in storage but removed from Conversation and Lead context), and `지금 보내기` (promotes to `중단하고 보내기`). Each Lead caps queued messages at `maxQueuedMessages` (20) across all Conversations (`queue_full`). Closed Organizations (aborted or completed) reject new messages (`organization_closed`) and allow only withdrawal of previously queued messages.
- **Delivery Order:** Lead Conversations order messages by when the Lead received them. Owner Messages take the sequence assigned atomically at Run admission; Lead replies take their write order. A message delivered earlier via `Interrupt and Send` therefore appears ahead of older queued messages in both the UI and Lead context. The UI reads delivered Conversation messages by cursor from `Delivery Order` (latest 50 first, paginating older slices upward) and fetches Queued Messages separately.
- **Owner Edits:** Direct edits to the `Research Map` and per-agent Role, Soul, and Skill copies apply immediately, record the editor, and wake the Lead. Deleting a `Research Node` is a soft transition to `폐기`.
- **Queries:** Organization-scoped read views required by the dashboard.

#### Outbound: Event Stream and Notification Outbox

- **Event Stream:** Carries org-scoped state changes and Run activity for live dashboard subscriptions. Global settings changes (Provider defaults, concurrency limits) do not write org-scoped Event rows; they emit a `settings_changed` signal on the same stream to trigger a refetch. Missed signals are reconciled by full refetch on reconnect.
- **Notification Outbox:** Covers Lead reports/questions, `Approval`s, `Owner To-do`s, `Result Submission`s, and error/budget/job alerts.
  - Each channel adapter owns outbound send plus inbound listener start/stop; the server supplies the inbound handler entrypoint and a route slot under the server URL.
  - Inbound replies and button clicks submit "reply to Notification X" directly to the Control Plane (never via self-HTTP), reusing the exact same storage and rejection rules as the dashboard.
  - Organization and target record derive strictly from the Notification, never from reply content. Allowed reply types depend on Notification kind, and replies not referencing a Notification are rejected.
  - Buttons embed the Notification ID; text replies match via the external message ID returned by the adapter on send (stored alongside the channel name).
  - The server accepts a list of channels (currently capped at one). Phase 1 ships a fake channel covering Lead messages, Approvals, Result Submissions, and failed Runs (Owner To-dos and budget/job alerts deferred).
  - Outbox intent commits in the same transaction as the domain record; the Event signal only expedites dispatch and is not the source of truth. Delivery success never marks an Inbox item read or approves it.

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

### Agent to Control Plane: Organization Tools

#### Single Tool Registry and Transport Dispatch

- Agents invoke a single per-run token-scoped tool contract. Organization and Agent scope derive solely from the token; inputs never accept an Organization ID.
- Each tool's metadata (name, English model-facing description, unified input schema including path parameters, output schema, HTTP method, allowed Roles and Lifecycle Stages) lives on a single row in the `packages/contracts` registry. Read/write classification derives from the HTTP method; both server HTTP routes and the fake-provider tool client generate from this registry.
- `packages/core` evaluates Role/Stage gating from the registry and filters the "currently available tools" list with the same predicate. Appearing in the list never grants permission—the server re-checks every call. Per-organization `Approval Policy` lives outside the registry because Owners toggle it dynamically.
- HTTP and MCP transports both unpack transport payloads into explicit call input plus Run identity, dispatch through one shared handler, and map returned status/values back to transport responses. MCP tool listing uses the same `core` Role/Stage predicate.
- **File Artifact Reads:** At the server workspace boundary, a separate helper process pins the `Organization Folder`, verifies its workspace identity marker, resolves the working-directory-relative path (including absolute paths) step by step inside the pinned folder (rejecting escaping symlinks and `..` without inspecting outside, returning `file_changed` on TOCTOU swaps), and reads via the opened file descriptor. The server process never traverses inside the Organization Folder by path.

#### Execution Intent Write Pipeline

Every write tool call passes through a single server write pipeline—neither HTTP nor MCP assembles these steps:

```text
Tool Write Call (HTTP / MCP)
        |
        v
[1. Pre-check]      Validate Role, Lifecycle Stage, and input schema
        |
        v
[2. Off-lock Prep]  Prepare external source outside DB locks (e.g., Artifact file read)
        |
        v
[3. Accept]         Commit Execution Intent (tool, input, prepared source)
        |
        v
[4. Settle]         Single Tx under lock order: Organization -> Run -> Execution Intent
                    Apply effect + first result (or definitive no-effect rejection)
```

- Because source material is captured before settlement, DB Artifact writes never read files while holding DB locks, and retries or recovery settlements never re-read source files.
- File-read failures return typed read results that map to error codes through `problemResponses` alongside tool-rule rejections.
- Unsettled `Execution Intent`s from `Server Restart` Runs are settled before the Agent's next Run invokes a Provider. If settlement cannot complete, the Agent enters `Recovery Block`, blocking admission until the Owner triggers a recovery retry.
- Folder-preparation failures never roll back committed DB changes; subsequent Run requests recreate missing folders, and failures stay isolated to that Organization.

#### Tool Categories

Tasks, intra-organization messages, `Artifact`s, `Research Map`, memory, `Approval`s, `Owner To-do`s, `External Job`s, `Result Submission`, and team/harness copy updates. Policy-gated calls convert into `Approval` requests and execute only after Owner approval.

### Control Plane and Job Runner

- **Request:** Job specification (Organization, initiating Agent, Task, execution spec, limits).
- **Report:** Status, log tail, metrics, cost, Artifacts.
- **Control:** Cancel, post-`Server Restart` status reconciliation.
- Execution backends (local, SSH, cloud) plug in via adapters.

### Research Harness to Control Plane and Agent Runtime

- The library stores Roles, Souls, Skills, `Research Flow Template`s, and research philosophy under `AGENTS.md`, `SOUL.md`, and `SKILL.md` conventions, independent of any Provider.
- Submitting `Initial Research Approval` freezes a snapshot of the proposed team's Role, Soul, Skill, and flow template; approval copies from that snapshot. Resubmission after rejection or revision request creates a new request referencing the prior one, preserving prior proposals and decisions.
- Lead Role and Soul are copied from the library on Organization creation. On Initial Research Approval, the flow template becomes an Organization copy and team Role, Soul, and Skill become independent per-agent copies; later Workers also receive independent copies from the library.
- Editing one Agent's copy never mutates other Agents of the same Role or the library. Both Lead and Owner can refine copies; each save records an immutable revision (number, editor, timestamp, full body). Instruction bundle versions hash copy contents rather than revision numbers. The Owner maintains the shared library.
- Flow templates declare valid node kinds and link kinds. Control Plane enforces structural validity; Agents own research judgment.

### Memory Port

Exposes `write(scope, entry, source)` and `recall(scope, query)`. Organization/Agent scope and source derive strictly from Run identity and honor Control Plane `Explicit Sharing` records. Phase 1 (`core` port + `db` implementation) stores entries without specialized indexing and recalls by recency and literal substring match.

## Interaction Rules

Collaboration operates through durable records and `Wake`s ([ADR-0002](adr/0002-durable-records-and-wakes.md)):

- **Wake Triggers:** Task assignment, incoming message, subtask completion, approval decision (approve/reject/revise), Owner edit, and External Job completion.
- **Coalescing and Priority:** Pending Wakes for an Agent coalesce into one Run. Inputs arriving during an active Run defer to the next Run except via the message delivery modes above. When an `Interrupt and Send` message is waiting, the next Run admits **only** that Wake; previously queued messages and other Wakes (approval decisions, Task events, `Heartbeat`, etc.) coalesce into the following Run.
- **Heartbeat:** Per-agent periodic Wake enabled independently; interval defaults from Role metadata and is editable by the Owner.
- **Subtask Completion:** Wakes the parent Task's assignee. Subtask outputs are tagged as unverified self-reports.
- **Owner Scope:** The Owner chats with the Research Lead by default. Task comments wake only that Task's assignee; the Lead observes them via the record.
- **External Jobs:** Job completion wakes the initiating Agent. Job failure surfaces on the dashboard and alerts instead of waking the Lead.

## Organization Lifecycle

```text
  [목표 설정] ──(skipped on new orgs)──> [계획 수립] <──(reject / revise)──┐
                                              │                            │
                                       submit initial plan                 │
                                              v                            │
                                         [승인 대기] ──────────────────────┘
                                              │
                                    Initial Research Approval
                                              v
                                         [연구 진행] <──(request revision)─┐
                                              │                            │
                                      Result Submission                    │
                                              v                            │
                                        [결과 검토 중] ────────────────────┘
                                              │
                                       Final Completion
                                              v
                                         [최종 완료]

  * [일시정지] : reversible from any pre-final stage (restores prior stage on resume)
  * [중단됨]   : irreversible terminal state reachable from any pre-final stage
```

- **`목표 설정`:** New Organizations collect Research Goal and optional Completion Criteria in the creation dialog and start directly in `계획 수립`. Only legacy Organizations created prior to dialog goal capture record goals via Lead Chat in this stage.
- **`계획 수립`:** The Lead wakes on creation with read-only exploration and plan-drafting permissions under a separate small budget limit. Worker-creation and task-assignment tools remain closed. If Completion Criteria were omitted, the Lead includes a proposal in the Initial Research Approval request.
- **`승인 대기`:** Joint Owner approval of the initial research plan, team composition, and Research Environment specification. Rejection or revision request returns to `계획 수립` and wakes the Lead.
- **`연구 진행`:** Initial Tasks provision the Research Environment. Owner-only steps are raised as `Owner To-do`s; credentials are injected at execution time without exposing raw values to Agents.
- **`결과 검토 중`:** Revision requests return to `연구 진행` and wake the Lead.
- **Pause and Abort:** Available at any stage prior to `최종 완료`. Pause remembers the previous stage and restores it on resume; abort is irreversible. Stage-changing Owner decisions taken while paused (`Initial Research Approval`, Result Review) automatically resume the Organization (or transition directly to `최종 완료`). Detailed substates are decided per implementation issue.

## Product Invariant Enforcement

| Invariant | Enforcement Point | Core Mechanism |
| --- | --- | --- |
| Organization boundaries | Organization tools, Memory Port, messaging, Organization Folder | Per-run token scope, intra-org messaging, Explicit Sharing, workspace identity marker, optional Docker isolation |
| Initial Research Approval | Organization lifecycle, tool gating | Planning-only permissions pre-approval; mandatory and non-disableable; Completion Criteria confirmed on approval |
| Final Completion | Result Review Control Command, Run admission | Lead submits only; Owner decides final state; zero new Runs admitted after completion |
| Owner Command Authority | Owner API execution boundary (local trusted) | Server/DB on loopback by default (Paperclip `local_trusted` model); optional fail-closed Docker isolation |
| Channel Reply Authority | Channel adapter | Messaging app signature/secret + paired sender-ID allowlist |
| Approval Policy | Organization tools, Owner Control Commands | All off by default ([ADR-0003](adr/0003-configurable-approval-policy.md)); Owner-only toggles; code or instruction enforcement ([ADR-0005](adr/0005-approval-policy-enforcement-scope.md)) |
| Pause and Abort | Run admission, cancellation | Blocks admission, cancels active Run, holds slots until Provider cleanup completes, strict row lock order |
| Budget | Run admission, External Job reporting | Org-level model + job + elapsed time tracking; auto-pause + additional budget request on limit |
| Observability | Event log, Run activity stream | Durable state-change log and observable stream; private model reasoning never assumed public |
| Research Judgment Autonomy | Research Harness | Role docs and Skills are guidance only and never substitute for product enforcement |

### Detailed Enforcement Rules

- **Organization Boundaries & Workspace Trust:**
  - Every `Organization Folder` stores its own ID in `organizations/<org-id>/workspace-identity.json`, verified at Run start and before every file Artifact read. On mismatch or disappearance after creation, Runs and file registrations halt for that Organization with an explicit reason; the server never auto-rewrites the marker.
  - Trust boundary: `shared` is Agent-mutable while the parent data folder is server-owned. Without isolation, an Agent running under the same OS account can alter markers or copy other Organizations' files—markers catch mistakes and bad restores, not malicious Agents. Strong isolation is provided by optional Docker [Isolated Execution](providers.md#isolated-execution): runtime `placeAttempt` mounts only identity-verified paths (rejecting symlinks and out-of-bounds paths), and an out-of-container per-run `Relay` opens external destinations strictly per organization policy.
- **Initial Research Approval:**
  - Always mandatory and cannot be disabled. If the Organization has no `Completion Criteria`, the request must include a Lead proposal; if criteria are already set, the request cannot alter them. Proposed criteria become active only upon approval.
- **Final Completion:**
  - Completed Organizations admit no new Runs regardless of Wake trigger.
- **Owner Control Command Authority:**
  - Owner API has no login and binds server and DB to loopback by default (matching Paperclip's `local_trusted` model). Agents access only Organization tools via per-run tokens, but any process running as the same OS user on the host is indistinguishable from the Owner.
  - A website open in the Owner's browser is not such a process, so the server refuses requests that come to an address it does not trust or from another origin. The check stands in front of the whole app and of upgrades rather than on each route, so a new entrypoint cannot miss it. It ignores `Forwarded` and `X-Forwarded-*`, which any sender can write.
  - Enabling optional Docker isolation (off by default; see [Isolated Execution](providers.md#isolated-execution)) removes container networking (`--network none`), exposing only the per-run Relay socket for Organization tools and allowed external destinations; Owner API and DB ports are never opened under any exception. Execution fails closed if the probe container verification fails. When isolation is off, the same-host limitation applies.
- **Channel Reply Authority:**
  - Verifies request authenticity via messaging app signature/secret and accepts replies only from a paired sender-ID allowlist (registered via pairing code—never by chat room). Messages from unknown senders are dropped. Allowlist storage and pairing UI ship with the first messaging app adapter; the fake channel follows local trusted operation.
- **Approval Policy:**
  - Current items: `작업자 추가` and `GitHub에 올리기`. Write tools read the live policy under the Organization row lock; policy changes do not alter already-pending Approval requests. Items infeasible to enforce in product code (such as `GitHub에 올리기`) are enforced via agent instructions reading the live policy from Run context ([ADR-0005](adr/0005-approval-policy-enforcement-scope.md)).
- **Pause, Abort, and Row Lock Order:**
  - Cancellation writes to the Run row (immediately invalidating the per-run token), notifies the Provider post-commit, and re-reads immediately after Provider registration to catch pre-registration cancels. Both the Agent execution slot and connection concurrency slot remain held until the Provider completes cleanup and persists termination.
  - Strict row lock order prevents deadlocks across admission, control commands, and tool writes:

    ```text
    Organization ──> Agent ──> Run ──> Connection Concurrency Limit  (admission)
                                   └─> Execution Intent              (tool write)
    ```

  - Agent pause is stored independently of Organization pause. External Jobs keep running while paused (their Wakes queue until resume), while Organization abort requests job cancellation.
- **Budget:**
  - Aggregates estimated model cost, External Job cost, and elapsed time per Organization. Reaching a limit auto-pauses the Organization and opens an additional-budget request; in-flight jobs cancel by default or continue per setting. Because tracking relies on estimates, it is not an exact hard financial cap.

## Research Map

- Each `Research Node` has at most one primary parent (`Primary Link`) and unlimited `Secondary Link`s; root nodes without a primary parent are allowed.
- Primary Links drive the tree layout while Secondary Links overlay lightly. Either Agents or the Owner set primary/secondary roles on creation and may change them later.
- Tasks link to 0 or 1 Research Node; Task outputs reflect onto the map via Artifacts and Result nodes.
- **Graph Rendering & Interaction (`@xyflow/react` + `@dagrejs/dagre`):**
  - Layout takes only visible nodes and Primary Links; adding Secondary Links or editing titles/statuses never shifts node positions.
  - Edges use relationship IDs directly as graph edge IDs. React Flow edge deduplication, library `parentId`, and library delete hooks are never wired to Research Records.
  - Selecting a node opens the right-hand detail panel with explicit edit forms.
  - Dragging a node updates view state only—it creates no edit history, emits no Lead Wake, and does not change the primary parent.
- **Soft Delete & Governance:**
  - Deletion transitions a node to `폐기`, preserving descendants, links, and Task associations. Every edit records an audit entry; Owner edits wake the Lead and are accepted after Initial Research Approval and before Final Completion or abort.
  - Client-side cycle and descendant checks provide immediate UI feedback only; Control Plane enforces organization boundaries, single primary parent, acyclic Primary Links, and template-declared kinds.

## Lead Task Feedback and Organization Harness Improvement

Scheduled for Phase 4 alongside Memory. The Lead analyzes Worker mistakes to refine instructions and memory scoped strictly within that Organization. Storage location, approval requirements, learning triggers, and scope of application will be decided in Phase 4.

## Implementation Phases

Each phase delivers an end-to-end working slice. Detailed specifications and task order are refined as each phase begins.

1. **Phase 1 — Walking Skeleton (implemented — see [current-implementation.md](current-implementation.md)):** Organization creation with Goal/Completion Criteria → initial plan and team proposal → Initial Research Approval → Task creation → Worker Run producing Artifacts and Research Nodes → Result Submission → Final Completion. Includes fake Provider, fake channel, `Approval Policy`, `Heartbeat`, and pause/resume.
2. **Phase 2 — Real Provider Adapters (implemented — see [providers.md](providers.md)):** Connects Claude Code, Codex, OpenCode, Antigravity, Kiro CLI, Grok Build, and Cursor Agent to the common Run contract so real Agents conduct research, with optional Docker isolation and auth relay.
3. **Phase 3 — Messaging App Channel Adapter (planned):** Connect an external messaging app through the Notification Outbox and inbound reply path.
4. **Phase 4 — Deep External Jobs, Memory, and Budgets (planned):** Build out External Jobs, Memory retrieval/sharing, budget enforcement, and [Lead Task Feedback and Organization Harness Improvement](#lead-task-feedback-and-organization-harness-improvement).
5. **Phase 5 — Swappable Research Flow Templates (planned):** Support replacing the default research flow with alternative methodology templates.

## Deferred Decisions

- Worker process extraction timing (`apps/server` split).
- Concrete per-seam data schemas and Provider-facing tool exposure formats (single-row registry shape is fixed).
- Manual node drag positions on the Research Map: conflict handling with auto-layout and persistence scope.
- Messaging app selection for Phase 3.
- Memory techniques and storage engine (Phase 4, building on the minimal Memory Port):
  - Candidate references to evaluate: [LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) (Ingest, Query, Lint), [chief-of-staff](https://github.com/mattpocock/skills/blob/5beb35b040e3de97e54fa9e386d7e42d15c295c2/skills/in-progress/chief-of-staff/SKILL.md) (dated/sourced decision history and doc-link handoffs), [ai-memory](https://github.com/akitaonrails/ai-memory/tree/ae7b8bba8c056e478592c0972669c8371152bac9) (session handoffs and memory structure), and [knowledge-work-plugins](https://github.com/anthropics/knowledge-work-plugins/tree/33d3dea41a341b341d4f5da2e8801ae0c89be2b8) (staged lookup, provenance, and conflict preservation).
- External Job execution backends and credential storage.
- Details of [Lead Task Feedback and Organization Harness Improvement](#lead-task-feedback-and-organization-harness-improvement).
- Cost accounting details.
- Lifecycle substates.
- Follow-up dashboard layout and visual design.
