# Feature Scope Baseline

Target product scope, dashboard screen map, out-of-scope boundaries, and open scope decisions for BaboJUBot. Live implemented behavior, APIs, UI interaction details, and response codes live in [current-implementation.md](current-implementation.md); module boundaries and invariant enforcement live in [architecture.md](architecture.md); per-issue completion evidence lives in GitHub Issues and PRs.

## Feature Scope

| Area | Confirmed Scope | Open Decisions |
| --- | --- | --- |
| Organization | Independent `Organization` per `Research Goal`, dedicated `Research Lead` and `Worker` team, 7-stage `Lifecycle Stage` flow. | Detailed data schemas, lifecycle substates. |
| Web Dashboard | High priority. See [Web Dashboard Screen Map](#web-dashboard-screen-map). | Detailed layout and visual design for follow-up screens (UI stack decided in [ADR-0004](adr/0004-paperclip-aligned-stack.md)). |
| Initial Plan and Team | Owner enters a required `Research Goal` and optional `Completion Criteria` when creating an Organization. Lead wakes to propose the initial research plan, team composition, and `Research Environment` specification (including a pre-submission readiness check of the Lead's execution environment), and active research begins only after joint Owner approval. If `Completion Criteria` are left blank, Lead proposes them in the same request and approval confirms them. Rejection or revision requests wake Lead to replan. | — |
| Members (Role, Soul, Skill) | Per-agent Role, Soul, and Skill following `AGENTS.md`, `SOUL.md`, and `SKILL.md` conventions. Each Agent owns an independent copy initialized from the harness library; adding new Workers follows `Approval Policy`. Both Lead and Owner can refine per-agent copies during research, recording a revision on each save. | Detailed file format specifications. |
| Approval Policy | Per-organization toggles, all off by default. Enabled actions convert into `Approval` requests (enforced in product code where feasible, or via agent instructions per [ADR-0005](adr/0005-approval-policy-enforcement-scope.md)). `Initial Research Approval` and `Final Completion` are always mandatory Owner decisions. | Full catalog of policy items. |
| Execution | Task decomposition and assignment, `Wake` generation and coalescing, per-agent optional `Heartbeat`, per-agent pause/resume, and organization-wide pause/resume/abort. | Retry policy. |
| External Jobs | Long-running jobs tracked separately from `Run`s. Completion wakes the initiating Agent. Jobs stay running during pause, cancel on abort, and reconcile after `Server Restart`. | Execution backends (local, SSH, cloud). |
| Research Environment | Specification approved during `Initial Research Approval`; provisioned as the first post-approval Tasks. Actions only the Owner can perform are requested as `Owner To-do`s. | Credential storage and injection mechanism. |
| Collaboration | Direct intra-organization questions and result sharing via durable records and Wakes, Lead coordination, and parent-assignee Wake on subtask completion. | Reassignment rules. |
| Owner Intervention | Lead `Conversation`s and Task comments. Delivery modes: `줄 세우기` (default), `실행 중 끼워 넣기` (available when supported by the active Run's Provider; falls back to `줄 세우기` if declined), `중단하고 보내기`, and message-free `실행 중단`. `Queued Message`s support `고치기`, `취소`, and `지금 보내기`, capped at 20 per Lead. Conversations follow `Delivery Order`, and closed Organizations reject new messages. `Control Command`s take effect immediately. Reversible Owner actions apply immediately with undo; only irreversible actions ask brief confirmation. Direct editing of the `Research Map` and per-agent Role, Soul, and Skill copies. | — |
| Lead Chat | Questions, feedback, and additional work via Conversation (Goal and Completion Criteria are captured in the organization creation dialog). Each Organization has a `Default Conversation` plus on-demand Conversations created on first message. Lead replies in the originating Conversation for Owner Messages and posts proactive updates to the Default Conversation. Phase 1 uses web dashboard chat; Phase 3 connects a messaging app through the same command path ([Implementation Phases](architecture.md#implementation-phases)). | Messaging app selection. |
| Default Research Flow | Problem identification/cataloging → `Hypothesis / Idea` → `Verification Method` → `Experiment / Verification` → Result evaluation and iteration. | Detailed per-stage rules. |
| Research Map and Templates | Graph of `Primary Link`s (at most one primary parent per node) and `Secondary Link`s. Tree layout driven by Primary Links with Secondary Links overlaid lightly; editable on the dashboard. Link kinds and research philosophy are defined by the `Research Flow Template`. | Template schema. |
| Memory | Recall layer over the `Research Record`. Separates `Organization Memory` and `Agent Memory` with strict Organization isolation and `Explicit Sharing`. | Techniques, storage, search, and recall. |
| Budget and Time | Per-organization budget aggregating model cost, External Job cost, and elapsed time. Reaching a limit auto-pauses the Organization and requests additional budget; in-flight External Jobs cancel by default or continue per setting. | Cost accounting details. |
| Reports and Artifacts | Proactive updates on key progress, issues, decisions, and on-demand reports; per-research `Artifact`s; Top-Down/MECE reports. Messaging app `Notification`s are restricted to Lead reports/questions, `Approval`s, `Owner To-do`s, `Result Submission`s, and error/budget/job alerts. | Quality/evidence verification details (next-action suggestions optional). |
| Completion | `Completion Criteria` are entered by the Owner at creation or proposed by Lead and confirmed during `Initial Research Approval`. Lead submits a `Result Submission`; Owner review leads to `Final Completion` or returns to active research on revision request. | Handling mid-research Completion Criteria changes. |
| Organization Tools / API | Single run-scoped tool contract authenticated by per-run token covering Tasks, collaboration, memory, Research Records, Artifacts, Approvals, and External Jobs, plus Run context assembly. | Exposure format, context selection and sizing. |
| Language | Agent-facing instructions and inter-agent traffic (Role docs, Soul, Skill, tool descriptions, inter-agent messages, memory) are in English. Owner-facing Organization records (Lead replies, Task titles/descriptions/comments/completion reports, Artifacts, Research Nodes, Result Submissions, initial plans, progress summaries) are in Korean. Role docs include Korean output instructions, and Owner-visible tool input fields carry `Write in Korean.`. Template and Role display names and descriptions are in Korean. The server does not enforce language at runtime, and updating library instructions leaves existing Organization copies unchanged. | — |
| Research Roles and Skills | Guidelines, inputs/outputs, required tools, and verification contracts for goal/planning, investigation, hypothesis, verification, review, and synthesis; composable per Organization. | Initial role lineup and application model. |
| Result Review and Iteration | Agents evaluate evidence and decide among hypothesis revision, follow-up verification, replanning, or `Result Submission`, recording choices and rationale. | Per-template iteration, stall handling, evaluation split. |

### Default Research Flow

```text
+------------------+     +-------------------+     +---------------------+
| Research Problem | --> | Hypothesis / Idea | --> | Verification Method |
+------------------+     +-------------------+     +---------------------+
         ^                                                    |
         |                  revise / replan                   v
+-------------------+                              +---------------------------+
| Result Evaluation | <--------------------------- | Experiment / Verification |
+-------------------+                              +---------------------------+
         |
         | criteria met
         v
+-------------------+     Owner review     +------------------+
| Result Submission | -------------------> | Final Completion |
+-------------------+                      +------------------+
```

## Web Dashboard Screen Map

Adapts core Paperclip dashboard workflows to research organizations and adds dedicated research views. All screens update live over the Event stream. The `Phase 1` column marks target walking-skeleton scope, not implementation completion—see [current-implementation.md](current-implementation.md) for live behavior and UI interaction details.

| Screen | Target Scope | Phase 1 |
| --- | --- | --- |
| Global Shell | Organization list and status sidebar, organization creation dialog (name, Research Goal, optional Completion Criteria, Lead Provider/Model, then redirect to Lead Chat), command palette and search operators, keyboard shortcuts, toasts, org-scoped full-text search, active write-target indicator. | Sidebar and organization creation |
| Home | Agent lobby showing `Needs Attention`, active count, and organization count; one fixed-order room per Organization (closed Organizations collapsed below) displaying stage, goal, active count, last activity, and fixed-seat Agent avatars reflecting live observable state. | ✅ |
| Inbox | Unified queue for `Approval`s, `Owner To-do`s, `Result Submission`s, failed `Run`s, and budget alerts. Filters for `Needs Attention`, all, unread, and archived; read/archive organizing that preserves decided items and forbids archiving undecided items. | ✅ |
| Organization › Dashboard | Key metrics, 14-day charts, running Agents, recent activity, pause/resume/abort controls. | ✅ |
| Organization › Lead Chat | Web chat with multi-conversation list (`Default Conversation` pinned at top), Lead-state-aware composer (`보내기`, `실행 중단`, `중단하고 보내기`, `실행 중 끼워 넣기`, `줄 세우기`), `Queued Message` queue (`고치기`, `취소`, `지금 보내기`, cap 20), `Delivery Order` pagination, and read-only view for closed Organizations. | ✅ |
| Organization › Activity | Live stream of Runs, tool-call summaries, messages, and state changes with per-agent filter. | ✅ |
| Organization › Tasks | List, Kanban, grouping, filters, and Task detail (self-report summary, comment thread, docs, Artifacts, linked Research Node, External Job attributes). | List and detail (summary, comments, Artifacts, linked node) |
| Organization › Research Map | Interactive graph, right-side node detail panel (plan, metrics, figures, linked Tasks), per-iteration metric trends. | View, basic editing, node position drag |
| Organization › Agents | Org chart linking Lead to Workers (avatar, name, role, status; click opens detail), pan/zoom/fit on wide screens, indented list on narrow screens. | ✅ |
| Organization › Agent Detail | Status, recent Runs (with Provider/Model per row), Provider/Model switch, rename and `Agent Face` editor, pause/resume, `Heartbeat` toggle/interval, timeout, and per-agent Role/Soul/Skill copy editor (revision list, view, revert, diff). | ✅ except timeout and revision revert/diff |
| Organization › Run Detail | Transcript (collapsible results), sub-failures, context composition breakdown. Displays model reasoning only when publicly returned by the Provider. | Simplified |
| Organization › External Jobs | Status, logs, cost, per-job cancel. | — |
| Organization › Artifacts | List, single-item view, document revisions, gallery. | Single-item view only |
| Organization › Recurring Work | Schedules, run history, test run. | — |
| Organization › Cost and Budget | Per-agent/model costs, estimated vs. actual billing split, budget policy and incidents. | — |
| Organization › Audit and Timeline | Full change feed including Control Commands; Gantt chart including External Job spans. | — |
| Organization › Result Review | `Result Submission` review leading to revision request or `Final Completion`. | ✅ |
| Organization › Memory and Sharing | Memory inspection and `Explicit Sharing` management (scope finalized in memory design). | — |
| Organization › Settings | `Approval Policy` toggles, budget, job-limit handling, connected channels. | Policy toggles `작업자 추가` and `GitHub에 올리기` |
| Global Settings | Providers (Lead/Worker default Provider/Model, per-connection concurrency limits, readiness status), Research Environment templates, secrets, messaging app connections. | Provider defaults, limits, readiness, Claude pre-compaction settings ✅; placeholders for the rest |

**Navigation & Panel Layout:** Detail views entered from lists (Tasks, Agents, Artifacts, Runs, Inbox items) open on dedicated routes. Only Inbox uses a right-hand drawer/panel, with the Research Map's node detail panel as the sole exception. Organization navigation groups views into sections as screens grow.

### Out of Scope

- Multi-user features (Members, Invites, Access, Board claim)
- Projects and Goals (replaced by `Research Map`)
- Experimental dashboard constructs (Cases, Pipelines, Status cards)
- Team catalog marketplace, Experimental flags, Auto Review, expiring approval sessions
- Direct Owner-to-Worker chat (Owner speaks to Workers only through Task comments; research direction goes through the Research Lead)
- Deferred candidates for later evaluation: Plugins and organization Import/Export

## Orchestration Environment vs. Research Harness

```text
+-----------------------------------------------------------------------+
|  orchestration (Product-Enforced Runtime & Governance)                |
|  Surface  <-->  Control Plane  <-->  Agent Runtime  <-->  Memory Port |
|  Enforces: org boundaries, approvals, budgets, execution controls     |
+-----------------------------------------------------------------------+
                                  | loads per-agent copies at Run assembly
                                  v
+-----------------------------------------------------------------------+
|  research-harness (Agent-Driven Research Methodology)                 |
|  Roles, Souls, Skills, Research Flow Templates, evidence/report tools |
|  Decides: research strategy, hypotheses, experiments, next actions    |
+-----------------------------------------------------------------------+
```

- **`orchestration`**: Execution, collaboration, memory access, and Owner interaction environment for AI Organizations. Enforces organization boundaries, approvals, budgets, and execution controls in product code. Corresponds to Surface, Control Plane, Agent Runtime, and Memory port in [architecture.md](architecture.md).
- **`research-harness`**: Roles, Skills, procedures, evidence/experiment/evaluation/reporting assets supporting autonomous research by Lead and Workers. Agents own research strategy and next-action judgment, and Organizations can swap in templates embodying different research philosophies.

## Scope Principles

- Specific games, competitions, models, or GPUs are example applications, not premises of the common engine.
- A single self-hosting `Owner` operates the platform; multi-user permission models are out of scope.
- GitHub blockers gate feature implementation; reference research and design review may proceed before upstream implementation completes.
- Role documents and agent prompts alone never count as enforcement for approvals or organization boundaries.
