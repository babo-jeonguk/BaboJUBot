import type {
  DecideResultInput,
  LifecycleStage,
  NewEvent,
  ResultDecision,
  ResultSubmissionStatus,
  SubmitResultInput,
} from "@babojubot/contracts";
import { invariantBroken } from "@babojubot/contracts";
import type { RecordSource } from "./organization.ts";
import type { Wake } from "./run.ts";

type RunRef = { id: string; organizationId: string; agentId: string };

export type NewResultSubmission = {
  id: string;
  organizationId: string;
  submittedByAgentId: string;
  submittedByRunId: string;
  previousSubmissionId: string | null;
  summary: string;
  goal: string;
  completionCriteria: string;
  artifactIds: string[];
  createdAt: string;
};

export function planResultSubmission(
  run: RunRef,
  organization: { goal: string | null; completionCriteria: string | null },
  input: SubmitResultInput,
  previousSubmissionId: string | null,
  { newId, now }: RecordSource
): { submission: NewResultSubmission; stage: LifecycleStage; event: NewEvent } {
  const { goal, completionCriteria } = organization;
  // 초기 연구 승인을 거친 조직에는 목표·완료 기준이 있다. 없으면 기록이 어긋난 것이다.
  if (!goal || !completionCriteria)
    invariantBroken(`organization ${run.organizationId} has no recorded goal`);
  const stage: LifecycleStage = "result_review";
  const submission: NewResultSubmission = {
    id: newId(),
    organizationId: run.organizationId,
    submittedByAgentId: run.agentId,
    submittedByRunId: run.id,
    previousSubmissionId,
    summary: input.summary,
    goal,
    completionCriteria,
    artifactIds: input.artifactIds,
    createdAt: now().toISOString(),
  };
  return {
    submission,
    stage,
    event: {
      organizationId: run.organizationId,
      type: "result.submitted",
      payload: {
        submissionId: submission.id,
        runId: run.id,
        agentId: run.agentId,
        artifactIds: submission.artifactIds,
        stage,
      },
    },
  };
}

const resultDecisionStatus: Record<
  ResultDecision,
  Exclude<ResultSubmissionStatus, "pending">
> = {
  request_changes: "changes_requested",
  complete: "completed",
};

export type ResultDecisionPlan = {
  status: Exclude<ResultSubmissionStatus, "pending">;
  note: string | null;
  decidedAt: string;
  stage: LifecycleStage;
  wake: Wake | null;
  event: NewEvent;
};

export function planResultDecision(
  submission: {
    id: string;
    organizationId: string;
    submittedByAgentId: string;
  },
  input: DecideResultInput,
  { newId, now }: RecordSource
): ResultDecisionPlan {
  const decidedAt = now().toISOString();
  const { organizationId } = submission;
  const note = input.note || null;
  const requestsChanges = input.decision === "request_changes";
  const stage: LifecycleStage = requestsChanges ? "researching" : "completed";
  const wake: Wake | null = requestsChanges
    ? {
        id: newId(),
        organizationId,
        agentId: submission.submittedByAgentId,
        kind: "result_changes_requested",
        resultSubmissionId: submission.id,
        createdAt: decidedAt,
      }
    : null;
  return {
    status: resultDecisionStatus[input.decision],
    note,
    decidedAt,
    stage,
    wake,
    event: {
      organizationId,
      type: "result.decided",
      payload: {
        submissionId: submission.id,
        by: "owner",
        decision: input.decision,
        note,
        stage,
        wokenAgentId: wake?.agentId ?? null,
      },
    },
  };
}
