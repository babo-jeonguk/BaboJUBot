import {
  approvalKindDecisions,
  approves,
  explicitProposedChoice,
  sameProviderChoice,
  proposedWorkers,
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
  if (organization.completionCriteria && input.completionCriteria)
    return "completion_criteria_set";
  if (!organization.completionCriteria && !input.completionCriteria)
    return "completion_criteria_required";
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
  const proposed = !organization.completionCriteria;
  return {
    goal: organization.goal,
    completionCriteria:
      organization.completionCriteria ?? input.completionCriteria!,
    ...(proposed ? { completionCriteriaProposed: true } : {}),
    plan: input.plan,
    environment: input.environment,
    team,
    template,
  };
}

export type ApprovalSubject =
  | { kind: "initial_research"; proposal: InitialResearchProposal }
  | { kind: "add_worker"; proposal: AddWorkerProposal };

export type NewApproval = {
  id: string;
  organizationId: string;
  requestedByAgentId: string;
  requestedByRunId: string;
  previousApprovalId: string | null;
  createdAt: string;
} & ApprovalSubject;

export function planInitialApprovalRequest(
  run: RunRef,
  proposal: InitialResearchProposal,
  previousApprovalId: string | null,
  { newId, now }: RecordSource
): { approval: NewApproval; stage: LifecycleStage; event: NewEvent } {
  const stage: LifecycleStage = "awaiting_approval";
  const approval: NewApproval = {
    id: newId(),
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
  const found = (
    Object.entries(decisionStatus) as [ApprovalDecision, ApprovalStatus][]
  ).find(([, s]) => s === status);
  if (!found) invariantBroken(`approval status ${status} has no decision`);
  return found[0];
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
  const proposed = proposedWorkers(approval);
  if (input.choices && (!approved || input.choices.length !== proposed.length))
    return "choices_mismatch";
  const ownerChoices = (input.choices ?? []).filter((choice, i) => {
    const lead = proposed[i]!.choice;
    return !lead || !sameProviderChoice(choice, lead);
  });
  const choiceProblem = checkProviderChoices(connections, ownerChoices);
  if (choiceProblem) return choiceProblem;
  const choices = proposed.map(
    (w, i) => input.choices?.[i] ?? w.choice ?? workerDefault
  );
  const createdAt = now().toISOString();
  const { organizationId } = approval;
  const workers: NewAgent[] = [];
  const copies: InstructionCopy[] = [];
  let template: FlowTemplateCopy | null = null;
  let completionCriteria: string | null = null;
  let nextStage = stage;
  if (approval.kind === "initial_research") {
    const { proposal } = approval;
    if (approved && proposal.completionCriteriaProposed)
      completionCriteria = proposal.completionCriteria;
    if (approved)
      for (const member of proposal.team)
        for (let i = 1; i <= member.count; i++) {
          // 함께 들어오는 작업자도 팀 순서대로 홈 자리를 받도록 1ms씩 늦춰 들어온 순서를 남긴다.
          const added = planWorker(
            organizationId,
            member,
            [...agentNames, ...workers.map((w) => w.name)],
            {
              newId,
              createdAt: new Date(
                Date.parse(createdAt) + workers.length
              ).toISOString(),
              choice: choices[workers.length]!,
            }
          );
          workers.push(added.worker);
          copies.push(...added.copies);
        }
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
  } else if (approved) {
    const added = planWorker(organizationId, approval.proposal, agentNames, {
      newId,
      createdAt,
      choice: choices[0]!,
    });
    workers.push(added.worker);
    copies.push(...added.copies);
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
