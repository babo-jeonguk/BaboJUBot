import {
  approvalKindDecisions,
  approves,
  explicitProposedChoice,
  sameProviderChoice,
  proposedMembers,
  resolveProposedChoice,
  orgToolNames,
  orgTools,
  type AddWorkerProposal,
  type AgentRole,
  type ApprovalDecision,
  type ApprovalStatus,
  type DecidedWorker,
  type FlowTemplateCopy,
  type InitialResearchProposal,
  type InstructionCopy,
  type LifecycleStage,
  type NewEvent,
  type OrgToolName,
  type ProviderChoice,
  type RecordGoalInput,
  type RequestInitialApprovalInput,
  type ToolRefusalReason,
  invariantBroken,
} from "@babojubot/contracts";
import type { HarnessLibraryContents } from "./harness.ts";
import type { NewAgent, RecordSource } from "./organization.ts";
import {
  checkProviderChoices,
  providerChoiceProblems,
  type ProviderChoiceProblem,
  type ProviderModels,
} from "./provider.ts";
import type { Wake } from "./run.ts";
import { planWorker } from "./worker.ts";

export type ToolCheck = { ok: true } | { ok: false; reason: ToolRefusalReason };

export function checkToolCall(
  tool: OrgToolName,
  { role, stage }: { role: AgentRole; stage: LifecycleStage }
): ToolCheck {
  const { roles, stages } = orgTools[tool];
  if (!roles.includes(role)) return { ok: false, reason: "role" };
  if (stages !== "any" && !stages.includes(stage))
    return { ok: false, reason: "stage" };
  return { ok: true };
}

export const availableOrgTools = (actor: {
  role: AgentRole;
  stage: LifecycleStage;
}): OrgToolName[] =>
  orgToolNames.filter((tool) => checkToolCall(tool, actor).ok);

export type RunRef = { id: string; organizationId: string; agentId: string };

export const toolRefusedEvent = (
  run: RunRef,
  tool: OrgToolName,
  stage: LifecycleStage,
  reason: ToolRefusalReason
): NewEvent => ({
  organizationId: run.organizationId,
  type: "tool.refused",
  payload: { runId: run.id, agentId: run.agentId, tool, stage, reason },
});

export function planGoalRecord(
  run: RunRef,
  input: RecordGoalInput
): { stage: LifecycleStage; event: NewEvent } {
  const stage: LifecycleStage = "planning";
  return {
    stage,
    event: {
      organizationId: run.organizationId,
      type: "organization.goal_recorded",
      payload: { runId: run.id, agentId: run.agentId, ...input, stage },
    },
  };
}

export const proposalProblems = [
  "goal_missing",
  "completion_criteria_required",
  "completion_criteria_set",
  "unknown_role",
  "unknown_template",
  ...providerChoiceProblems,
] as const;
export type ProposalProblem = (typeof proposalProblems)[number];

export function buildInitialResearchProposal(
  organization: { goal: string | null; completionCriteria: string | null },
  input: RequestInitialApprovalInput,
  library: HarnessLibraryContents,
  {
    workerDefault,
    connections,
  }: { workerDefault: ProviderChoice; connections: ProviderModels }
): InitialResearchProposal | ProposalProblem {
  if (!organization.goal) return "goal_missing";
  const { completionCriteria: recorded } = organization;
  if (recorded && input.completionCriteria) return "completion_criteria_set";
  const completionCriteria = recorded || input.completionCriteria;
  if (!completionCriteria) return "completion_criteria_required";
  const team: InitialResearchProposal["team"] = [];
  for (const member of input.team) {
    const role = library.roles.get(member.role);
    if (!role || role.agent !== "worker") return "unknown_role";
    team.push({
      role: member.role,
      label: role.label,
      count: member.count,
      files: role.files,
      heartbeatMinutes: role.heartbeatMinutes,
      choice: resolveProposedChoice(member, workerDefault),
    });
  }
  const template = library.templates.get(input.template);
  if (!template) return "unknown_template";
  const choiceProblem = checkProviderChoices(
    connections,
    input.team.flatMap((m) => explicitProposedChoice(m) ?? [])
  );
  if (choiceProblem) return choiceProblem;
  return {
    goal: organization.goal,
    completionCriteria,
    ...(recorded ? {} : { completionCriteriaProposed: true }),
    plan: input.plan,
    environment: input.environment,
    team,
    template,
  };
}

export type ApprovalSubject =
  | { kind: "initial_research"; proposal: InitialResearchProposal }
  | { kind: "add_worker"; proposal: AddWorkerProposal };

/** 올리는 승인 요청. 결정은 아직 없다. */
export type NewApproval<K extends ApprovalSubject["kind"]> = {
  id: string;
  status: "pending";
  organizationId: string;
  requestedByAgentId: string;
  requestedByRunId: string;
  previousApprovalId: string | null;
  createdAt: string;
} & Extract<ApprovalSubject, { kind: K }>;

export function planInitialApprovalRequest(
  run: RunRef,
  proposal: InitialResearchProposal,
  previousApprovalId: string | null,
  { newId, now }: RecordSource
): {
  approval: NewApproval<"initial_research">;
  stage: LifecycleStage;
  event: NewEvent;
} {
  const stage: LifecycleStage = "awaiting_approval";
  const approval: NewApproval<"initial_research"> = {
    id: newId(),
    status: "pending",
    organizationId: run.organizationId,
    kind: "initial_research",
    requestedByAgentId: run.agentId,
    requestedByRunId: run.id,
    previousApprovalId,
    proposal,
    createdAt: now().toISOString(),
  };
  return {
    approval,
    stage,
    event: {
      organizationId: run.organizationId,
      type: "approval.requested",
      payload: {
        approvalId: approval.id,
        kind: approval.kind,
        runId: run.id,
        agentId: run.agentId,
        stage,
      },
    },
  };
}

export const decisionStatus: Record<
  ApprovalDecision,
  Exclude<ApprovalStatus, "pending">
> = {
  approve: "approved",
  reject: "rejected",
  request_changes: "changes_requested",
};

export function decisionOfStatus(status: ApprovalStatus): ApprovalDecision {
  switch (status) {
    case "approved":
      return "approve";
    case "rejected":
      return "reject";
    case "changes_requested":
      return "request_changes";
    case "pending":
      return invariantBroken("a pending approval has no decision");
  }
}

/** 승인으로 들어올 작업자 하나. `ownerOverride`는 Lead의 제안과 다르게 사용자가 고른 것이다. */
type WorkerPick = {
  member: ReturnType<typeof proposedMembers>[number]["member"];
  choice: ProviderChoice;
  ownerOverride: ProviderChoice | null;
};

function pickWorkers(
  approval: ApprovalSubject,
  choices: ProviderChoice[] | undefined,
  workerDefault: ProviderChoice
): WorkerPick[] | "choices_mismatch" {
  const members = proposedMembers(approval);
  if (choices && choices.length !== members.length) return "choices_mismatch";
  return members.map(({ member }, i) => {
    const lead = member.choice;
    const owner = choices?.[i];
    return {
      member,
      choice: owner ?? lead ?? workerDefault,
      ownerOverride:
        owner && !(lead && sameProviderChoice(owner, lead)) ? owner : null,
    };
  });
}

export type ApprovalDecisionPlan = {
  status: Exclude<ApprovalStatus, "pending">;
  note: string | null;
  decidedAt: string;
  stage: LifecycleStage;
  /** 이 결정으로 조직의 완료 기준이 되는 Lead 제안. 제안을 승인할 때만 있다. */
  completionCriteria: string | null;
  workers: NewAgent[];
  /** 승인으로 생긴 작업자마다의 프로바이더·모델. 승인할 때만 있다. */
  decidedWorkers: DecidedWorker[] | null;
  copies: InstructionCopy[];
  template: FlowTemplateCopy | null;
  wake: Wake;
  event: NewEvent;
};

export type PendingApproval = {
  id: string;
  organizationId: string;
  requestedByAgentId: string;
} & ApprovalSubject;

export function planApprovalDecision(
  approval: PendingApproval,
  input: {
    decision: ApprovalDecision;
    note?: string;
    choices?: ProviderChoice[];
  },
  {
    stage,
    agentNames,
    workerDefault,
    connections,
  }: {
    stage: LifecycleStage;
    agentNames: string[];
    workerDefault: ProviderChoice;
    connections: ProviderModels;
  },
  { newId, now }: RecordSource
):
  | ApprovalDecisionPlan
  | "decision_not_allowed"
  | "choices_mismatch"
  | ProviderChoiceProblem {
  const allowed: readonly ApprovalDecision[] =
    approvalKindDecisions[approval.kind];
  if (!allowed.includes(input.decision)) return "decision_not_allowed";
  const approved = approves(input.decision);
  if (input.choices && !approved) return "choices_mismatch";
  const picks = approved
    ? pickWorkers(approval, input.choices, workerDefault)
    : [];
  if (picks === "choices_mismatch") return picks;
  const choiceProblem = checkProviderChoices(
    connections,
    picks.flatMap((pick) => pick.ownerOverride ?? [])
  );
  if (choiceProblem) return choiceProblem;
  const createdAt = now().toISOString();
  const { organizationId } = approval;
  const workers: NewAgent[] = [];
  const copies: InstructionCopy[] = [];
  for (const { member, choice } of picks) {
    // 함께 들어오는 작업자도 제안한 차례대로 홈 자리를 받도록 1ms씩 늦춰 들어온 순서를 남긴다.
    const added = planWorker(
      organizationId,
      member,
      [...agentNames, ...workers.map((w) => w.name)],
      {
        newId,
        createdAt: new Date(
          Date.parse(createdAt) + workers.length
        ).toISOString(),
        choice,
      }
    );
    workers.push(added.worker);
    copies.push(...added.copies);
  }
  let template: FlowTemplateCopy | null = null;
  let completionCriteria: string | null = null;
  let nextStage = stage;
  if (approval.kind === "initial_research") {
    const { proposal } = approval;
    if (approved && proposal.completionCriteriaProposed)
      completionCriteria = proposal.completionCriteria;
    template = approved
      ? {
          ...proposal.template,
          id: newId(),
          organizationId,
          approvalId: approval.id,
          createdAt,
        }
      : null;
    nextStage = approved ? "researching" : "planning";
  }
  const note = input.note || null;
  return {
    status: decisionStatus[input.decision],
    note,
    decidedAt: createdAt,
    stage: nextStage,
    completionCriteria,
    workers,
    decidedWorkers: approved
      ? workers.map((w) => ({
          agentId: w.id,
          provider: w.provider,
          model: w.model,
        }))
      : null,
    copies,
    template,
    wake: {
      id: newId(),
      organizationId,
      agentId: approval.requestedByAgentId,
      kind: "approval_decision",
      approvalId: approval.id,
      createdAt,
    },
    event: {
      organizationId,
      type: "approval.decided",
      payload: {
        approvalId: approval.id,
        kind: approval.kind,
        by: "owner",
        decision: input.decision,
        note,
        stage: nextStage,
        createdAgentIds: workers.map((w) => w.id),
        wokenAgentId: approval.requestedByAgentId,
        ...(completionCriteria ? { completionCriteria } : {}),
      },
    },
  };
}
