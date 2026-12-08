# BaboJUBot Research Organization

Shared domain language for an autonomous AI research organization platform, independent of any specific research discipline or provider.

## Language

### Organizations & Agents

**Research Goal**:
The top-level objective pursued by a single research organization. Individual literature searches or experiments toward that objective are tasks, not research goals.
_Avoid_: Calling an individual task a Research Goal

**Organization**:
An independent research unit dedicated to one Research Goal, with its own Research Lead, Worker team, and isolated memory.
_Avoid_: Grouping multiple top-level Research Goals into one Organization

**Lifecycle Stage**:
The current phase of an Organization: `목표 설정`, `계획 수립`, `승인 대기`, `연구 진행`, `일시정지`, `결과 검토 중`, `최종 완료`, or `중단됨`.
_Avoid_: Calling Research Flow Template phases or task statuses Lifecycle Stages

**Research Lead**:
The AI lead responsible for planning, task delegation, coordination, and Owner communication within one Organization.
_Avoid_: A shared lead across multiple Organizations

**Worker**:
An AI team member within an Organization that executes assigned tasks and collaborates directly with peers in the same Organization.

**Agent**:
Any AI member of an Organization—either a Research Lead or a Worker.
_Avoid_: Calling a Provider process or session an Agent

**Agent Name**:
The editable display name uniquely identifying an Agent within its Organization; new Workers receive a default name in the `<Role 표시 이름> N` pattern.

**Agent Face**:
The customizable character avatar displayed beside an Agent on the dashboard, reflecting observable Agent state without affecting instructions or permissions.
_Avoid_: Describing the avatar as internal model emotion or reasoning state

**Provider**:
An external agent program that executes an Agent's Runs (or the built-in fake provider for model-free demos). Each Agent selects one Provider, which may serve multiple Models.
_Avoid_: Executor, runner, runtime; calling model vendors (such as Anthropic or OpenAI) a Provider

**Model**:
The language model invoked by a Provider during a Run.

**Supervisor**:
A small per-run product binary that spawns the Provider process, owns its entire process tree, and terminates that tree when the Run ends or the server exits. It is not a Provider.
_Avoid_: Launcher, wrapper, or bare "runner"

**Network Allow List**:
The per-organization set of external destinations (host and port) that an Organization's Agents may reach after Initial Research Approval under isolated execution. Managed exclusively by the Owner and empty (deny-all) by default, excluding built-in Provider model and login endpoints.
_Avoid_: Firewall rules, whitelist

**Relay**:
The out-of-run product component bridging a network-isolated container to allowed external destinations and Organization tools for the lifetime of a single Run.
_Avoid_: Calling the Relay a gateway or tunnel

### Work, Runs & Recovery

**Task**:
An individual unit of work executed inside an Organization to advance its Research Goal, distinct from the top-level Research Goal and the Organization itself.

**Run**:
A single invocation of one Agent. A Run is typically associated with a Task but may occur without one; long-running External Jobs that outlive the invocation are not Runs.
_Avoid_: Task, External Job, or bare "execution"

**External Job**:
A long-running job started during a Run that continues after the Run finishes (such as model training), recording status, cost, and results in the Research Record and waking its initiating Agent upon completion.
_Avoid_: Calling an External Job a Run or a Task

**Wake**:
An event signaling that an Agent needs a new Run—such as organization creation, task assignment, incoming message, subtask completion, approval decision, Owner edit, or External Job completion. Pending Wakes for an Agent coalesce into one Run, except for an Interrupt and Send message, which runs first on its own.

**Heartbeat**:
A periodic Wake triggered on a configured interval even when no other event has occurred, toggled independently per Agent.
_Avoid_: Calling every Run a Heartbeat

**Server Restart**:
A Run end reason indicating that the server stopped while the Run was in progress, distinct from Run failure or Owner cancellation; its Wakes remain eligible to be processed again.
_Avoid_: Calling Server Restart a failure

**Execution Intent**:
A single committed Organization tool write that an Agent intends to perform. One Run may contain multiple Execution Intents, and two separately committed writes with identical payloads are distinct Execution Intents.
_Avoid_: Calling an uncommitted model plan or an entire Run an Execution Intent

**Settlement**:
Resolving the final outcome of an Execution Intent: applying its effect and recording the first result, definitively rejecting it with no effect, or declining execution due to Owner control.
_Avoid_: Cost settlement, or saving Run completion state

**Recovery Block**:
A state preventing an Agent from advancing after a Server Restart because an Execution Intent could not be settled (missing source data, conflicting records, or exhausted retries); only an Owner recovery retry resumes settlement.
_Avoid_: Calling a Recovery Block paused or a Run failure

**Idempotency Key**:
An identifier attached by an Agent to a single state-changing Organization tool call so retries with the same Agent, key, tool, and input return the original result without repeating the side effect.
_Avoid_: Values that change across retries, such as a Run ID

### Records, Memory & Workspaces

**Research Record**:
The authoritative record of what actually happened inside an Organization: tasks, messages, artifacts, the Research Map, and approval decisions.
_Avoid_: Calling the Research Record memory

**Event**:
A durable record of a single state change scoped to an Organization, consumed by the dashboard and notification channels to update views and alerts.
_Avoid_: Organization-less Events, or calling a UI alert itself an Event

**Organization Memory**:
Curated context derived from Research Records and lessons learned for recall across Agents within one Organization. It complements rather than replaces the Research Record and is never shared across Organizations automatically.

**Agent Memory**:
Private context retained by a single Agent to continue its own work, distinct from Organization Memory even within the same Organization.

**Explicit Sharing**:
The Owner-initiated act of making designated content from one Organization available to another Organization.

**Artifact**:
A file, dataset, or report captured and preserved during research, retaining its exact contents from registration. Having Artifacts does not imply verified results or completed research.
_Avoid_: Calling an Artifact a final result

**Organization Folder**:
The shared folder for an Organization's Lead and Workers holding user-facing reports and shareable deliverables eligible for Artifact registration.
_Avoid_: Treating it as scratch space for intermediate experimental clutter

**Personal Folder**:
A per-agent working folder for intermediate notes and experimental scratch files, readable (not writable) by peer Agents in the same Organization.

### Owner Interaction & Conversations

**Owner**:
The single human operator who self-hosts BaboJUBot and holds authority over approvals, control commands, and final completion across all Organizations.
_Avoid_: Board, or assuming multiple users or team permission models

**Control Command**:
A direct decision issued by the Owner to the product without going through the Research Lead—such as approving or rejecting proposals, pausing, resuming, or aborting an Agent or Organization, stopping a Run, or adjusting budgets—taking effect immediately.
_Avoid_: Calling feedback or new work sent to the Lead a Control Command

**Owner To-do**:
An action that only the Owner can perform (such as entering credentials or provisioning a paid account), requested by the Lead and distinct from an Approval that asks for a decision.
_Avoid_: Calling an Owner To-do a Task

**Owner Message**:
Feedback, a new work request, a question sent by the Owner to the Research Lead, or a comment left on a Task. The receiving Agent decides how to incorporate and prioritize it.
_Avoid_: Command, directive

**Queue**:
The default delivery mode for an Owner Message: deliver the message to the Agent's next Run without interrupting an active Run (or start a Run if idle).
_Avoid_: "Apply to next run" (former term)

**Interrupt and Send**:
A delivery mode pairing a Stop Run Control Command with an Owner Message so the next Run receives only that message, while previously queued messages wait for the following Run.
_Avoid_: "Interrupt and apply" (former term)

**Queued Message**:
An Owner Message in a Lead Conversation that has not yet been admitted to a Run (including messages waiting while paused). Until admitted, it may be edited in place (`고치기`), withdrawn (`취소`), or promoted to Interrupt and Send (`지금 보내기`).
_Avoid_: Pending message, held message

**Stop Run**:
A Control Command that cancels an Agent's active Run without sending a message or pausing the Agent, allowing subsequent Wakes to start new Runs normally.
_Avoid_: Confusing Stop Run with aborting an Organization or pausing an Agent

**Conversation**:
A message thread between the Owner and an Organization's Research Lead. An Organization may have multiple Conversations, ordered by Delivery Order; closed Organizations are read-only.
_Avoid_: Calling a Task comment thread or peer Agent messages a Conversation

**Delivery Order**:
The canonical ordering of messages in a Conversation: Owner Messages are ordered by when a Lead Run admits them (preserving send order within a batch), and Lead messages by when they are written. Queued Messages do not yet have a position.
_Avoid_: Treating send order or storage order as Conversation order, or inventing a separate term like "chat history"

**Default Conversation**:
The initial Conversation created with an Organization, where the Lead posts proactive updates not triggered by an Owner Message (such as post-approval updates or task completion reports).

### Governance, Completion & Inbox

**Approval Policy**:
The per-organization Owner-managed configuration specifying which optional Agent actions require Owner Approval.

**Approval**:
A proposal requiring Owner judgment—either mandatory by product rule (Initial Research Approval) or enabled by Approval Policy (such as adding a Worker)—together with the Owner's decision.
_Avoid_: Calling peer Agent reviews or Final Completion an Approval

**Team Approval**:
The Owner's decision approving the Lead's initial team proposal, or approving a new Worker addition when required by Approval Policy.

**Initial Research Approval**:
The mandatory Owner decision approving the Lead's initial research plan, initial team composition, and research environment specification before active research begins.

**Completion Criteria**:
The conditions research outcomes must satisfy, entered by the Owner at creation or proposed by the Lead and confirmed during Initial Research Approval. Satisfying Completion Criteria is distinct from Final Completion.

**Result Submission**:
The Lead's formal report of outcomes believed to satisfy Completion Criteria, submitted with evidence Artifacts for Owner review.

**Final Completion**:
The state reached when the Owner reviews a Result Submission and confirms that the Organization's research is complete.

**Inbox**:
The cross-organization queue of items requiring Owner decision or review: Approvals, Result Submissions (retained with their outcome after decision), and failed Runs.
_Avoid_: Calling messaging-app Notifications or Lead Conversations the Inbox

**Needs Attention**:
The subset of Inbox items still awaiting Owner action: undecided Approvals, undecided Result Submissions, and unarchived unread failed Runs.
_Avoid_: Treating an actively running Agent as Needs Attention

**Notification**:
An outbound delivery of an Organization event (Lead message, Approval, Result Submission, or failed Run) to an external messaging channel. Sending a Notification neither marks an Inbox item read nor approves it.
_Avoid_: Calling an Inbox item a Notification

**Inbox Organizing**:
Owner-applied read and archive markers on Inbox items that do not alter decisions, Lifecycle Stages, or Wakes; undecided items cannot be archived.
_Avoid_: Treating read or archived status as approval or resolution

### Research Map & Templates

**Research Problem**:
A question or problem that must be solved to achieve the top-level Research Goal, distinct from candidate Hypotheses and executable Tasks.

**Hypothesis / Idea**:
A candidate answer or approach to a Research Problem, never treated as a verified result before validation.

**Verification Method**:
A planned method for testing whether a Hypothesis / Idea holds; one Hypothesis may have multiple Verification Methods.

**Experiment / Verification**:
An execution activity that carries out a Verification Method, linking Hypothesis, method, Task, and outcomes.

**Research Map**:
The structured graph recording and navigating relationships and progress across Problems, Hypotheses, Verification Methods, Experiments, and Results.

**Research Environment**:
The set of compute, datasets, tools, repositories, and external accounts an Organization uses to conduct research, specified in the initial research plan.

**Primary Link**:
The relationship between a Research Node and its single primary parent, forming the tree backbone of the Research Map.

**Secondary Link**:
An additional non-tree relationship between Research Nodes with no cardinality limit, typed by the Research Flow Template.

**Research Node**:
A single entity on the Research Map (such as a Research Problem, Hypothesis / Idea, Verification Method, Experiment / Verification, or Result).
_Avoid_: Calling a Research Node a Task or a Lifecycle Stage

**Research Flow Template**:
A reusable definition of research philosophy, node kinds, and link kinds supporting workflows beyond the default problem–hypothesis–verification flow.
