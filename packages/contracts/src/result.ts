import { z } from "zod";
import { decisionNoteMaxLength } from "./approval.ts";
import { artifactSummarySchema } from "./task.ts";

export const resultSummaryMaxLength = 20_000;
export const resultArtifactsMax = 50;

export const submitResultInputSchema = z.strictObject({
  summary: z.string().trim().min(1).max(resultSummaryMaxLength),
  artifactIds: z
    .array(z.uuid())
    .min(1)
    .max(resultArtifactsMax)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: "근거 산출물은 한 번씩만 적는다",
    }),
});
export type SubmitResultInput = z.infer<typeof submitResultInputSchema>;

/** `pending` 밖의 값은 결정이며 다시 바뀌지 않는다. */
export const resultSubmissionStatuses = [
  "pending",
  "changes_requested",
  "completed",
] as const;
export const resultSubmissionStatusSchema = z.enum(resultSubmissionStatuses);
export type ResultSubmissionStatus = z.infer<
  typeof resultSubmissionStatusSchema
>;

export function submissionAwaitsDecision(
  status: ResultSubmissionStatus
): boolean {
  switch (status) {
    case "pending":
      return true;
    case "changes_requested":
    case "completed":
      return false;
  }
}

export const submissionStatusesAwaitingDecision: readonly ResultSubmissionStatus[] =
  resultSubmissionStatuses.filter((status) => submissionAwaitsDecision(status));

export const resultDecisions = ["request_changes", "complete"] as const;
export const resultDecisionSchema = z.enum(resultDecisions);
export type ResultDecision = z.infer<typeof resultDecisionSchema>;

export const decideResultInputSchema = z
  .strictObject({
    decision: resultDecisionSchema,
    note: z.string().trim().max(decisionNoteMaxLength).optional(),
  })
  .refine((input) => input.decision === "complete" || !!input.note, {
    message: "수정 요청에는 의견이 필요하다",
    path: ["note"],
  });
export type DecideResultInput = z.infer<typeof decideResultInputSchema>;

const time = z.iso.datetime({ offset: true });

export const resultSubmissionSummarySchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  status: resultSubmissionStatusSchema,
  submittedByAgentId: z.uuid(),
  submittedByRunId: z.uuid(),
  previousSubmissionId: z.uuid().nullable(),
  createdAt: time,
  decidedAt: time.nullable(),
});
export type ResultSubmissionSummary = z.infer<
  typeof resultSubmissionSummarySchema
>;
export const resultSubmissionSummaryListSchema = z.array(
  resultSubmissionSummarySchema
);

export const resultSubmissionSchema = resultSubmissionSummarySchema.extend({
  summary: z.string(),
  goal: z.string(),
  completionCriteria: z.string(),
  artifacts: z.array(artifactSummarySchema),
  decisionNote: z.string().nullable(),
});
export type ResultSubmission = z.infer<typeof resultSubmissionSchema>;
