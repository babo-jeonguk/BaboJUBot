import {
  agentRecoveryBlockReasons,
  agentRoles,
  approvalKinds,
  artifactFormats,
  approvalStatuses,
  approvalStatusesAwaitingDecision,
  defaultHeartbeatMinutes,
  inboxItemKinds,
  notificationKinds,
  heartbeatIntervalMaxMinutes,
  instructionKinds,
  lifecycleStages,
  memoryScopes,
  messageAuthors,
  messageDeliveries,
  providerReadinessReasons,
  providerReadinessStatuses,
  discardedNodeStatuses,
  researchMapOperations,
  researchNodeStatuses,
  researchNodeWorkStatuses,
  resultSubmissionStatuses,
  runCancelReasons,
  runStatuses,
  submissionStatusesAwaitingDecision,
  taskStatuses,
  type AgentAppearance,
  type ApprovalProposal,
  type DecidedWorker,
  type Destination,
  type FlowKind,
  type NewEvent,
  type SessionState,
  type SessionMaintenance,
  type OrgToolName,
  type ResearchNodeWorkStatus,
  type Usage,
  type WakeKind,
} from "@babojubot/contracts";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  foreignKey,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const inList = (values: readonly string[]) =>
  sql.raw(values.map((v) => `'${v}'`).join(", "));
const createdAt = () =>
  timestamp("created_at", { withTimezone: true, mode: "date" }).notNull();
/** 시각이 같은 기록도 저장 순서로 가른다. */
const sequence = () =>
  bigint("seq", { mode: "number" }).notNull().generatedAlwaysAsIdentity();

export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    stage: text("stage", { enum: lifecycleStages }).notNull(),
    goal: text("goal"),
    completionCriteria: text("completion_criteria"),
    addWorkerApproval: boolean("add_worker_approval").notNull().default(false),
    publishToGitHubApproval: boolean("publish_to_github_approval")
      .notNull()
      .default(false),
    networkDestinations: jsonb("network_destinations")
      .$type<Destination[]>()
      .notNull()
      .default([]),
    pausedFrom: text("paused_from", { enum: lifecycleStages }),
    workspaceIdentityAt: timestamp("workspace_identity_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
  },
  (t) => [
    check(
      "organizations_paused_from_check",
      sql`(${t.stage} = 'paused') = (${t.pausedFrom} is not null)
        and ${t.pausedFrom} not in ('paused', 'completed', 'stopped')`
    ),
    check(
      "organizations_goal_check",
      sql`${t.completionCriteria} is null or ${t.goal} is not null`
    ),
    check(
      "organizations_stage_check",
      sql`${t.stage} in (${inList(lifecycleStages)})`
    ),
  ]
);

export const agents = pgTable(
  "agents",
  {
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    role: text("role", { enum: agentRoles }).notNull(),
    name: text("name").notNull(),
    paused: boolean("paused").notNull().default(false),
    heartbeatEnabled: boolean("heartbeat_enabled").notNull().default(false),
    heartbeatIntervalMinutes: integer("heartbeat_interval_minutes")
      .notNull()
      .default(defaultHeartbeatMinutes),
    heartbeatDefaultMinutes: integer("heartbeat_default_minutes")
      .notNull()
      .default(defaultHeartbeatMinutes),
    heartbeatNextAt: timestamp("heartbeat_next_at", {
      withTimezone: true,
      mode: "date",
    }),
    appearance: jsonb("appearance").$type<AgentAppearance>(),
    provider: text("provider").notNull(),
    model: text("model"),
    sessionGeneration: integer("session_generation").notNull().default(0),
    recoveryState: text("recovery_state", { enum: ["blocked", "retrying"] }),
    recoveryReason: text("recovery_reason", {
      enum: agentRecoveryBlockReasons,
    }),
    recoverySince: timestamp("recovery_since", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
  },
  (t) => [
    check("agents_role_check", sql`${t.role} in (${inList(agentRoles)})`),
    check(
      "agents_recovery_check",
      sql`(${t.recoveryState} is null and ${t.recoveryReason} is null and ${t.recoverySince} is null)
        or (${t.recoveryState} in ('blocked', 'retrying') and ${t.recoveryReason} in (${inList(agentRecoveryBlockReasons)}) and ${t.recoverySince} is not null)`
    ),
    check(
      "agents_heartbeat_check",
      sql`${t.heartbeatEnabled} = (${t.heartbeatNextAt} is not null)
        and ${t.heartbeatIntervalMinutes} between 1 and ${sql.raw(String(heartbeatIntervalMaxMinutes))}
        and ${t.heartbeatDefaultMinutes} between 1 and ${sql.raw(String(heartbeatIntervalMaxMinutes))}`
    ),
    index("agents_heartbeat_due_idx")
      .on(t.heartbeatNextAt)
      .where(sql`${t.heartbeatEnabled}`),
    index("agents_organization_idx").on(t.organizationId),
    // 다른 기록이 (조직, 에이전트)로 참조해 다른 조직의 에이전트에 묶이지 않게 한다.
    unique("agents_organization_id_id_unique").on(t.organizationId, t.id),
    uniqueIndex("agents_one_lead_per_organization")
      .on(t.organizationId)
      .where(sql`${t.role} = 'lead'`),
    // 이름 규칙은 core `agentNameKey`가 맡고, 이 index는 그 규칙을 거치지 않거나 경합한 쓰기를 막는 마지막 방어선이다.
    // locale C의 lower()는 ASCII만 바꾸므로 core 규칙보다 넓지 않다.
    uniqueIndex("agents_organization_name_unique").on(
      t.organizationId,
      sql`lower(${t.name})`
    ),
  ]
);

export const instructionCopies = pgTable(
  "instruction_copies",
  {
    id: uuid("id").primaryKey(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    agentId: uuid("agent_id").notNull(),
    kind: text("kind", { enum: instructionKinds }).notNull(),
    path: text("path").notNull(),
    content: text("content").notNull(),
    source: text("source").notNull(),
    sourceDigest: text("source_digest").notNull(),
    revision: integer("revision").notNull().default(1),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "instruction_copies_kind_check",
      sql`${t.kind} in (${inList(instructionKinds)})`
    ),
    check("instruction_copies_revision_check", sql`${t.revision} >= 1`),
    foreignKey({
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    uniqueIndex("instruction_copies_agent_path_unique").on(t.agentId, t.path),
    unique("instruction_copies_organization_id_agent_id_id_unique").on(
      t.organizationId,
      t.agentId,
      t.id
    ),
  ]
);

export const runs = pgTable(
  "runs",
  {
    id: uuid("id").primaryKey(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    agentId: uuid("agent_id").notNull(),
    status: text("status", { enum: runStatuses }).notNull(),
    cancelReason: text("cancel_reason", { enum: runCancelReasons }),
    tokenDigest: text("token_digest").notNull().unique(),
    provider: text("provider").notNull(),
    model: text("model"),
    instructionsBundleVersion: text("instructions_bundle_version"),
    sessionBefore: jsonb("session_before").$type<SessionState>(),
    sessionAfter: jsonb("session_after").$type<SessionState>(),
    toolCatalog: jsonb("tool_catalog").$type<OrgToolName[]>(),
    /** 세션 자리(core `sessionTaskOf`)다. 작업 표가 실행 시도를 참조하므로 여기서는 FK를 두지 않는다. */
    sessionTaskId: uuid("session_task_id"),
    sessionGeneration: integer("session_generation").notNull().default(0),
    summary: text("summary"),
    error: text("error"),
    usage: jsonb("usage").$type<Usage>(),
    startedAt: timestamp("started_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [
    check("runs_status_check", sql`${t.status} in (${inList(runStatuses)})`),
    check(
      "runs_cancel_reason_check",
      sql`${t.cancelReason} in (${inList(runCancelReasons)})
        and (${t.cancelReason} is null or ${t.status} in ('running', 'cancelled'))`
    ),
    check(
      "runs_finished_check",
      sql`(${t.status} = 'running') = (${t.finishedAt} is null)`
    ),
    foreignKey({
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    unique("runs_organization_id_id_unique").on(t.organizationId, t.id),
    uniqueIndex("runs_one_running_per_agent")
      .on(t.agentId)
      .where(sql`${t.status} = 'running'`),
    index("runs_running_provider_idx")
      .on(t.provider)
      .where(sql`${t.status} = 'running'`),
    index("runs_organization_agent_idx").on(t.organizationId, t.agentId, t.seq),
  ]
);

/** `read_message_seq`는 `messages`의 받은 순서 값(Lead 메시지는 `seq`, 받은 사용자 메시지는 `delivered_seq`)이다. */
export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").primaryKey(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    title: text("title").notNull(),
    isDefault: boolean("is_default").notNull().default(false),
    readMessageSeq: bigint("read_message_seq", { mode: "number" }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("conversations_organization_id_id_unique").on(
      t.organizationId,
      t.id
    ),
    uniqueIndex("conversations_one_default_per_organization")
      .on(t.organizationId)
      .where(sql`${t.isDefault}`),
  ]
);

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    agentId: uuid("agent_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    author: text("author", { enum: messageAuthors }).notNull(),
    body: text("body").notNull(),
    delivery: text("delivery", { enum: messageDeliveries }),
    sentByRunId: uuid("sent_by_run_id"),
    /** `seq`와 같은 sequence의 값이다(`markDelivered`). 받기 전과 서버 재시작으로 다시 대기한 동안은 비어 있다. */
    deliveredSeq: bigint("delivered_seq", { mode: "number" }),
    deliveredAt: timestamp("delivered_at", {
      withTimezone: true,
      mode: "date",
    }),
    withdrawnAt: timestamp("withdrawn_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "messages_delivered_check",
      sql`${t.deliveredSeq} is null or ${t.author} = 'owner'`
    ),
    check(
      "messages_delivered_at_check",
      sql`(${t.deliveredSeq} is null) = (${t.deliveredAt} is null)`
    ),
    check(
      "messages_withdrawn_check",
      sql`${t.withdrawnAt} is null or ${t.author} = 'owner'`
    ),
    check(
      "messages_author_check",
      sql`${t.author} in (${inList(messageAuthors)})`
    ),
    check(
      "messages_delivery_check",
      sql`${t.delivery} in (${inList(messageDeliveries)})`
    ),
    check(
      "messages_origin_check",
      sql`(${t.author} = 'owner' and ${t.delivery} is not null and ${t.sentByRunId} is null)
        or (${t.author} = 'agent' and ${t.delivery} is null and ${t.sentByRunId} is not null)`
    ),
    foreignKey({
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.sentByRunId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    unique("messages_organization_id_id_unique").on(t.organizationId, t.id),
    index("messages_conversation_idx").on(t.organizationId, t.agentId, t.seq),
    index("messages_conversation_id_idx").on(t.conversationId, t.seq),
  ]
);

export const approvals = pgTable(
  "approvals",
  {
    id: uuid("id").primaryKey(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    kind: text("kind", { enum: approvalKinds }).notNull(),
    status: text("status", { enum: approvalStatuses }).notNull(),
    requestedByAgentId: uuid("requested_by_agent_id").notNull(),
    requestedByRunId: uuid("requested_by_run_id").notNull(),
    previousApprovalId: uuid("previous_approval_id"),
    proposal: jsonb("proposal").$type<ApprovalProposal>().notNull(),
    decisionNote: text("decision_note"),
    decidedWorkers: jsonb("decided_workers").$type<DecidedWorker[]>(),
    decidedAt: timestamp("decided_at", { withTimezone: true, mode: "date" }),
    createdAt: createdAt(),
  },
  (t) => [
    check("approvals_kind_check", sql`${t.kind} in (${inList(approvalKinds)})`),
    check(
      "approvals_status_check",
      sql`${t.status} in (${inList(approvalStatuses)})`
    ),
    check(
      "approvals_decided_check",
      sql`(${t.status} in (${inList(approvalStatusesAwaitingDecision)})) = (${t.decidedAt} is null)`
    ),
    foreignKey({
      columns: [t.organizationId, t.requestedByAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.requestedByRunId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.previousApprovalId],
      foreignColumns: [t.organizationId, t.id],
    }),
    unique("approvals_organization_id_id_unique").on(t.organizationId, t.id),
    uniqueIndex("approvals_one_pending_initial_per_organization")
      .on(t.organizationId)
      .where(
        sql`${t.status} in (${inList(approvalStatusesAwaitingDecision)}) and ${t.kind} = 'initial_research'`
      ),
    index("approvals_organization_idx").on(t.organizationId, t.seq),
  ]
);

export const flowTemplates = pgTable(
  "flow_templates",
  {
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id)
      .unique(),
    approvalId: uuid("approval_id").notNull(),
    name: text("name").notNull(),
    label: text("label").notNull(),
    description: text("description").notNull(),
    nodeKinds: jsonb("node_kinds").$type<FlowKind[]>().notNull(),
    linkKinds: jsonb("link_kinds").$type<FlowKind[]>().notNull(),
    source: text("source").notNull(),
    sourceDigest: text("source_digest").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      columns: [t.organizationId, t.approvalId],
      foreignColumns: [approvals.organizationId, approvals.id],
    }),
  ]
);

const authorCheck = (
  name: string,
  author: AnyPgColumn,
  agentId: AnyPgColumn,
  runId: AnyPgColumn
) =>
  check(
    name,
    sql`(${author} = 'owner' and ${agentId} is null and ${runId} is null)
      or (${author} = 'agent' and ${agentId} is not null and ${runId} is not null)`
  );

export const researchNodes = pgTable(
  "research_nodes",
  {
    id: uuid("id").primaryKey(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    status: text("status", { enum: researchNodeStatuses }).notNull(),
    statusBeforeDiscard: text(
      "status_before_discard"
    ).$type<ResearchNodeWorkStatus>(),
    parentNodeId: uuid("parent_node_id"),
    createdByAuthor: text("created_by_author", {
      enum: messageAuthors,
    }).notNull(),
    createdByAgentId: uuid("created_by_agent_id"),
    createdByRunId: uuid("created_by_run_id"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
  },
  (t) => [
    check(
      "research_nodes_status_check",
      sql`${t.status} in (${inList(researchNodeStatuses)})
        and (${t.statusBeforeDiscard} is null or ${t.statusBeforeDiscard} in (${inList(researchNodeWorkStatuses)}))
        and (${t.status} in (${inList(discardedNodeStatuses)})) = (${t.statusBeforeDiscard} is not null)`
    ),
    check(
      "research_nodes_parent_check",
      sql`${t.parentNodeId} is null or ${t.parentNodeId} <> ${t.id}`
    ),
    authorCheck(
      "research_nodes_author_check",
      t.createdByAuthor,
      t.createdByAgentId,
      t.createdByRunId
    ),
    foreignKey({
      columns: [t.organizationId, t.parentNodeId],
      foreignColumns: [t.organizationId, t.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.createdByAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.createdByRunId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    unique("research_nodes_organization_id_id_unique").on(
      t.organizationId,
      t.id
    ),
    index("research_nodes_organization_idx").on(t.organizationId, t.seq),
  ]
);

export const researchLinks = pgTable(
  "research_links",
  {
    id: uuid("id").primaryKey(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    sourceNodeId: uuid("source_node_id").notNull(),
    targetNodeId: uuid("target_node_id").notNull(),
    kind: text("kind").notNull(),
    createdByAuthor: text("created_by_author", {
      enum: messageAuthors,
    }).notNull(),
    createdByAgentId: uuid("created_by_agent_id"),
    createdByRunId: uuid("created_by_run_id"),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "research_links_endpoints_check",
      sql`${t.sourceNodeId} <> ${t.targetNodeId}`
    ),
    authorCheck(
      "research_links_author_check",
      t.createdByAuthor,
      t.createdByAgentId,
      t.createdByRunId
    ),
    foreignKey({
      columns: [t.organizationId, t.sourceNodeId],
      foreignColumns: [researchNodes.organizationId, researchNodes.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.targetNodeId],
      foreignColumns: [researchNodes.organizationId, researchNodes.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.createdByAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.createdByRunId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    unique("research_links_organization_id_id_unique").on(
      t.organizationId,
      t.id
    ),
    index("research_links_organization_idx").on(t.organizationId, t.seq),
  ]
);

export const tasks = pgTable(
  "tasks",
  {
    id: uuid("id").primaryKey(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    title: text("title").notNull(),
    description: text("description").notNull(),
    status: text("status", { enum: taskStatuses }).notNull(),
    assigneeAgentId: uuid("assignee_agent_id").notNull(),
    parentTaskId: uuid("parent_task_id"),
    researchNodeId: uuid("research_node_id"),
    createdByAgentId: uuid("created_by_agent_id").notNull(),
    createdByRunId: uuid("created_by_run_id").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    reportSummary: text("report_summary"),
    completedByAgentId: uuid("completed_by_agent_id"),
    completedByRunId: uuid("completed_by_run_id"),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: createdAt(),
  },
  (t) => [
    check("tasks_status_check", sql`${t.status} in (${inList(taskStatuses)})`),
    check(
      "tasks_report_check",
      sql`(${t.status} = 'completed') = (${t.completedAt} is not null)
        and num_nulls(${t.completedAt}, ${t.reportSummary}, ${t.completedByAgentId}, ${t.completedByRunId}) in (0, 4)`
    ),
    check(
      "tasks_started_check",
      sql`(${t.status} <> 'open' or ${t.startedAt} is null)
        and (${t.status} <> 'in_progress' or ${t.startedAt} is not null)`
    ),
    foreignKey({
      columns: [t.organizationId, t.assigneeAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.parentTaskId],
      foreignColumns: [t.organizationId, t.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.researchNodeId],
      foreignColumns: [researchNodes.organizationId, researchNodes.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.createdByAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.createdByRunId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.completedByAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.completedByRunId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    unique("tasks_organization_id_id_unique").on(t.organizationId, t.id),
    index("tasks_organization_idx").on(t.organizationId, t.seq),
    index("tasks_research_node_idx").on(t.organizationId, t.researchNodeId),
  ]
);

export const researchMapEdits = pgTable(
  "research_map_edits",
  {
    id: uuid("id").primaryKey(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    editorAuthor: text("editor_author", { enum: messageAuthors }).notNull(),
    editorAgentId: uuid("editor_agent_id"),
    editorRunId: uuid("editor_run_id"),
    operation: text("operation", { enum: researchMapOperations }).notNull(),
    nodeId: uuid("node_id"),
    linkId: uuid("link_id"),
    taskId: uuid("task_id"),
    summary: text("summary").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "research_map_edits_operation_check",
      sql`${t.operation} in (${inList(researchMapOperations)})`
    ),
    authorCheck(
      "research_map_edits_editor_check",
      t.editorAuthor,
      t.editorAgentId,
      t.editorRunId
    ),
    foreignKey({
      columns: [t.organizationId, t.editorAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.editorRunId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.nodeId],
      foreignColumns: [researchNodes.organizationId, researchNodes.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.linkId],
      foreignColumns: [researchLinks.organizationId, researchLinks.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.taskId],
      foreignColumns: [tasks.organizationId, tasks.id],
    }),
    unique("research_map_edits_organization_id_id_unique").on(
      t.organizationId,
      t.id
    ),
    index("research_map_edits_node_idx").on(t.organizationId, t.nodeId, t.seq),
  ]
);

export const taskComments = pgTable(
  "task_comments",
  {
    id: uuid("id").primaryKey(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    taskId: uuid("task_id").notNull(),
    author: text("author", { enum: messageAuthors }).notNull(),
    agentId: uuid("agent_id"),
    runId: uuid("run_id"),
    body: text("body").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "task_comments_author_check",
      sql`(${t.author} = 'owner' and ${t.agentId} is null and ${t.runId} is null)
        or (${t.author} = 'agent' and ${t.agentId} is not null and ${t.runId} is not null)`
    ),
    foreignKey({
      columns: [t.organizationId, t.taskId],
      foreignColumns: [tasks.organizationId, tasks.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.runId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    unique("task_comments_organization_id_id_unique").on(
      t.organizationId,
      t.id
    ),
    index("task_comments_task_idx").on(t.organizationId, t.taskId, t.seq),
  ]
);

export const artifacts = pgTable(
  "artifacts",
  {
    id: uuid("id").primaryKey(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    taskId: uuid("task_id").notNull(),
    title: text("title").notNull(),
    format: text("format", { enum: artifactFormats }).notNull(),
    content: text("content").notNull(),
    file: jsonb("file").$type<import("@babojubot/contracts").ArtifactFile>(),
    fileBytes: text("file_bytes"),
    createdByAgentId: uuid("created_by_agent_id").notNull(),
    createdByRunId: uuid("created_by_run_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "artifacts_format_check",
      sql`${t.format} in (${inList(artifactFormats)})`
    ),
    foreignKey({
      columns: [t.organizationId, t.taskId],
      foreignColumns: [tasks.organizationId, tasks.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.createdByAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.createdByRunId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    unique("artifacts_organization_id_id_unique").on(t.organizationId, t.id),
    index("artifacts_task_idx").on(t.organizationId, t.taskId, t.seq),
  ]
);

export const agentToAgentMessages = pgTable(
  "agent_to_agent_messages",
  {
    id: uuid("id").primaryKey(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    senderAgentId: uuid("sender_agent_id").notNull(),
    senderRunId: uuid("sender_run_id").notNull(),
    recipientAgentId: uuid("recipient_agent_id").notNull(),
    body: text("body").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "agent_to_agent_messages_recipient_check",
      sql`${t.senderAgentId} <> ${t.recipientAgentId}`
    ),
    foreignKey({
      columns: [t.organizationId, t.senderAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.senderRunId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.recipientAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    unique("agent_to_agent_messages_organization_id_id_unique").on(
      t.organizationId,
      t.id
    ),
  ]
);

export const resultSubmissions = pgTable(
  "result_submissions",
  {
    id: uuid("id").primaryKey(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    status: text("status", { enum: resultSubmissionStatuses }).notNull(),
    submittedByAgentId: uuid("submitted_by_agent_id").notNull(),
    submittedByRunId: uuid("submitted_by_run_id").notNull(),
    previousSubmissionId: uuid("previous_submission_id"),
    summary: text("summary").notNull(),
    goal: text("goal").notNull(),
    completionCriteria: text("completion_criteria").notNull(),
    decisionNote: text("decision_note"),
    decidedAt: timestamp("decided_at", { withTimezone: true, mode: "date" }),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "result_submissions_status_check",
      sql`${t.status} in (${inList(resultSubmissionStatuses)})`
    ),
    check(
      "result_submissions_decided_check",
      sql`(${t.status} in (${inList(submissionStatusesAwaitingDecision)})) = (${t.decidedAt} is null)`
    ),
    foreignKey({
      columns: [t.organizationId, t.submittedByAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.submittedByRunId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.previousSubmissionId],
      foreignColumns: [t.organizationId, t.id],
    }),
    unique("result_submissions_organization_id_id_unique").on(
      t.organizationId,
      t.id
    ),
    uniqueIndex("result_submissions_one_pending_per_organization")
      .on(t.organizationId)
      .where(
        sql`${t.status} in (${inList(submissionStatusesAwaitingDecision)})`
      ),
    index("result_submissions_organization_idx").on(t.organizationId, t.seq),
  ]
);

export const resultSubmissionArtifacts = pgTable(
  "result_submission_artifacts",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    submissionId: uuid("submission_id").notNull(),
    artifactId: uuid("artifact_id").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.submissionId, t.artifactId] }),
    unique("result_submission_artifacts_position_unique").on(
      t.submissionId,
      t.position
    ),
    foreignKey({
      columns: [t.organizationId, t.submissionId],
      foreignColumns: [resultSubmissions.organizationId, resultSubmissions.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.artifactId],
      foreignColumns: [artifacts.organizationId, artifacts.id],
    }),
  ]
);

/** 에이전트 편집자 열은 이후 Lead 편집을 위한 자리다. */
export const instructionRevisions = pgTable(
  "instruction_revisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    agentId: uuid("agent_id").notNull(),
    copyId: uuid("copy_id").notNull(),
    number: integer("number").notNull(),
    editorAuthor: text("editor_author", {
      enum: ["copy", "owner", "agent"],
    }).notNull(),
    editorAgentId: uuid("editor_agent_id"),
    editorRunId: uuid("editor_run_id"),
    content: text("content").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("instruction_revisions_number_check", sql`${t.number} >= 1`),
    check(
      "instruction_revisions_editor_check",
      sql`(${t.editorAuthor} in ('copy', 'owner') and ${t.editorAgentId} is null and ${t.editorRunId} is null)
      or (${t.editorAuthor} = 'agent' and ${t.editorAgentId} is not null and ${t.editorRunId} is not null)`
    ),
    foreignKey({
      columns: [t.organizationId, t.agentId, t.copyId],
      foreignColumns: [
        instructionCopies.organizationId,
        instructionCopies.agentId,
        instructionCopies.id,
      ],
    }),
    foreignKey({
      columns: [t.organizationId, t.editorAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.editorRunId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    uniqueIndex("instruction_revisions_copy_number_unique").on(
      t.copyId,
      t.number
    ),
    unique("instruction_revisions_organization_id_id_unique").on(
      t.organizationId,
      t.id
    ),
  ]
);

const sourcelessWakeKinds = ["organization_created", "heartbeat"] as const;
type SourcelessWakeKind = (typeof sourcelessWakeKinds)[number];

const wakeSourceColumns = {
  owner_message: "message_id",
  approval_decision: "approval_id",
  task_assigned: "task_id",
  task_completed: "task_id",
  task_comment: "comment_id",
  agent_to_agent_message: "agent_to_agent_message_id",
  research_map_edit: "map_edit_id",
  instruction_edit: "instruction_revision_id",
  result_changes_requested: "result_submission_id",
  intent_recovery: "interrupted_run_id",
} as const satisfies Record<Exclude<WakeKind, SourcelessWakeKind>, string>;
const wakeKinds = [
  ...Object.keys(wakeSourceColumns),
  ...sourcelessWakeKinds,
] as WakeKind[];

export const wakes = pgTable(
  "wakes",
  {
    id: uuid("id").primaryKey(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    agentId: uuid("agent_id").notNull(),
    kind: text("kind", {
      enum: wakeKinds as [WakeKind, ...WakeKind[]],
    }).notNull(),
    messageId: uuid("message_id"),
    approvalId: uuid("approval_id"),
    taskId: uuid("task_id"),
    commentId: uuid("comment_id"),
    agentToAgentMessageId: uuid("agent_to_agent_message_id"),
    mapEditId: uuid("map_edit_id"),
    instructionRevisionId: uuid("instruction_revision_id"),
    resultSubmissionId: uuid("result_submission_id"),
    interruptedRunId: uuid("interrupted_run_id"),
    runId: uuid("run_id"),
    createdAt: createdAt(),
  },
  (t) => [
    check("wakes_kind_check", sql`${t.kind} in (${inList(wakeKinds)})`),
    check(
      "wakes_source_check",
      sql`(${t.kind} in (${inList([...sourcelessWakeKinds])})
          and num_nonnulls(${t.messageId}, ${t.approvalId}, ${t.taskId}, ${t.commentId}, ${t.agentToAgentMessageId}, ${t.mapEditId}, ${t.instructionRevisionId}, ${t.resultSubmissionId}, ${t.interruptedRunId}) = 0)
        or num_nonnulls(${t.messageId}, ${t.approvalId}, ${t.taskId}, ${t.commentId}, ${t.agentToAgentMessageId}, ${t.mapEditId}, ${t.instructionRevisionId}, ${t.resultSubmissionId}, ${t.interruptedRunId}) = 1
        and (${sql.raw(
          Object.entries(wakeSourceColumns)
            .map(
              ([kind, column]) =>
                `("kind" = '${kind}' and "${column}" is not null)`
            )
            .join(" or ")
        )})`
    ),
    foreignKey({
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.messageId],
      foreignColumns: [messages.organizationId, messages.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.approvalId],
      foreignColumns: [approvals.organizationId, approvals.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.taskId],
      foreignColumns: [tasks.organizationId, tasks.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.commentId],
      foreignColumns: [taskComments.organizationId, taskComments.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.agentToAgentMessageId],
      foreignColumns: [
        agentToAgentMessages.organizationId,
        agentToAgentMessages.id,
      ],
    }),
    foreignKey({
      columns: [t.organizationId, t.mapEditId],
      foreignColumns: [researchMapEdits.organizationId, researchMapEdits.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.instructionRevisionId],
      foreignColumns: [
        instructionRevisions.organizationId,
        instructionRevisions.id,
      ],
    }),
    foreignKey({
      columns: [t.organizationId, t.resultSubmissionId],
      foreignColumns: [resultSubmissions.organizationId, resultSubmissions.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.interruptedRunId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.runId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    index("wakes_pending_idx")
      .on(t.agentId, t.seq)
      .where(sql`${t.runId} is null`),
    index("wakes_run_idx").on(t.runId),
    unique("wakes_organization_id_id_unique").on(t.organizationId, t.id),
    uniqueIndex("wakes_one_pending_heartbeat_per_agent")
      .on(t.agentId)
      .where(sql`${t.kind} = 'heartbeat' and ${t.runId} is null`),
    uniqueIndex("wakes_one_intent_recovery_per_run")
      .on(t.interruptedRunId)
      .where(sql`${t.kind} = 'intent_recovery'`),
    uniqueIndex("wakes_one_organization_created_per_organization")
      .on(t.organizationId)
      .where(sql`${t.kind} = 'organization_created'`),
    uniqueIndex("wakes_message_unique").on(t.messageId),
    uniqueIndex("wakes_approval_unique").on(t.approvalId),
    uniqueIndex("wakes_task_kind_unique")
      .on(t.taskId, t.kind)
      .where(sql`${t.taskId} is not null`),
    uniqueIndex("wakes_comment_unique").on(t.commentId),
    uniqueIndex("wakes_agent_to_agent_message_unique").on(
      t.agentToAgentMessageId
    ),
    uniqueIndex("wakes_map_edit_unique").on(t.mapEditId),
    uniqueIndex("wakes_instruction_revision_unique").on(
      t.instructionRevisionId
    ),
    uniqueIndex("wakes_result_submission_unique").on(t.resultSubmissionId),
  ]
);

/** 서버 재시작으로 다시 대기한 깨우기는 다음 실행 시도에도 묶이므로 깨우기 하나가 여러 실행 시도에 남을 수 있다. */
export const runWakes = pgTable(
  "run_wakes",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    runId: uuid("run_id").notNull(),
    wakeId: uuid("wake_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.wakeId] }),
    foreignKey({
      columns: [t.organizationId, t.runId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.wakeId],
      foreignColumns: [wakes.organizationId, wakes.id],
    }),
    index("run_wakes_wake_idx").on(t.wakeId),
  ]
);

export const memories = pgTable(
  "memories",
  {
    id: uuid("id").primaryKey(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    scope: text("scope", { enum: memoryScopes }).notNull(),
    agentId: uuid("agent_id"),
    content: text("content").notNull(),
    sourceAgentId: uuid("source_agent_id").notNull(),
    sourceRunId: uuid("source_run_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "memories_scope_check",
      sql`${t.scope} in (${inList(memoryScopes)})
        and (${t.scope} = 'agent') = (${t.agentId} is not null)`
    ),
    foreignKey({
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.sourceAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.sourceRunId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    index("memories_scope_idx").on(t.organizationId, t.agentId, t.seq),
  ]
);

export const toolOperations = pgTable(
  "tool_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    agentId: uuid("agent_id").notNull(),
    key: text("key"),
    tool: text("tool").notNull(),
    requestDigest: text("request_digest").notNull(),
    request: text("request"),
    source: jsonb("source"),
    status: text("status", {
      enum: ["accepted", "completed", "refused", "abandoned"],
    })
      .notNull()
      .default("completed"),
    result: jsonb("result"),
    refusal: text("refusal"),
    settleAttempts: integer("settle_attempts").notNull().default(0),
    runId: uuid("run_id").notNull(),
    /** 복구로 정산하면 수락한 실행 시도와 다르다. */
    settledRunId: uuid("settled_run_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("tool_operations_agent_id_key_unique").on(t.agentId, t.key),
    check(
      "tool_operations_status_check",
      sql`(${t.status} = 'accepted' and ${t.result} is null and ${t.refusal} is null and ${t.request} is not null)
        or (${t.status} = 'completed' and ${t.result} is not null and ${t.refusal} is null and ${t.source} is null)
        or (${t.status} = 'refused' and ${t.result} is null and ${t.refusal} is not null and ${t.source} is null)
        or (${t.status} = 'abandoned' and ${t.result} is null and ${t.refusal} is null and ${t.source} is null)`
    ),
    foreignKey({
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.runId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.settledRunId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    index("tool_operations_run_idx").on(t.runId),
  ]
);

export const agentSessions = pgTable(
  "agent_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    agentId: uuid("agent_id").notNull(),
    taskId: uuid("task_id"),
    provider: text("provider").notNull(),
    instructionsBundleVersion: text("instructions_bundle_version"),
    state: jsonb("state").$type<SessionState>().notNull(),
    maintenance: jsonb("maintenance").$type<
      SessionMaintenance & { tools?: OrgToolName[] }
    >(),
    runId: uuid("run_id").notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.taskId],
      foreignColumns: [tasks.organizationId, tasks.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.runId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    unique("agent_sessions_agent_task_unique")
      .on(t.agentId, t.taskId)
      .nullsNotDistinct(),
  ]
);

export const providerReadiness = pgTable(
  "provider_readiness",
  {
    provider: text("provider").primaryKey(),
    status: text("status", { enum: providerReadinessStatuses }).notNull(),
    reason: text("reason", { enum: providerReadinessReasons }),
    checkedAt: timestamp("checked_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
  },
  (t) => [
    check(
      "provider_readiness_status_check",
      sql`${t.status} in (${inList(providerReadinessStatuses)})`
    ),
    check(
      "provider_readiness_reason_check",
      sql`${t.reason} in (${inList(providerReadinessReasons)})
        and (${t.status} = 'ready') = (${t.reason} is null)`
    ),
  ]
);

export const providerDefaults = pgTable(
  "provider_defaults",
  {
    role: text("role", { enum: agentRoles }).primaryKey(),
    provider: text("provider").notNull(),
    model: text("model"),
  },
  (t) => [
    check(
      "provider_defaults_role_check",
      sql`${t.role} in (${inList(agentRoles)})`
    ),
  ]
);

export const providerLimits = pgTable(
  "provider_limits",
  {
    provider: text("provider").primaryKey(),
    maxConcurrentRuns: integer("max_concurrent_runs").notNull(),
  },
  (t) => [
    check(
      "provider_limits_max_concurrent_runs_check",
      sql`${t.maxConcurrentRuns} >= 0`
    ),
  ]
);

export const events = pgTable(
  "events",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    agentId: uuid("agent_id"),
    runId: uuid("run_id"),
    type: text("type").$type<NewEvent["type"]>().notNull(),
    payload: jsonb("payload").$type<NewEvent["payload"]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("events_organization_idx").on(t.organizationId, t.id),
    index("events_agent_idx").on(t.organizationId, t.agentId, t.id),
    index("events_run_idx").on(t.runId, t.id),
    unique("events_organization_id_id_unique").on(t.organizationId, t.id),
    foreignKey({
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.runId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
  ]
);

export const notificationOutbox = pgTable(
  "notification_outbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    eventId: bigint("event_id", { mode: "number" }).notNull(),
    kind: text("kind", { enum: notificationKinds }).notNull(),
    sourceId: uuid("source_id").notNull(),
    /** 내용을 만들지 못해 채널에 넘기지 못한 시도도 센다. claim 번호로도 쓴다. */
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", {
      withTimezone: true,
      mode: "date",
    }),
    claimToken: uuid("claim_token"),
    claimExpiresAt: timestamp("claim_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    sentAt: timestamp("sent_at", { withTimezone: true, mode: "date" }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      "notification_outbox_kind_check",
      sql`${t.kind} in (${inList(notificationKinds)})`
    ),
    check(
      "notification_outbox_claim_check",
      sql`(${t.claimToken} is null) = (${t.claimExpiresAt} is null)
        and (${t.sentAt} is null or ${t.claimToken} is null)`
    ),
    foreignKey({
      columns: [t.organizationId, t.eventId],
      foreignColumns: [events.organizationId, events.id],
    }),
    uniqueIndex("notification_outbox_event_unique").on(t.eventId),
    unique("notification_outbox_organization_id_id_unique").on(
      t.organizationId,
      t.id
    ),
    index("notification_outbox_due_idx")
      .on(t.seq)
      .where(sql`${t.sentAt} is null`),
  ]
);

export const fakeChannelMessages = pgTable(
  "fake_channel_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    seq: sequence(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    notificationId: uuid("notification_id").notNull(),
    kind: text("kind", { enum: notificationKinds }).notNull(),
    sourceId: uuid("source_id").notNull(),
    organizationName: text("organization_name").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    link: text("link").notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.organizationId, t.notificationId],
      foreignColumns: [
        notificationOutbox.organizationId,
        notificationOutbox.id,
      ],
    }),
    uniqueIndex("fake_channel_messages_notification_unique").on(
      t.notificationId
    ),
  ]
);

/** 글 답장은 원본을 답장한 앱 메시지로만 알 수 있어 전송 성공 때 adapter가 돌려준 번호를 남긴다. 번호는 채널마다 따로다. */
export const channelMessages = pgTable(
  "channel_messages",
  {
    channel: text("channel").notNull(),
    appMessageId: text("app_message_id").notNull(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    notificationId: uuid("notification_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.channel, t.appMessageId] }),
    foreignKey({
      columns: [t.organizationId, t.notificationId],
      foreignColumns: [
        notificationOutbox.organizationId,
        notificationOutbox.id,
      ],
    }),
  ]
);

export const inboxStates = pgTable(
  "inbox_states",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    kind: text("kind", { enum: inboxItemKinds }).notNull(),
    approvalId: uuid("approval_id"),
    resultSubmissionId: uuid("result_submission_id"),
    runId: uuid("run_id"),
    read: boolean("read").notNull().default(false),
    archived: boolean("archived").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      "inbox_states_kind_check",
      sql`${t.kind} in (${inList(inboxItemKinds)})`
    ),
    // 보관할 수 있는가는 원본 상태에 달려 열 제약으로 쓰지 못한다(`updateInboxItem`이 지킨다).
    check(
      "inbox_states_source_check",
      sql`num_nonnulls(${t.approvalId}, ${t.resultSubmissionId}, ${t.runId}) = 1
        and ((${t.kind} = 'approval' and ${t.approvalId} is not null)
          or (${t.kind} = 'result_submission' and ${t.resultSubmissionId} is not null)
          or (${t.kind} = 'run_failure' and ${t.runId} is not null))`
    ),
    foreignKey({
      columns: [t.organizationId, t.approvalId],
      foreignColumns: [approvals.organizationId, approvals.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.resultSubmissionId],
      foreignColumns: [resultSubmissions.organizationId, resultSubmissions.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.runId],
      foreignColumns: [runs.organizationId, runs.id],
    }),
    uniqueIndex("inbox_states_approval_unique").on(t.approvalId),
    uniqueIndex("inbox_states_result_submission_unique").on(
      t.resultSubmissionId
    ),
    uniqueIndex("inbox_states_run_unique").on(t.runId),
  ]
);

export const compactionSettings = pgTable(
  "compaction_settings",
  {
    id: integer("id").primaryKey(),
    thresholdTokens: integer("threshold_tokens").notNull(),
    ratioPercent: doublePrecision("ratio_percent").notNull(),
  },
  (t) => [
    check("compaction_settings_singleton", sql`${t.id} = 1`),
    check(
      "compaction_threshold_range",
      sql`${t.thresholdTokens} between 50000 and 1000000`
    ),
    check("compaction_ratio_range", sql`${t.ratioPercent} between 50 and 95`),
  ]
);

export const executionSettings = pgTable(
  "execution_settings",
  {
    id: integer("id").primaryKey(),
    isolated: boolean("isolated").notNull().default(false),
  },
  (t) => [check("execution_settings_singleton", sql`${t.id} = 1`)]
);

/** Durable maintenance dispatch marker. Kept independently of session resets until the process settles. */
export const sessionMaintenanceLeases = pgTable(
  "session_maintenance_leases",
  {
    id: uuid("id").primaryKey(),
    sessionId: uuid("session_id").notNull(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    agentId: uuid("agent_id").notNull(),
    taskId: uuid("task_id"),
    provider: text("provider").notNull(),
    generation: integer("generation").notNull(),
    status: text("status", {
      enum: ["running", "completed", "failed", "unknown"],
    }).notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
  ]
);
