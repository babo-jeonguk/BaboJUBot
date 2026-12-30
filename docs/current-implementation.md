# Current Implementation

Live behavior, rules, API endpoints, error codes, UI/accessibility interactions, recovery semantics, and guarantee limits currently implemented in BaboJUBot. For dev setup and a walkthrough demo see [CONTRIBUTING.md](../CONTRIBUTING.md#demo-scenario); for real CLI provider connections, Docker isolation, auth relay, and live testing see [providers.md](providers.md).

## Baseline Status

- **Implemented slices:** Full Phase 1 walking skeleton (organization creation through Owner `Final Completion`, guarded by a Playwright E2E flow) plus Phase 2 real Provider adapters (`Claude Code`, `Codex`, `OpenCode`, `Antigravity`, `Kiro CLI`, `Grok Build`, `Cursor Agent`) registered explicitly via `BABOJUBOT_PROVIDERS`.
- **Host-login providers without auth relay:** `Kiro CLI` (`~/.kiro`), `Grok Build` (`~/.grok`), and `Cursor Agent` (`~/.cursor`) run using host logins and have no auth relay; enabling `격리 실행` marks them `준비안됨` (`격리 실행 미지원`) and refuses execution.
- **OS test coverage:** Real model invocations and recordings are verified on Linux; macOS and Windows run automated checks in CI (see [providers.md](providers.md)).

## Organization Creation and Lead Conversations

- **Creation flow:** Submitting the new-organization dialog (name, required `Research Goal`, optional `Completion Criteria`, Lead Provider/Model) creates the Organization with a dedicated `Research Lead` in stage `계획 수립` and surfaces it immediately in the sidebar and Home via the Event stream. Goal and Completion Criteria are stored in the creation Event; the Lead wakes immediately to prepare the `Initial Research Approval` request and announces progress in the `Default Conversation`.
- **Fake provider demo runs:** Sending a Lead Chat message wakes the Lead; the model-free fake Provider calls Organization tools with the per-run token to reply, visible across Activity, Run Detail, and Agent Detail.
- **Multiple Conversations:**
  - Each Organization starts with a `Default Conversation`; `＋ 새 대화` starts an additional thread (persisted only on first message, titled from a truncated first message; empty threads are never stored).
  - Lead replies to Owner Messages in the originating Conversation (Runs woken by messages across multiple Conversations reply to each). Proactive updates (approval decisions, Task completion, `Heartbeat`) always post to the `Default Conversation`.
  - Conversation list pins the `Default Conversation` at the top and sorts remaining threads by last activity, displaying an unread dot after Lead replies (read positions persist when visible without writing Events).
  - Cross-organization Conversation routes always return `404`. Closed Organizations remain readable, and sending follows the same closed-organization rule (rejecting new Owner Messages and new Conversations with `409 organization_closed`).
- **Accessibility & Stale-Read Suppression:**
  - The message pane is a named region `대화 내용` reachable via `Tab` and scrollable with `PageUp`, `PageDown`, and arrow keys; incoming message counts are announced by a separate live status line.
  - Below `768px`, the `대화 목록` button shows a dot and appends `(읽지 않은 대화 있음)` to its accessible name while other Conversations have unread messages, clearing both once read.
  - Before applying a successful mutation response, the UI cancels any older in-flight fetch for the same resource so stale list responses cannot re-add cleared unread dots (applies equally to organization settings, agent settings, global settings, and approval/review decisions). Owner mutations (settings, Organization and Agent Control Commands, approval and result-review decisions, and `Inbox Organizing`) update the UI only from a successful server response or a subsequent refetch, without optimistic updates before the response.

## Initial Research Approval and Harness Copies

- **Initial proposal:** On creation Wake, the fake Lead submits a single `Initial Research Approval` containing the initial plan, team composition, `Research Environment` specification, and `Research Flow Template`.
- **`Completion Criteria` enforcement:**
  - When omitted at creation, the Lead must propose Completion Criteria in the request (`422 completion_criteria_required` if missing).
  - When already set by the Owner, the request cannot overwrite them (`409 completion_criteria_set`).
  - Approval detail and Inbox detail tag Lead-proposed criteria with `Lead 제안`; approving locks them as the Organization's Completion Criteria. Rejection or revision request leaves criteria unset so Lead proposes again.
  - Legacy `목표 설정` Organizations created before dialog goal capture still record goals via `목표: …` / `완료 기준: …` lines in Lead Chat.
- **Approval decision effects:** Approving transitions the Organization to `연구 진행` and creates the proposed Workers. Rejection or revision request returns to `계획 수립` and wakes Lead with the feedback note. Pre-approval calls to Task-creation or Worker-addition tools are rejected by product code and logged in the Event log.
- **Per-agent harness copies:** Each Agent receives independent Role, Soul, and Skill copies from [harness/README.md](../harness/README.md) (Lead on creation; Workers on approval or mid-research addition), visible under Agent Detail › Role/Soul/Skill tabs.
- **Lead environment pre-check Skill:** Newly created Leads receive the `check-research-environment` Skill instructing a brief read-only environment check before submitting the initial approval, recording statuses (`확인됨`, `없음`, `확인 불가`), evidence, checked environment, and follow-ups alongside post-approval setup and Owner-only items. Because this is guidance only, the server neither verifies execution nor blocks approval when `없음` or `확인 불가` items exist. Existing Organizations do not retroactively receive the Skill copy (copy the procedure into the Lead's Role copy manually if desired).
- **Legacy dev DB note:** Organizations created before per-agent Lead copies existed run without an instruction bundle version; delete `postgres` under `BABOJUBOT_HOME` and restart to recreate with copies.

## Tasks and Artifacts

- **Delegation & Wakes:** In `연구 진행`, Lead creates Tasks (with assignee and optional parent Task), waking the assigned Worker. The fake Provider assigns one Task per Worker immediately after approval; each Worker starts the Task, records a Markdown Artifact, and completes with a self-report summary.
  - Task completion wakes the parent Task's assignee, or the Task creator if there is no parent (never self-waking).
  - Intra-organization peer messages wake the recipient; Owner Task comments wake the assignee.
  - Task creation does not wake anyone when the assignee is the creating Agent itself, and Agent-authored Task comments do not wake anyone (only Owner comments do).
- **Task state transitions:** `할당됨` → `진행 중` → `완료`. Only the assignee may start a Task from `할당됨`. Either the assignee or Lead may complete a Task once from `할당됨` or `진행 중`; duplicate completion returns `409`.
- **Artifacts:** Supports inline Markdown/text registration and `Organization Folder` file registration. File Artifacts snapshot raw bytes and metadata into the DB at registration time and remain intact even if the source file changes or is deleted.
- **Rendering:** Organization › Tasks displays Task lists, detail views (self-report, comment thread, Artifacts, linked Research Node), and single Artifact pages with live Event stream updates. Markdown Artifacts and long Agent/Owner prose (self-reports, comments, Lead Chat, plans, Role/Soul/Skill copies) render headings, lists, and tables as GFM; raw Markdown stays in edit forms. Non-text Artifacts show filename, type, size, registration time, and original path.

## Research Map

### Data Model and Server Validation

- Composed of `Research Node`s, `Primary Link`s (at most one primary parent per node), `Secondary Link`s, and Task-to-node links (`0..1`).
- During `연구 진행`, Agents create/edit nodes, assign (only when unset) or change primary parents, add Secondary Links, and link/relink/unlink Tasks via Organization tools.
- Node kinds and Secondary Link kinds must be declared in the Organization's copied `Research Flow Template`. Primary Link cycles (self or descendant) and self-referential Secondary Links are rejected; Secondary Links otherwise allow unlimited multiplicity, cycles, and duplicates.
- Node states: `제안됨` → `진행 중` → `완료` / `기각됨`. Deletion transitions a node to `폐기` (soft delete preserving descendants, links, and Tasks); restoring returns it to its pre-discard state. Discarded nodes reject other edits and new incoming/outgoing links; repeating discard or restore succeeds idempotently with no change.
- All structural edits run under the Organization row lock reading live Primary Links so concurrent edits cannot introduce cycles. Every edit writes an audit entry (editor, target, summary) and Event; Owner edits wake the Lead. Agent edits do not wake anyone.
- Fake Workers create one node of the template's first kind per assigned Task and link the Task to it.

### Graph UI, Accessibility, and Discard UX

- **Layout & Performance:** React Flow + Dagre single left-to-right tree layout over Primary Links, overlaying Secondary Links as faint dashed edges (parallel Secondary Links between the same pair fan out side by side). Edges render once beneath nodes with only the selected neighborhood highlighted above, preventing full redraws during pan/selection across hundreds of nodes (benchmark: `pnpm --filter @babojubot/web run bench`).
- **Detail Panel & Editing:** Selecting a node opens the right-hand detail panel (below graph under `1024px`) showing kind, status, primary parent/children, Secondary Links (by relationship ID), linked Tasks/Artifacts, and edit history. After Initial Research Approval and before Final Completion or abort, explicit panel forms support adding nodes, editing titles/statuses, changing primary parents, and adding Secondary Links. Node and relationship IDs are hidden in the UI.
- **Keyboard & Screen-Reader Support:**
  - The graph region is named `연구 지도 그래프` and associated with working keyboard instructions. `Tab` traverses nodes; `Enter`, `Space`, or pointer selection moves focus to the detail panel heading (title, kind, status) and marks the selected node `aria-current`.
  - On a selected node, `Escape` clears selection, `Enter` returns focus to the panel heading, and arrow keys drag the card. Closing the panel while focus is inside returns focus to the selected node (or `한눈에 보기` if removed from view, or the add-root button after adding a root node).
  - Node and link kinds use native radio controls. Node search results use a single-Tab-stop listbox (`↓` enters from search input; arrows, `Home`, `End` select immediately) with empty/narrowing status messages outside the listbox.
  - A collapsed `노드·연결을 글로 보기` disclosure below the graph renders the same query lazily on expand as an indented table of all nodes (including discarded) plus a directional Secondary Link list; clicking a node name opens its detail panel.
- **Soft-Delete Undo Toast:** `폐기` executes immediately without confirmation, toggles the pressed button in place to `폐기 취소` without moving keyboard focus, and displays a bottom-center toast with node title and `폐기 취소` for 10 seconds (pauses only for hovered/focused toasts). Both toast copy and panel button description note that the panel's `폐기 취소` remains available permanently. Up to 3 toasts display at once (newest at bottom pushing older ones upward; overflow queues until a slot frees, starting its 10s timer on display). Discarded nodes remain visible with dashed border and strikethrough.
- **Dragging:** Dragging a node moves its Primary Link subtree as ephemeral view state (never saved or logged; reset via `자동 정렬로 되돌리기`).

## Result Submission and Final Completion

- In `연구 진행`, Lead submits a `Result Submission` pairing a summary with same-organization evidence Artifacts, transitioning the Organization to `결과 검토 중` and freezing a snapshot of the current Goal and Completion Criteria. Submissions appear in Inbox and Organization › Result Review.
- On the submission detail view, the Owner inspects the summary, Completion Criteria, and evidence Artifacts (opening single-item pages) and decides:
  - **Revision request:** Returns the Organization to `연구 진행` with Owner feedback and wakes the Lead. Resubmission creates a new submission linked to the previous one, preserving earlier content and decisions.
  - **`Final Completion`:** Owner-only Control Command (Lead has no tools for Final Completion or `Approval Policy`).
- While in `결과 검토 중`, research write tools are closed, but Owner Messages and Research Map edits still wake the Lead for read-only lookup and replies.
- Organizations in `최종 완료`, `일시정지`, or `중단됨` admit zero new Runs regardless of Wake trigger (persisting across `Server Restart`); Wakes stay queued. Runs already active before Final Completion finish naturally: their research write calls fail, while `send_message` and `write_memory` still succeed.
- Fake Lead submits completed Task Artifacts when asked `결과 제출` in Lead Chat, and echoes Owner feedback into the summary upon revision request.

## Approval Policy

- Per-organization toggles: `작업자 추가` and `GitHub에 올리기` (all off for new Organizations). `GitHub에 올리기` is enforced via Lead instructions reading live policy from Run context rather than product code ([ADR-0005](adr/0005-approval-policy-enforcement-scope.md)).
- Organization › Settings toggles save immediately per item (adjacent status announces item name with `저장하는 중…` / `저장됨`, omitted on initial render and failure), record before/after values in the Event log, and sync across open tabs. No Organization tool can modify Approval Policy.
- **Worker Addition (`작업자 추가`):** Lead supplies a harness Worker Role name plus Provider/Model proposal in `연구 진행`:
  - Policy off: immediately creates the Worker and its independent copies using Lead's proposed Provider/Model.
  - Policy on: freezes the Role/Soul/Skill snapshot into an Inbox Approval request and returns `승인 대기` to the tool call.
  - Policy reads run under the Organization row lock so concurrent toggle + call cleanly serialize to either pre- or post-change policy.
  - Approval creates the Worker from the snapshot; rejection creates nothing. Both wake Lead with the note without altering `Lifecycle Stage`. Worker-addition requests have no revision-request option, remain decidable across stage transitions, allow multiple concurrent pending requests, and stay pending if the policy is later turned off.
- Fake Lead honors `작업자 추가: <Role>` (defaulting to `researcher`) and `결과 제출` only when the entire message matches the request (including polite endings like `… 해 주세요` / `… 부탁해요`), replying normally without acting on negations (`작업자 추가하지 마세요`) or mixed prose.

## Owner Controls, Delivery Modes, and Queued Messages

```text
Owner input in Lead Chat (open Organization)
   │
   ├─ Lead idle (not paused) ─────────> `보내기` (starts a Run)
   │
   ├─ Org or Lead paused ─────────────> `보내기` ──> Queued Message (cap 20/Lead; waits for resume)
   │                                                   ├─ `고치기`
   │                                                   ├─ `취소`
   │                                                   └─ `지금 보내기` ──> prioritized first on resume
   │
   └─ Lead active
        ├─ empty input ───────────────> `실행 중단` (cancels active Run without pausing)
        ├─ default (`Enter`) ─────────> `줄 세우기` ──> Queued Message (cap 20/Lead)
        │                                                ├─ `고치기`
        │                                                ├─ `취소`
        │                                                └─ `지금 보내기` ───┐
        ├─ provider supports steer ───> `실행 중 끼워 넣기`                  │
        │     ├─ accepted -> bound to active Run                             │
        │     └─ declined -> falls back to Queued Message                    │
        └─ interrupt + send ──────────> `중단하고 보내기` <──────────────────┘
                                          └─ cancels active Run + exclusive next-run Wake
                                             (earlier queued and other Wakes follow)
```

### Pause, Resume, and Abort Controls

- Organization › Dashboard exposes Organization pause/resume/abort; Agent Detail exposes per-agent pause/resume. All are immediate Control Commands logged to the Event log and synced across tabs.
- Pause and abort request cancellation on active Runs: the Run's per-run token closes immediately (blocking reads too), and once the Provider finishes cleanup the Run terminates as `취소됨` regardless of Provider return value. No new Run starts for that Agent until cleanup completes.
- Wakes created during pause remain queued and coalesce into one Run per Agent on resume; inputs bound to an Owner-cancelled Run are not re-delivered.
- Organization pause is allowed at any pre-final stage and restores the prior stage on resume. Pausing an already-paused Organization succeeds with `200`, leaves the stage and prior stage (`pausedFrom`) unchanged, and writes no Event; resuming an open, non-paused Organization succeeds with `200`, changes nothing, and writes no Event. Agent pause blocks only that Agent and is not lifted by resuming the Organization.
- **Irreversible confirmations:** Abort (`조직을 중단할까요? 되돌릴 수 없습니다.`) and `Final Completion` prompt once with initial focus on `취소`; `Escape` or `취소` cancels without sending and returns focus to the trigger button; dialogs cannot dismiss while submitting.
- **Closed Organizations (`최종 완료`, `중단됨`):** Control buttons remain visible but disabled; server rejects with `409 organization_closed`. Pending Initial Research Approval and Result Review forms lock under the same rule (showing a reason only for aborted orgs) and drop from Inbox/dashboard pending lists while already-decided records stay visible. The `Approval Policy` and `외부 연결 허용 목록` of a closed Organization can still be changed.
- **Decisions while paused:** Deciding Initial Research Approval or Result Review resumes the Organization (or completes it directly); Worker-addition decisions leave pause unchanged. Decision forms announce this beforehand (`결정하면 재개`, `수정 요청하면 재개 · 최종 완료하면 연구 종료`; Worker addition notes paused state only).
- **No-op Owner commands:** Approval Policy updates, `외부 연결 허용 목록` updates, `Heartbeat` setting updates, Agent rename/`Agent Face` updates, `Inbox Organizing` (read/archive), and Research Map edits succeed without writing an Event (or a Research Map edit-history entry) when all submitted values match the current state. Exception: saving a Role, Soul, or Skill copy still records a revision even when content is unchanged (see [Per-Agent Harness Copy Editing](#per-agent-harness-copy-editing)).

### Lead Chat Composer, Queued Messages, and Delivery Order

- **Composer buttons:** Idle → `보내기`. Active with empty input → `실행 중단`. Active with text → `중단하고 보내기` and `줄 세우기` (`Enter`), plus `실행 중 끼워 넣기` between them only when the active Run's Provider declares steering support. Mode resets per message.
- **`실행 중 끼워 넣기`:** Persists message and steers post-commit into the active Run (`message.steered`). If accepted, binds to that Run in `Delivery Order`; if declined, becomes a `Queued Message`. While in flight, it is not editable and cannot be admitted by another Run; if the server stops mid-steer or the receiving Run ends in `Server Restart`, it reverts to a `next_run` Queued Message (`중단하고 보내기` messages retain priority).
- **`중단하고 보내기`:** Persists Stop Run and the message atomically (two Events), cancels the active Lead Run, and delivers **only** that message to the next Run (earlier queued messages and other Wakes coalesce into the Run after). When the Organization or Lead is paused, no active Run is cancelled (even if a pause-cancelled Run is still cleaning up) and the message is delivered first upon resume.
- **Queued Messages (`줄 세운 메시지 N/20`):** Unadmitted messages (including those waiting while paused) display oldest-first above the composer (`GET …/queued-messages`) and move into the Conversation upon admission. Cap is `maxQueuedMessages = 20` across all Conversations per Lead (disables send button; server returns `409 queue_full`).
  - Hovering or keyboard-focusing an item (always visible on touch/no-hover devices) reveals `고치기` for inline editing (`Enter` saves, `Shift+Enter` newline, `Esc` cancels; preserves queue position and delivery mode; rejects blank), `취소` to withdraw, and `지금 보내기` (available when Lead is active or Organization/Lead is paused; promotes to `중단하고 보내기` while composer keeps `보내기` if paused).
  - Pressing `↑` in an empty composer withdraws the most recent Queued Message and restores its text at the start of the composer.
  - Endpoints `POST /api/organizations/:id/messages/:messageId/{edit,withdraw,send-now}` serialize with admission under `Organization → Agent → Run` locks: already-delivered returns `409 message_delivered` (UI shows `이미 전달된 메시지입니다` toast and moves item into Conversation), cross-org returns `404`, and `고치기`/`지금 보내기` on closed orgs return `409 organization_closed`. Closed Organizations also reject new Owner Messages and new Conversations with `409 organization_closed`, replace the composer with `중단된 조직` or `최종 완료된 조직`, and permit only withdrawal of previously queued messages.
  - Events: `message.edited` (records previous text; activity `사용자가 줄 세운 메시지를 고쳤습니다`), `message.withdrawn` (sets `withdrawn_at`, deletes Wake, removes from Conversation/Lead context; activity `사용자가 줄 세운 메시지를 취소했습니다`), `message.sent_now` + `agent.interrupted`.
- **`Delivery Order` & Pagination:** Owner Messages receive `delivered_seq` and `delivered_at` (Run start time) atomically at admission, so `지금 보내기` messages appear ahead of older queued messages. `GET …/messages` returns the latest 50 delivered messages (`?before=` older, `?after=` newer). Scrolling up or clicking `이전 메시지 보기` prepends older messages while preserving scroll position. Scrolling >64px above bottom shows icon button `맨 아래로` (smooth scroll, instant under reduced motion). Auto-follow keeps pinned to bottom as queue/composer grows and trims oldest cached messages above 100 while pinned (never while reading history; re-fetched on scroll up).
- **`실행 중단`:** Message-free Agent Control Command (`POST …/agents/:agentId/interrupt`). Does not pause; no-op when idle or already cancelling; `409` on closed orgs.

## Notification Outbox and Fake Channel

- **Outbox persistence & delivery:** Lead messages (reports/questions), Approvals (Initial Research Approval, Worker addition), Result Submissions, and failed Runs enqueue outbox rows in the same transaction as their domain record and Event. The server polls on post-commit Event nudge, at startup, and every 5 seconds, claiming due rows briefly, dispatching outside DB transactions, and recording the delivery result only if the claim still holds. Failures retry with exponential backoff from 1s to 5m; crashed claims retry after expiry.
- **Fake channel API:** Ships as the sole Phase 1 channel (server accepts a channel list capped at one):
  - `GET /api/channels/fake/messages` (sent log), `GET /api/notifications` (outbox state; `lastError` holds the last failure's code, not its text; failures that ended together give their codes joined as `A+B`), `POST /api/channels/fake/messages/:id/reply`.
  - Lead message replies accept `{ body, delivery? }` (default `줄 세우기`) and route to that message's Conversation. Approval and Result Submission replies accept `{ decision, note? }` (plus Worker `choices` for approvals).
  - Organization and target entity derive strictly from the Notification, reusing dashboard validation and error codes directly in-process (no self-HTTP): failed-Run replies or text replies to Approvals/Result Submissions return `422 reply_not_allowed`; closed-org replies return `409 organization_closed`; rejected replies persist nothing.
  - Every reply writes one metadata-only server log line (channel, notification ID, reply kind, accepted/rejection reason) without logging body text.
  - Owner Messages, normal completions, Owner cancellations, and `Server Restart` never enqueue notifications; historical events are never backfilled.

## Inbox and Global Shell

### Inbox

- **Panel & Drawer Behavior:** Opened from the rail, `<768px` top bar Inbox button, or Home `주의 필요` card. At `≥1280px`, docks as a non-modal `340px` right panel (focus moves to panel heading on open; closing while focus is inside returns to opener or another visible Inbox button). Below `1280px`, opens as a focus-trapped drawer that closes on item selection (returning focus to opener on close or re-selecting current item, or to the new screen's heading on route change). Openers expose `aria-controls` while open.
- **Queue, Filters, and Organizing:** Unifies Approvals, Result Submissions (retained with decided state), and failed Runs (one per failed Run, retained even if later Runs succeed) across scope (`전체 조직` / `현재 조직`) and filters (`주의 필요`, `전체`, `읽지 않음`, `보관됨`) with counts.
  - `주의 필요` counts undecided Approvals/Result Submissions plus unarchived unread failed Runs (matching rail and org avatar badges). `전체` lists all unarchived items including decided ones.
  - Read/archive state is stored separately as `Inbox Organizing` (logged to Event log for multi-tab sync without mutating decisions, stages, or Wakes). Undecided Approvals and Result Submissions reject archive with `422 archive_not_allowed`. Legacy failed Runs and unorganized decided items default to read.
  - Opening an item marks it read (undecided items stay in `주의 필요` until decided). Clicking an organization avatar in a panel row toggles bulk-selection checkboxes across all rows with a `모두 읽음` action for selected items. Read failures can revert via `읽지 않음` (unavailable for Approvals/Result Submissions). Quick read/archive icons appear on row hover and as text buttons in detail views. Panel rows have only read/archive organizing actions and no domain decision buttons (approval, rejection, revision request, Final Completion); decisions are made only via the decision form in Inbox detail or the canonical view.
- **Inbox Detail (`/inbox/<org>/<kind>/<id>`):** Shows summary and inline decision form (identical command to the canonical view) plus `원래 화면에서 자세히 보기`. Long fields (initial plan, environment spec, result summary) truncate with `앞부분만 보입니다.` and a `<이름> 전체를 원래 화면에서 보기` link.
  - Deciding leaves the decision record in place without auto-advancing. Focus moves to the decision record only when **this** screen's submission succeeded (even if the Event arrived before the HTTP response), never on external Event updates, `409` refreshes, or after the Owner already moved focus elsewhere.
  - Channel notification links route Approvals, Result Submissions, and failed Runs to Inbox detail, and Lead messages to `/orgs/<org>/chat/<conversation>`.
  - Fake Lead trigger `실패 연습` ends a Run in failure without writing anything.

### Global Shell Accessibility

- Route changes via link or back navigation move focus to the new screen's `h1` (or `main` if no `h1` exists once loaded), waiting during load, deferring if the view sets its own focus (e.g., new Conversation composer) or the Owner interacts, and skipping live updates and `replace` navigations.
- Below `768px`, closing the navigation sheet or re-selecting the active route returns focus to `탐색 열기`.
- Page titles format most-specific first (`대시보드 · 조직 이름 · BaboJUBot`), omitting the organization name while loading so previous names never flash. Home includes a screen-reader-only `h1` `연구 조직 홈` even with zero Organizations.
- First `Tab` on every screen reveals a hidden `본문으로 건너뛰기` skip link jumping past rail and section nav to `main`. Lead Chat composer displays a visible focus ring.
- Global Settings placeholders currently hold slots for Research Environment templates, secrets, and messaging app connections alongside active Provider and Claude pre-compaction settings.

## Dashboard and Home Lobby

- **Organization › Dashboard (`GET /api/organizations/:id/dashboard?timeZone=`):**
  - Single read-snapshot response ensuring consistent counts across metrics (Tasks/Runs/Artifacts by status, 14-day Run success rate), four 14-day charts (Runs started by current status, success rate by completion day, Tasks created by current status, Artifacts recorded), 10 recent activities, and all running Agents (including `취소 중` while cleaning up). Scoped strictly to the Organization.
  - Uses browser IANA timezone (falling back to UTC with a UI notice if absent from Postgres tzdata), slicing 14 calendar days through today (0-filled empty days; 23h/25h DST days treated as single days). Refetches at `nextDayAt` (server clock midnight in that timezone) and on Events.
  - Success rate = `completed / (completed + failed)` excluding cancelled and `Server Restart` Runs; days with zero finished Runs show `—` rather than `0%` and display cancel/restart counts separately.
  - Chart bars expose hover tooltips and stay out of Tab order; keyboard/SR users read exact values via `숫자로 보기` tables (captioned with chart name/range/unit, date row headers, Tab-scrollable when overflowing).
  - Running-Agent cards link via `활동 보기` directly to Organization › Activity filtered by `?agent=`.
- **Home Lobby (`GET /api/overview`):**
  - Single read snapshot running 3 SQL queries regardless of Organization count.
  - Top counters: `주의 필요`, active count (excluding cancelling Runs, shown separately), and Organization count.
  - One fixed-order room per Organization (never reorders on status changes; closed Organizations move to a collapsed `끝난 조직` section of dimmed compact rooms). Room header shows name, stage, attention count, one-line goal, `작업 중 N / M명`, and last activity.
  - Fixed seating: Lead at left large desk, Workers in join-order seats (up to 6 per row, wrapping evenly; rooms with ≤6 total Agents use half width, ≥7 use full width). Clicking a character opens Agent Detail.
  - Observable states: working (scrolling monitor + hover/focus speech bubble showing Task title or Wake reason), Lead awaiting decision (standing with `계획 승인` / `작업자 추가 승인` / `결과 검토` question bubble), last Run failed (worried face + red ✕ monitor), paused (sleeping at desk), idle (resting on lounge sofa leaving empty chair + nameplate). Animations stop under reduced motion.
  - Fake Lead trigger `실행 유지 연습` stays active without writing until cancelled.

## Per-Agent Harness Copy Editing

- Edited under Agent Detail › Role/Soul/Skill tabs using a manual-activation tablist (only selected tab in Tab order; `←`/`→` wrapping and `Home`/`End` move focus; `Enter`/`Space` activates, triggering unsaved-change confirmation only on activation; `aria-controls` / `aria-labelledby` wired).
- Saving submits full body plus starting revision number under the Organization row lock, atomically writing the updated copy, an immutable revision (number, editor, server timestamp, full body), an Event, and a Lead edit Wake. Saving identical content still records a revision.
- Concurrent edits fail with `revision_conflict` while preserving editor text; closed Organizations are rejected; cross-org Agent/copy/revision paths return `404`.
- Skill saves validate `SKILL.md` frontmatter (`name` matching directory name, plus `description`). Initial copied content is revision 1 (editor `복사로 생김`); source metadata never changes on edit; peer Agents of the same Role and the harness library stay untouched.
- In-flight Runs finish with their original instructions; the next Run computes its instruction bundle version from copy contents and starts a fresh session only if contents differ from the session's bundle version (re-saving identical text or reverting before running preserves session continuity). Revision history is read-only (no revert, diff, or Agent copy-edit tool). Navigating away or refreshing with unsaved edits prompts before discarding.

## Agent Profiles, Org Chart, and Heartbeat

- **Organization › Agents:** React Flow org chart placing Lead above Workers in creation order (flowing edges for active Workers). Graph region is named `에이전트 조직도 그래프` with link/pan/zoom instructions (no node selection/arrow-move/Escape) and pairs with a collapsible `구성원 목록으로 보기` text list. Below two-card width (e.g., `390px`), stacks Workers indented beneath Lead.
- **Rename & `Agent Face` (`PATCH /api/organizations/:id/agents/:agentId`):**
  - Inline rename (`Enter`/blur saves, `Esc` cancels; duplicate-name errors bind to the input and prevent resending the same name; other failures show form-level notice) and preset face picker (color, eyes, mouth, accessory with live preview).
  - Serialized under `Organization → Agent` locks, emitting `agent.profile_changed` in the same transaction. Names must be 1–40 trimmed chars with no control chars (`422`) and case-insensitively unique per Organization (`409 name_taken`, enforced by DB unique index on `(org, lower(name))`; auto-generated `<Role 표시 이름> N` names avoid all existing names including Lead). Cross-org returns `404`. Editable in any stage; renamed display names flow into the next Run's team context.
  - Uncustomized Agents receive deterministic ID-derived faces. Faces blink when idle, track nearby pointers, animate when active, look worried after failure, and sleep when paused (reduced motion keeps static expressions only).
- **`Heartbeat`:**
  - Toggled and configured (minutes) on Agent Detail. Off by default; interval defaults from `role.json` `heartbeatMinutes` (Lead 60m, Researcher 30m); displays server-computed next scheduled time.
  - Server polls via injected clock every few seconds, writing `heartbeat` Wakes that coalesce with other pending Wakes. Deduplicates if a `heartbeat` Wake is already pending and collapses missed downtime ticks into one. Next tick schedules from Wake creation (or from toggle/interval change). Disabling leaves already-queued `heartbeat` Wakes intact. Suppressed while Organization or Agent is paused (fires once on resume if overdue); locked on closed Organizations. Fake Provider reads context without replying on heartbeat-only Wakes.

## Memory

- Organization tools `write_memory` and `recall_memory` manage `Organization Memory` (shared within one Organization) and `Agent Memory` (private to the writing Agent).
- Organization/Agent scope and provenance (writing Agent, Run) derive strictly from the per-run token; inputs accept no Organization selector, preventing cross-org or cross-agent leakage.
- Phase 1 recalls up to 50 most recent matches via case-insensitive literal substring matching (`%` and `_` match literally). Writing emits a content-free `memory.written` Event.

## Server Restart Recovery, Execution Intents, and DB Retries

```text
Write tool call ──> [Pre-check] ──> [Off-lock Prep] ──> [Commit Intent (tool_operations)]
                                                                 │
                                           ┌─────────────────────┴──────────────────────┐
                                           v                                            v
                                   Normal execution                              Server Restart
                                           │                                            │
                                           v                                            v
                             [Settle Tx: effect + result]               Enqueue intent_recovery Wake
                                                                                        │
                                                                                        v
                                                                        Pre-provider settle & build prompt
                                                                            │                      │
                                                                    ok (<=3 tries)       3 failures / corrupt
                                                                            │                      │
                                                                            v                      v
                                                                    Invoke Provider          [복구 멈춤]
                                                                                         (POST .../recover)
```

### Server Restart Recovery

- Runs active when the server stops terminate as `서버 재시작` and return their admitted Wakes to pending for delivery to a new Run with a new token.
- Graceful shutdown cancels Providers and persists `서버 재시작` immediately; after a crash, startup finalizes every leftover Run (termination + Wake restoration + Event) in one transaction per Run **before** invoking any Provider, notifying Events and nudging Agents only after all leftover Runs are recorded (so Owner Messages arriving during recovery wait until recovery finishes).
- If recovery persistence fails mid-way, server startup aborts without starting any Runs; the next startup finalizes only remaining Runs. Already-finished Run details preserve their original Wakes. Runs with an existing Owner cancel request terminate as `취소됨` without re-delivering inputs.

### What Is Left to Settle

- Global Settings › `실행 환경` lists, under `해결이 필요한 항목`, what the server could not settle by itself and what the Owner can do about it: programs still running after their Run ended, a Supervisor that cannot start Runs, process records that cannot be read, judged or removed, and Docker containers that could not be removed. Which cases are listed is defined in [providers.md](providers.md#notices-for-what-is-left).
- The settings button in the rail carries the number of items in its badge and its accessible name; it shows `!` when the settings could not be loaded. Changes reach every open dashboard through `settings_changed`.
- `다시 확인` (`POST /api/providers/cleanup/recheck`) checks every item again and first tries to finish the cleanup. Only a check that could look removes an item ([when](providers.md#notices-for-what-is-left)); there is no control to dismiss one. The response holds the current settings and the IDs of items that could not be confirmed (`unconfirmed`), so the screen tells apart an item that is still left from one that could not be checked. Requests made during a check share its result.
- Items do not block new Runs. They are held in memory: after a restart, items backed by a record, a container or the Supervisor are found again.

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

## Provider Registry, Capabilities, Sessions, and Usage

- **Registry & Defaults:** Supports multiple named Provider connections (`BABOJUBOT_PROVIDERS` for real CLIs; `pnpm dev` registers `가짜 프로바이더`; E2E runs `BABOJUBOT_FAKE_PROVIDERS=2`). Each connection provides a model list, falling back to its fixed built-in list when fetching fails or returns empty. Global Settings configures Lead and Worker default Provider/Model (empty Model = `기본 모델`). Client-side validation catches unknown connections/models before sending, focusing the first invalid field; on stale-list `422`, refetches lists and highlights the field. Network and server failures display as a form-level notice below the form rather than bound to a field.
- **Lead & Worker Selection:** Lead copies global Lead defaults on creation. Lead queries `list_providers` (returns Worker defaults, connection names, model lists, and readiness status—never concurrency limits) to propose Worker Providers/Models. Omitting Provider freezes current global Worker defaults into the proposal; specifying a Model without a Provider, or an unregistered connection/Model, returns `422` (`unknown_provider` / `unknown_model`). Approval Detail and Inbox Detail let the Owner override per Worker (`choices` → `decidedWorkers`), validating only cells changed by the Owner (matching the server), offering a revert control alongside the `변경` badge, and persisting drafts across navigation (channel replies accept the same `choices`). Network, server, already-decided, and aborted-organization errors on the decision form display as a form-level notice below the form rather than bound to a field. The Lead's original request stays intact; after decision, each Worker displays `Lead 제안` and `결정` side by side with `변경` only on overridden cells.
- **Agent Switch & Concurrency:** Only the Owner changes an Agent's Provider/Model under Agent Detail › `프로바이더` (`agent.provider_changed`, applies next Run; switching Provider resets Model to `기본 모델` and clears all sessions; changing Model alone keeps sessions). Run list rows and Run Detail display the `프로바이더 · 모델` pinned at admission. Per-connection concurrency limit (default `2`, `0` = unlimited) applies across Organizations; global setting updates emit `settings_changed` without org Event rows.
- **Capabilities, Readiness, and Sessions:**
  - Adapters must explicitly declare all capability flags (missing flags fail server startup), verified behaviorally by `@babojubot/runtime/runtime-contract` (`describeRuntimeContract` checks real session memory isolation and steered-message effect on replies).
  - Model-free readiness checks store `준비됨`, `준비안됨`, or `알수없음` plus reason code on startup, Global Settings open, `다시 확인`, and login-required Run failure (non-blocking; never falls back to another connection). Global Settings shows `로그인 명령 복사` only when reason is missing product login; badges also show on creation/approval/agent forms (`준비안됨` remains selectable).
  - Sessions key by `(Agent, Task)` (Task session if all Wakes target one Task, else Agent session) and reset on connection or instruction bundle version mismatch, and resume only in the execution (`격리 실행` or this computer) that made them ([providers.md](providers.md#per-organization-product-folders)); unresumable sessions fall back to a fresh session within the same Run with an activity note.
- **Usage Reporting:** Run Detail `사용량` shows input, output, cache-read, cache-write tokens (non-negative safe integers) and estimated cost (`추정`, non-negative finite number) or muted `보고 안 됨`. Invalid, overflowing, or regressive cumulative values null out only the affected metric (and dependent derived metrics like uncached input), logging the reason to server logs without failing the Run or losing session/termination state; once tainted by an invalid value, a cumulative sum never recovers even if later values are valid. Termination-contract violations outside usage are still recorded as Run failures. Cancelled/empty Runs record partial usage under the same rules. `BABOJUBOT_FAKE_PROVIDER_SETTINGS` configures fake Provider capabilities (E2E `fake-2` disables steering and product login).
- **Tool Registry & Language:** Single tool registry drives HTTP routes, MCP, fake tool client, and Role/Stage gating (the "currently available tools" list is computed by the same predicate though not yet injected into Run requests). Agent instructions and tool descriptions are English; Owner-facing records are instructed in Korean.

## Organization Tools MCP and Workspaces

### MCP Transport and Idempotency

- `/api/tools/*` and `/api/tools/mcp` share handlers, authorization, org scoping, and idempotency storage.
- MCP implements stateless Streamable HTTP JSON supporting protocol versions `2025-03-26`, `2025-06-18`, and `2025-11-25`, requiring `Authorization: Bearer …` per request, exposing `initialize`, `ping`, `tools/list` (filtered by Role/Stage), and `tools/call` (re-checked per call), with no GET streams or server-initiated requests. The tools Relay of isolated Runs applies the [Owner API's](#guarantees-and-unverified-scope) `Host` and `Origin` check to every path except the credential Relay's, without `BABOJUBOT_PUBLIC_ORIGINS`.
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
- Run workspace exposes `workspace.cwd` and `workspace.organization` (shared folder), `personal` (own folder), and `peers` (same-org peer folders, read-only). Unisolated mode relies on instructions; `격리 실행` enforces mounts in Docker containers with `--network none`, opening only required model/login endpoints and post-approval Organization `외부 연결 허용 목록` (`GET` / `PUT /api/organizations/:id/network-policy`, Event `organization.network_policy_changed`; a stored list that cannot be read counts as empty, so research destinations are refused, and logs `organizations.allow-list-unreadable` until it is saved again), starting Providers with trusted image `PATH` and ignoring shared virtualenvs (see [providers.md](providers.md#isolated-execution)).
- **`record_artifact` by `path`:** Accepts `{ taskId, title, path }` relative to the shared workspace or absolute within it.
  - A separate helper process pins the Organization Folder, verifies its workspace identity marker, and walks path segments one by one inside it, following in-bounds symlinks and rejecting escapes without inspecting outside.
  - `..` after symlinks matches OS semantics: Linux/macOS resolve without lexical pre-normalization (rejecting `..` inside the workspace prefix of absolute paths); Windows lexically normalizes `..`. Absolute workspace prefixes must match exact case per segment (drive letter case-insensitive), supporting `\\?\` and `\\?\UNC\server\share\…`. Aliases, Windows admin shares (`\\localhost\C$\…`), 8.3 short names, and case-mismatched absolute prefixes safely over-reject as `path_outside_folder`.
  - Trailing `/` or `/.` on files returns `file_not_found` on Linux/macOS and strips trailing separators on Windows (trailing-separator symlink targets still reject on Windows). On Windows, other-drive paths (`D:x`) return `path_outside_folder`, while device names (`NUL`, `con.txt`), alternate data streams (`a.md:s`), and trailing-dot/space names reject pre-FS as `not_regular_file`.
  - Enforces regular files up to `10 MiB`. Rejections return `422` with actionable English `message` and code: `file_not_found`, `path_outside_folder`, `link_loop`, `not_regular_file`, `file_too_large`, `hard_link_refused`, `file_changed`, or `file_unreadable`. Replaced/mismatched org folder markers or unclassified read errors return `500 internal`.
  - Hard links added after open are not detected (reads remain bound to the opened in-bounds file). In-flight writes do not guarantee atomic snapshots—publish via rename before registering. UTF-8 text extensions (`md`, `markdown`, `txt`, `csv`, `tsv`, `json`, `log`) display content; binary/NUL/invalid UTF-8 displays metadata. Empty files are preserved; raw bytes are excluded from public API responses; HTML and SVG never execute.

## Server Shutdown and Data Directory

- **Graceful shutdown:** Triggered by `SIGINT`, `SIGTERM`, `SIGHUP`, parent IPC message `{ type: "babojubot:stop" }` ([stop-request.ts](../apps/server/src/stop-request.ts), used by E2E; answered with `{ type: "babojubot:stop-received" }`), or parent IPC disconnect.
  - Stops accepting new connections, drains all accepted HTTP requests and server-initiated DB work (even if clients disconnect), then closes DB. Requests accepted mid-shutdown complete and close their connection.
  - Work whose result was already decided (an isolation or readiness check past its limit, cleanup of a run that never launched) is not waited for by the step that started it. Readiness checks are told to stop when shutdown starts; isolation checks when the isolation gate closes, after the runs have ended. Shutdown waits for its end last, up to 5 seconds or a third of the shutdown timeout counted from the start of shutdown, whichever is shorter; what is still running is reported once as `server.late-work-left` and does not change the exit code.
  - Exceeding `BABOJUBOT_SHUTDOWN_TIMEOUT_MS` (default `30s`) logs stalled components and pending requests to stderr and exits non-zero. Container/service stop timeouts (Docker, Kubernetes, systemd) should exceed this value.
- **Startup failure handling:** Preserves the root startup error (logging subsequent DB/embedded-Postgres cleanup errors separately to stderr). If failure occurs after listening starts, rejects only after closing opened resources; if cleanup also fails, rejects with `FailedStartCleanup` carrying both cause and `stopFailure` codes (and logs both if a stop request arrived mid-startup). Embedded Postgres stops at most once.
- **Embedded Postgres:** Runs under the [Supervisor](providers.md#supervisor); without the supervisor the server refuses to start before touching the data folder (an external Postgres needs none). When the server ends without closing Postgres (killed, crashed, or past its shutdown deadline), the supervisor shuts Postgres down on Linux and macOS. On Windows the supervisor and Postgres end with the server, so the next startup recovers from the write-ahead log. A startup waits for an earlier Postgres, and the supervisor that is stopping it, to let go of the folder; if something still holds it after that, or whether something does cannot be read, or Postgres itself refuses because of its lock file or shared memory, the startup stops nothing, refuses to start, and asks the user to check whether another instance uses the folder. A Postgres that ends by itself while the server runs is reported once and not restarted. A new cluster is created in a sibling folder and moved into the data folder only after its creation has ended successfully; when that end cannot be confirmed (such as after a time limit), the sibling folder is left in place. A data folder that holds content but no cluster is refused, and nothing in it is deleted. A temporary cluster's folder is deleted only after nothing is seen to hold it any more; when that cannot be seen, the folder and its owner record are left and the next start of a temporary cluster looks again. A folder with no evidence to look at (left by an earlier version, or made where `mkfifo` is missing) stays until someone deletes it. A persistent folder that lost this evidence (its `<data folder>.owner` was deleted) gets it back when the Postgres this server started there has been stopped. Ephemeral test/E2E embedded instances disable `fsync`; persistent DBs keep `fsync` enabled.
- **Workspace identity marker:** `organizations/<org-id>/workspace-identity.json` stores the Organization ID. Missing or mismatched markers halt Runs and Artifact reads with an explicit error; move or restore this file alongside data folders. Legacy Organizations write it once on first Run.

## Guarantees and Unverified Scope

- **Local trusted Owner API:** No authentication; server and DB bind loopback by default. The server answers `403` before reading anything, on every path and upgrade, unless `Host` is a loopback name (any port), the address that received the connection, or an entry of `BABOJUBOT_PUBLIC_ORIGINS`, and any `Origin` is that same origin. API paths carry the code `forbidden`; screens say which setting to change. This refuses other websites open in the Owner's browser, not other programs, which can send any header. Without `격리 실행`, Agents run under the server's OS account and OS permissions do not block Agents from mutating peer folders, workspace markers, or host loopback APIs/DBs.
- **Isolated execution & auth relay:** Under `격리 실행`, containers never receive host login credentials; the server auth relay injects model auth per Run ([providers.md](providers.md#auth-relay)). Claude, Codex, OpenCode, and Antigravity are verified with real subscriptions inside containers; Kiro CLI, Grok Build, and Cursor Agent lack auth relay and report `준비안됨` (`격리 실행 미지원`). Codex and Antigravity isolated execution also works on symlink-restricted hosts ([providers.md](providers.md#per-organization-product-folders)). Failed relays lock the connection as `준비안됨` (`인증 중계 실패`) until a different login is read. Unisolated Runs receive none of these protections ([providers.md](providers.md#isolated-execution)).
- **Accessibility verification:** E2E checks Chromium accessibility tree, keyboard navigation, computed contrast, and Chrome 200% zoom, but not real screen readers. Secondary text `slate-500` is darkened past Tailwind default to exceed 4.5:1 on `canvas` and `slate-100`, and `slate-400` text is unused. On the Research Map, dimmed text beneath `rm-veil` on unselected nodes intentionally falls below 4.5:1 to prioritize selection contrast. Reduced motion stops all repeating `spin`/`pulse`/flowing-edge animations immediately.
- **Steering boundary:** An accepted `실행 중 끼워 넣기` guarantees handoff to an active Run, not model incorporation if the Run finishes simultaneously. Missing ACK reverts the message to `Queued Message`, risking duplicate delivery on the next Run (Codex checks its transcript once for the message ID, but a message waiting behind a long tool call may not yet appear).
- **Untested races & platform gaps:**
  - Cancel-vs-Provider-registration race in `실행 중단` / `중단하고 보내기` is not reproduced in API tests.
  - Hidden token entry during product login is tested on real POSIX TTYs only (not Windows ConPTY).
  - Standard-privilege Windows embedded DB and console `Ctrl+C` shutdown are untested (Windows CI verifies parent IPC stop-message shutdown and E2E; simultaneous parent+server hard kill leaves orphan Postgres for next startup). macOS does not run entrypoint shutdown or E2E in CI.
  - Supervisor finds new-session and escaped descendants via the Run marker env var. It ends them on Linux; on macOS it signals none of them and the Owner is told instead ([What Is Left to Settle](#what-is-left-to-settle)). Processes that deliberately strip the marker escape detection. Unreadable same-user processes created during the Run in the same cgroup (or time window on macOS) are logged as cleanup failures without being ended or shown, and unrelated ones can cause such log lines — see [providers.md](providers.md#linux-and-macos-new-session-cleanup).
