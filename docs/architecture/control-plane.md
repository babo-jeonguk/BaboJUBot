# Control Plane

## Features

Owns the Organization lifecycle, approvals, Tasks, Artifacts and results. Only the Owner can confirm Final Completion.

## Relationships

- **Surface** receives scoped views, Events and notifications.
- **Agent Runtime** receives admitted Runs and control requests.
- **Memory Port** receives scoped writes and recall requests.

## Interaction Rules

Collaboration operates through durable records and `Wake`s ([ADR-0002](../adr/0002-durable-records-and-wakes.md)):

- **Wake Triggers:** Task assignment, incoming message, subtask completion, approval decision (approve/reject/revise), Owner edit, and External Job completion.
- **Coalescing and Priority:** Pending Wakes for an Agent coalesce into one Run. Inputs arriving during an active Run defer to the next Run except via the message delivery modes in the Surface contract. When an `Interrupt and Send` message is waiting, the next Run admits **only** that Wake; previously queued messages and other Wakes (approval decisions, Task events, `Heartbeat`, etc.) coalesce into the following Run.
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

External Job handling and budget enforcement describe target contracts. Deployments cannot rely on automatic spending limits.

| Invariant | Enforcement Point | Core Mechanism |
| --- | --- | --- |
| Organization boundaries | Organization tools, Memory Port, messaging, Organization Folder | Per-run token scope, intra-org messaging, Explicit Sharing, workspace identity marker, optional Docker isolation |
| Initial Research Approval | Organization lifecycle, tool gating | Planning-only permissions pre-approval; mandatory and non-disableable; Completion Criteria confirmed on approval |
| Final Completion | Result Review Control Command, Run admission | Lead submits only; Owner decides final state; zero new Runs admitted after completion |
| Owner Command Authority | Owner API execution boundary (local trusted) | Server/DB on loopback by default (Paperclip `local_trusted` model); optional fail-closed Docker isolation |
| Channel Reply Authority | Channel adapter | Messaging app signature/secret + paired sender-ID allowlist |
| Approval Policy | Organization tools, Owner Control Commands | All off by default ([ADR-0003](../adr/0003-configurable-approval-policy.md)); Owner-only toggles; code or instruction enforcement ([ADR-0005](../adr/0005-approval-policy-enforcement-scope.md)) |
| Pause and Abort | Run admission, cancellation | Blocks admission, cancels active Run, holds slots until Provider cleanup completes, strict row lock order |
| Budget | Run admission, External Job reporting | Org-level model + job + elapsed time tracking; auto-pause + additional budget request on limit |
| Observability | Event log, Run activity stream | Durable state-change log and observable stream; private model reasoning never assumed public |
| Research Judgment Autonomy | Research Harness | Role docs and Skills are guidance only and never substitute for product enforcement |

### Detailed Enforcement Rules

- **Organization Boundaries & Workspace Trust:**
  - Every `Organization Folder` stores its own ID in `organizations/<org-id>/workspace-identity.json`, verified at Run start and before every file Artifact read. On mismatch or disappearance after creation, Runs and file registrations halt for that Organization with an explicit reason; the server never auto-rewrites the marker.
  - Trust boundary: `shared` is Agent-mutable while the parent data folder is server-owned. Without isolation, an Agent running under the same OS account can alter markers or copy other Organizations' files—markers catch mistakes and bad restores, not malicious Agents. Strong isolation is provided by optional Docker [Isolated Execution](../providers.md#isolated-execution): runtime `placeAttempt` mounts only identity-verified paths (rejecting symlinks and out-of-bounds paths), and an out-of-container per-run `Relay` opens external destinations strictly per organization policy.
- **Initial Research Approval:**
  - Always mandatory and cannot be disabled. If the Organization has no `Completion Criteria`, the request must include a Lead proposal; if criteria are already set, the request cannot alter them. Proposed criteria become active only upon approval.
- **Final Completion:**
  - Completed Organizations admit no new Runs regardless of Wake trigger.
- **Owner Control Command Authority:**
  - Owner API has no login and binds server and DB to loopback by default (matching Paperclip's `local_trusted` model). Agents access only Organization tools via per-run tokens, but any process running as the same OS user on the host is indistinguishable from the Owner.
  - A website open in the Owner's browser is not such a process, so the server refuses requests that come to an address it does not trust or from another origin. The check stands in front of the whole app and of upgrades rather than on each route, so a new entrypoint cannot miss it. It ignores `Forwarded` and `X-Forwarded-*`, which any sender can write.
  - Enabling optional Docker isolation (off by default; see [Isolated Execution](../providers.md#isolated-execution)) removes container networking (`--network none`), exposing only the per-run Relay socket for Organization tools and allowed external destinations; Owner API and DB ports are never opened under any exception. Execution fails closed if the probe container verification fails. When isolation is off, the same-host limitation applies.
- **Channel Reply Authority:**
  - Verifies request authenticity via messaging app signature/secret and accepts replies only from a paired sender-ID allowlist (registered via pairing code—never by chat room). Messages from unknown senders are dropped. Allowlist storage and pairing UI ship with the first messaging app adapter; the fake channel follows local trusted operation.
- **Approval Policy:**
  - Current items: `작업자 추가` and `GitHub에 올리기`. Write tools read the live policy under the Organization row lock; policy changes do not alter already-pending Approval requests. Items infeasible to enforce in product code (such as `GitHub에 올리기`) are enforced via agent instructions reading the live policy from Run context ([ADR-0005](../adr/0005-approval-policy-enforcement-scope.md)).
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

## Tasks and Artifacts

Task assignment wakes the assignee unless they created the Task themselves. Only the assignee can start it. Completion wakes the parent assignee or, for a root Task, the creator, skipping self-notification. Owner comments wake the assignee. Agent comments alone do not.

The Control Plane snapshots file Artifacts before settlement. Result Submissions pair the Lead’s summary with evidence from the same Organization. Revision requests return research to the Lead and preserve earlier submissions.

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

## Agent to Control Plane: Organization Tools

### Single Tool Registry and Transport Dispatch

- Agents invoke a single per-run token-scoped tool contract. Organization and Agent scope derive solely from the token; inputs never accept an Organization ID.
- Each tool's metadata (name, English model-facing description, unified input schema including path parameters, output schema, HTTP method, allowed Roles and Lifecycle Stages) lives on a single row in the `packages/contracts` registry. Read/write classification derives from the HTTP method; both server HTTP routes and the fake-provider tool client generate from this registry.
- `packages/core` evaluates Role/Stage gating from the registry and filters the "currently available tools" list with the same predicate. Appearing in the list never grants permission—the server re-checks every call. Per-organization `Approval Policy` lives outside the registry because Owners toggle it dynamically.
- HTTP and MCP transports both unpack transport payloads into explicit call input plus Run identity, dispatch through one shared handler, and map returned status/values back to transport responses. MCP tool listing uses the same `core` Role/Stage predicate.
- **File Artifact Reads:** At the server workspace boundary, a separate helper process pins the `Organization Folder`, verifies its workspace identity marker, resolves the working-directory-relative path (including absolute paths) step by step inside the pinned folder (rejecting escaping symlinks and `..` without inspecting outside, returning `file_changed` on TOCTOU swaps), and reads via the opened file descriptor. The server process never traverses inside the Organization Folder by path.

### Execution Intent Write Pipeline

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

### Tool Categories

Tasks, intra-organization messages, `Artifact`s, `Research Map`, memory, `Approval`s, `Owner To-do`s, `External Job`s, `Result Submission`, and team/harness copy updates. Policy-gated calls convert into `Approval` requests and execute only after Owner approval.

### Execution Intents and Idempotency

- Every write Organization tool call is handled as an `Execution Intent` (`tool_operations`): after Role/Stage/input checks, the server prepares source material outside DB locks, commits the intent with exact JSON input (path params + body) and prepared source, then settles effect + first result (or definitive no-effect rejection) in one transaction. If settlement fails on a DB error, the Artifact, original bytes, first result, and Event roll back together while the accepted intent and frozen source remain so a same-key resend or post-restart recovery settles it once.
- **File Artifact pre-checks:** Verifies the linked Task belongs to the Organization before reading the file (missing/cross-org Task returns `404 not_found` without reading or creating an intent, re-checked on settlement). Because reads happen off-lock, slow reads never block pause/abort/interrupt; if cancelled mid-read, returns `401` with no intent or effect. On a `500` server read error, if a concurrent identical-key call succeeded while the Run is valid, returns that first result; otherwise returns `500` with no intent. Workspace identity marker errors always fail regardless of concurrent calls.
- **Idempotency (`Idempotency-Key`):** Same Agent + key maps to one intent. Replaying a settled intent returns its original result without new records/Events/Wakes—even if `Lifecycle Stage` subsequently closed the tool (a valid current Run token is still required). Mismatched tool or input returns `409 idempotency_conflict`; concurrent identical-key calls execute once and share the result. Different keys or keyless calls are distinct intents. Unsettled intents from Owner-cancelled Runs are discarded (`409 intent_cancelled` on replay; key and result retained).
- **`intent_recovery` & `복구 멈춤`:**
  - `Server Restart` Runs with intents enqueue an `intent_recovery` Wake in the same transaction (also admitted alongside `중단하고 보내기` batches).
  - Before invoking the Provider, the recovering Run settles any unsettled intents using their frozen inputs/sources against current Role/Stage/Approval rules, then passes all intents and outcomes (completed/rejected/cancelled) from the stopped Run into the prompt (unreadable/missing legacy inputs pass as `null` and block if unsettled). Because Provider sessions roll back to pre-stop state, already-settled writes are re-announced to the model.
  - Transient settlement errors retry, while recovery-delivery starts are counted in DB per carried intent (including already-settled intents, persisting across restarts and resetting to `0` on Owner recovery retry) up to 3 attempts. Everything from settlement through pre-provider prep (re-reading Wake reasons, request assembly, Provider connection lookup, clearing `복구 멈춤`) sits in the pre-model span and also retries up to 3 times within the same Run before failing without losing the `intent_recovery` Wake. Hitting 3 attempts, missing source data, or record inconsistency (a missing post-settlement intent or Wake record, a fixed source the input does not call for, or any stored row that breaks its contract, none of which is retried) fails the Run without invoking a Provider, re-queues all admitted Wakes, and places the Agent in `복구 멈춤` (`agent.recovery_blocked`, failed-Run alert).
  - A blocked Agent ignores new messages, `Heartbeat`, and restarts until the Owner triggers `복구 다시 시도` on Agent Detail (`POST …/agents/:agentId/recover`, `agent.recovery_retried`). Both settlement and Run prep must succeed to emit `agent.recovery_resolved` and invoke the Provider; pause/stage gates still apply and recovery never alters pause. Reading or archiving the Inbox failure does not clear `복구 멈춤`.
  - Once handed to the Provider, the model is considered notified only if the Run completes or returns a next session incorporating this Run; otherwise (e.g., pre-model Provider failure) `intent_recovery` re-queues and counts toward the 3-attempt cap. Owner cancel during pre-provider recovery/prep drops normal inputs per cancel contract while retaining `intent_recovery` (on Owner-initiated recovery retry, cancel is checked after clearing `복구 멈춤` so the next Run inherits already-settled results without re-blocking).
- **Idempotency limits:** Model calls made *after* receiving a result are new intents; semantic duplicate detection and external side effects outside Organization tools are out of scope. Real-model OpenCode recovery under `SIGKILL` is unverified. Fake Provider derives keys from non-recovery Wake bundles + write index (so new mixed Wakes create new effects) and inspects persisted stage/goal to skip already-applied stage-changing writes. OpenCode attaches keys per call via its plugin; other real Providers call without keys and therefore cannot deduplicate duplicate live transmissions (post-restart result reporting still applies).

### Admission and Termination DB Retries

- DB errors during Run admission or termination persistence retry with 100ms–5s exponential backoff until shutdown. Failed termination saves cache the result in memory without re-invoking the Provider; if a commit succeeded but the response was lost, retrying skips duplicate status/usage/session/Event writes and only nudges Agents waiting on that connection's concurrency slot.
- Post-commit hooks (Event broadcast → Agent nudge) leave failures in the server log (`after-commit.*` diagnostics) without reverting persisted results; missed signals recover via DB reads (immediate delivery on crash right after commit is not guaranteed). Shutdown cancels backoff waits; if DB outage lasts until shutdown or crash, in-memory termination results are lost and restart recovery terminates the Run as `서버 재시작`.

## Organization Tools MCP and Workspaces

### MCP Transport and Idempotency

- `/api/tools/*` and `/api/tools/mcp` share handlers, authorization, org scoping, and idempotency storage.
- MCP implements stateless Streamable HTTP JSON supporting protocol versions `2025-03-26`, `2025-06-18`, and `2025-11-25`, requiring `Authorization: Bearer …` per request, exposing `initialize`, `ping`, `tools/list` (filtered by Role/Stage), and `tools/call` (re-checked per call), with no GET streams or server-initiated requests. The tools Relay of isolated Runs applies the [Owner API's](../operations.md#guarantees-and-unverified-scope) `Host` and `Origin` check to every path except the credential Relay's, without `BABOJUBOT_PUBLIC_ORIGINS`.
- Idempotency key passes via HTTP `Idempotency-Key` or MCP `params._meta["idempotency-key"]` (must match if both supplied; JSON-RPC `id` is not an idempotency key). Preserves exact JSON field ordering and omissions across transports for receipt compatibility.
- **OpenCode Plugin Keys:** Writes a per-run plugin into `plugins/` that attaches `oc1:` + SHA-256 of OpenCode's call identity (session, assistant message, tool call ID) into `params._meta` without altering tool inputs (parallel and subsequent calls get distinct keys). Missing identity fails without sending; the connection sends `babojubot-call-key: required` so keyless writes fail safely with `422 invalid_input`. Tools set `codemode:false` (one call = one tool). OpenCode runs `serve --stdio` per Run and terminates orphan processes via `recoverProviderProcesses` before Run recovery on startup.
- **Tool status and rejection codes:** Rejection responses may carry an English `message` explaining how the Agent can fix the call (only for codes with a defined fix).
  - **Auth, scope, and input:** Missing or ended-Run token returns `401 invalid_token`; cross-organization and nonexistent records both return `404 not_found`; out-of-contract input returns `422 invalid_input`.
  - **Gating and unimplemented tools:** Tools disallowed for the Agent's Role return `403 forbidden`, and tools closed in the current `Lifecycle Stage` return `409 stage_closed` (both rejections are recorded in the Event log). Unimplemented tools return `501 not_implemented`.
  - **Worker addition (`add_worker`):** Returns `201` when the Worker is created immediately, or `202` when `Approval Policy` turns the call into an approval request.
  - **Task rules:** Starting a Task when not the assignee, or completing a Task when neither the assignee nor the Lead, returns `403 not_assignee`; completing an already-completed Task returns `409 already_completed`; starting a Task from an invalid state returns `409 invalid_transition`.
  - **Research Map rules:** Node or link kinds absent from the Organization's copied template return `422 unknown_kind`; self-referential Secondary Links return `422 invalid_input`; Primary Link cycles (setting self or a descendant as primary parent) return `409 primary_cycle`; assigning a primary parent when the node already has another primary parent returns `409 primary_parent_exists`; linking a Task already linked to another node returns `409 task_already_linked`; editing a discarded node (other than restoring it) or adding a new link to or from a discarded node returns `409 node_discarded`.
  - **Replies (`send_message`):** A Conversation outside the Organization returns `404 not_found`; a Run woken by Owner Messages across multiple Conversations that omits the target Conversation returns `422 invalid_input`.

### Workspaces and File Artifact Path Confinement

- **Workspace folders:** Located under `BABOJUBOT_HOME` (default: Git-ignored local data folder) at `organizations/<org-id>/shared` and `organizations/<org-id>/agents/<agent-id>`. Prepared before returning on org/Worker creation and recreated on Run assembly if missing; failures stay scoped to that Organization without rolling back committed DB state.
- Run workspace exposes `workspace.cwd` and `workspace.organization` (shared folder), `personal` (own folder), and `peers` (same-org peer folders, read-only). Unisolated mode relies on instructions; `격리 실행` enforces mounts in Docker containers with `--network none`, opening only required model/login endpoints and post-approval Organization `외부 연결 허용 목록` (`GET` / `PUT /api/organizations/:id/network-policy`, Event `organization.network_policy_changed`; a stored list that cannot be read counts as empty, so research destinations are refused, and logs `organizations.allow-list-unreadable` until it is saved again), starting Providers with trusted image `PATH` and ignoring shared virtualenvs (see [providers.md](../providers.md#isolated-execution)).
- **`record_artifact` by `path`:** Accepts `{ taskId, title, path }` relative to the shared workspace or absolute within it.
  - A separate helper process pins the Organization Folder, verifies its workspace identity marker, and walks path segments one by one inside it, following in-bounds symlinks and rejecting escapes without inspecting outside.
  - `..` after symlinks matches OS semantics: Linux/macOS resolve without lexical pre-normalization (rejecting `..` inside the workspace prefix of absolute paths); Windows lexically normalizes `..`. Absolute workspace prefixes must match exact case per segment (drive letter case-insensitive), supporting `\\?\` and `\\?\UNC\server\share\…`. Aliases, Windows admin shares (`\\localhost\C$\…`), 8.3 short names, and case-mismatched absolute prefixes safely over-reject as `path_outside_folder`.
  - Trailing `/` or `/.` on files returns `file_not_found` on Linux/macOS and strips trailing separators on Windows (trailing-separator symlink targets still reject on Windows). On Windows, other-drive paths (`D:x`) return `path_outside_folder`, while device names (`NUL`, `con.txt`), alternate data streams (`a.md:s`), and trailing-dot/space names reject pre-FS as `not_regular_file`.
  - Enforces regular files up to `10 MiB`. Rejections return `422` with actionable English `message` and code: `file_not_found`, `path_outside_folder`, `link_loop`, `not_regular_file`, `file_too_large`, `hard_link_refused`, `file_changed`, or `file_unreadable`. Replaced/mismatched org folder markers or unclassified read errors return `500 internal`.
  - Hard links added after open are not detected (reads remain bound to the opened in-bounds file). In-flight writes do not guarantee atomic snapshots—publish via rename before registering. UTF-8 text extensions (`md`, `markdown`, `txt`, `csv`, `tsv`, `json`, `log`) display content; binary/NUL/invalid UTF-8 displays metadata. Empty files are preserved; raw bytes are excluded from public API responses; HTML and SVG never execute.
