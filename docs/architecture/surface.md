# Surface

## Features

The dashboard shows Organization activity, Tasks, Research Maps, Agent profiles and the Inbox. The Owner directs the Research Lead through Conversations and contacts Workers through Task comments. The fake channel exercises notification delivery locally.

## Relationships

- **Control Plane** receives commands, scoped queries and replies from the dashboard and channel adapters.

### Conversations

Each Organization pins its Default Conversation. A new Conversation is persisted on its first message. Replies follow the originating thread. Closed Organizations remain readable. A Conversation belonging to another Organization is never visible. The dashboard discards older reads when applying a successful edit.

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
  - Delivery never marks an Inbox item read or approves it.

## Notification Outbox and Fake Channel

- **Outbox persistence & delivery:** Lead messages (reports/questions), Approvals (Initial Research Approval, Worker addition), Result Submissions, and failed Runs enqueue outbox rows in the same transaction as their domain record and Event. The server polls on post-commit Event nudge, at startup, and every 5 seconds, claiming due rows briefly, dispatching outside DB transactions, and recording the delivery result only if the claim still holds. Failures retry with exponential backoff from 1s to 5m; crashed claims retry after expiry.
- **Fake channel API:** The server supports one channel. The fake channel omits Owner To-dos and budget and job alerts.
  - `GET /api/channels/fake/messages` (sent log), `GET /api/notifications` (outbox state; `lastError` holds the last failure's code, not its text; failures that ended together give their codes joined as `A+B`), `POST /api/channels/fake/messages/:id/reply`.
  - Lead message replies accept `{ body, delivery? }` (default `줄 세우기`) and route to that message's Conversation. Approval and Result Submission replies accept `{ decision, note? }` (plus Worker `choices` for approvals).
  - Organization and target entity derive strictly from the Notification, reusing dashboard validation and error codes directly in-process (no self-HTTP): failed-Run replies or text replies to Approvals/Result Submissions return `422 reply_not_allowed`; closed-org replies return `409 organization_closed`; rejected replies persist nothing.
  - Every reply writes one metadata-only server log line (channel, notification ID, reply kind, accepted/rejection reason) without logging body text.
  - Owner Messages, normal completions, Owner cancellations, and `Server Restart` never enqueue notifications; historical events are never backfilled.

## Provider selection and approval

Global Settings lets the Owner choose default connections and Models. The form focuses the first invalid field. When a stale list causes a `422` response, refresh the choices and highlight the invalid field. Network and server errors appear below the form.

Approval Detail and Inbox Detail preserve drafts across navigation. The Owner can revert a `변경` badge to the Lead’s proposal. Validate only changed cells. Channel replies use the same choices. After approval, display `Lead 제안` and `결정` side by side and mark only overrides. Run lists and Run Detail show the selection pinned at admission.

Readiness badges appear on creation, approval and Agent forms. A `준비안됨` connection remains selectable. Show `로그인 명령 복사` only for missing product login.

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

- **Accessibility verification:** E2E checks Chromium accessibility tree, keyboard navigation, computed contrast, and Chrome 200% zoom, but not real screen readers. Secondary text `slate-500` is darkened past Tailwind default to exceed 4.5:1 on `canvas` and `slate-100`, and `slate-400` text is unused. On the Research Map, dimmed text beneath `rm-veil` on unselected nodes intentionally falls below 4.5:1 to prioritize selection contrast. Reduced motion stops all repeating `spin`/`pulse`/flowing-edge animations immediately.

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
