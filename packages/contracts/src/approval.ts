import { z } from "zod";
import { addedLater } from "./added-later.ts";
import {
  flowTemplateSnapshotSchema,
  harnessNameSchema,
  instructionSourceFileSchema,
} from "./harness.ts";
import { heartbeatIntervalSchema } from "./heartbeat.ts";
import { agentSchema, goalMaxLength } from "./organization.ts";
import {
  modelIdSchema,
  providerChoiceSchema,
  providerIdSchema,
  type ProviderChoice,
} from "./provider.ts";

const longText = (max: number) => z.string().trim().min(1).max(max);
export const proposalTextMaxLength = 20_000;
export const decisionNoteMaxLength = 4_000;

export const recordGoalInputSchema = z.strictObject({
  goal: longText(goalMaxLength),
  completionCriteria: longText(goalMaxLength),
});
export type RecordGoalInput = z.infer<typeof recordGoalInputSchema>;

const proposedChoiceFields = {
  provider: providerIdSchema.optional(),
  model: modelIdSchema.nullable().optional(),
};
export type ProposedChoiceInput = {
  provider?: string;
  model?: string | null;
};
const modelNeedsProvider = {
  check: (input: ProposedChoiceInput) =>
    input.model == null || input.provider !== undefined,
  params: { message: "모델은 프로바이더와 함께 적는다", path: ["model"] },
};
export const explicitProposedChoice = (
  input: ProposedChoiceInput
): ProviderChoice | undefined =>
  input.provider === undefined
    ? undefined
    : { provider: input.provider, model: input.model ?? null };
export const resolveProposedChoice = (
  input: ProposedChoiceInput,
  workerDefault: ProviderChoice
): ProviderChoice => explicitProposedChoice(input) ?? workerDefault;

export const maxTeamLines = 10;
export const maxTeamLineCount = 10;

export const requestInitialApprovalInputSchema = z.strictObject({
  plan: longText(proposalTextMaxLength),
  completionCriteria: longText(goalMaxLength).optional(),
  environment: longText(proposalTextMaxLength),
  team: z
    .array(
      z
        .strictObject({
          role: harnessNameSchema,
          count: z.number().int().min(1).max(maxTeamLineCount),
          ...proposedChoiceFields,
        })
        .refine(modelNeedsProvider.check, modelNeedsProvider.params)
    )
    .min(1)
    .max(maxTeamLines)
    .refine((team) => new Set(team.map((m) => m.role)).size === team.length, {
      message: "Role은 한 번씩만 적는다",
    }),
  template: harnessNameSchema,
});
export type RequestInitialApprovalInput = z.infer<
  typeof requestInitialApprovalInputSchema
>;

export const initialResearchProposalSchema = z.object({
  goal: z.string(),
  completionCriteria: z.string(),
  completionCriteriaProposed: addedLater(z.boolean()),
  plan: z.string(),
  environment: z.string(),
  team: z.array(
    z.object({
      role: harnessNameSchema,
      label: z.string(),
      count: z.number().int().positive(),
      files: z.array(instructionSourceFileSchema),
      heartbeatMinutes: addedLater(heartbeatIntervalSchema),
      choice: addedLater(providerChoiceSchema),
    })
  ),
  template: flowTemplateSnapshotSchema,
});
export type InitialResearchProposal = z.infer<
  typeof initialResearchProposalSchema
>;

export const addWorkerInputSchema = z
  .strictObject({ role: harnessNameSchema, ...proposedChoiceFields })
  .refine(modelNeedsProvider.check, modelNeedsProvider.params);
export type AddWorkerInput = z.infer<typeof addWorkerInputSchema>;

export const addWorkerProposalSchema = z.object({
  role: harnessNameSchema,
  label: z.string(),
  files: z.array(instructionSourceFileSchema),
  heartbeatMinutes: addedLater(heartbeatIntervalSchema),
  choice: addedLater(providerChoiceSchema),
});
export type AddWorkerProposal = z.infer<typeof addWorkerProposalSchema>;

export const approvalKinds = ["initial_research", "add_worker"] as const;
export const approvalKindSchema = z.enum(approvalKinds);
export type ApprovalKind = z.infer<typeof approvalKindSchema>;

/** `pending` 밖의 값은 결정이며 다시 바뀌지 않는다. */
export const approvalStatuses = [
  "pending",
  "approved",
  "rejected",
  "changes_requested",
] as const;
export const approvalStatusSchema = z.enum(approvalStatuses);
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;

export function approvalAwaitsDecision(status: ApprovalStatus): boolean {
  switch (status) {
    case "pending":
      return true;
    case "approved":
    case "rejected":
    case "changes_requested":
      return false;
  }
}

export const approvalStatusesAwaitingDecision: readonly ApprovalStatus[] =
  approvalStatuses.filter((status) => approvalAwaitsDecision(status));

export const approvalDecisions = [
  "approve",
  "reject",
  "request_changes",
] as const;
export const approvalDecisionSchema = z.enum(approvalDecisions);
export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

export function approves(decision: ApprovalDecision): boolean {
  switch (decision) {
    case "approve":
      return true;
    case "reject":
    case "request_changes":
      return false;
  }
}

export const approvalKindDecisions = {
  initial_research: approvalDecisions,
  add_worker: ["approve", "reject"],
} as const satisfies Record<ApprovalKind, readonly ApprovalDecision[]>;

export const maxProposedWorkers = maxTeamLines * maxTeamLineCount;

export const decideApprovalInputSchema = z
  .strictObject({
    decision: approvalDecisionSchema,
    note: z.string().trim().max(decisionNoteMaxLength).optional(),
    choices: z
      .array(providerChoiceSchema)
      .min(1)
      .max(maxProposedWorkers)
      .optional(),
  })
  .refine((input) => approves(input.decision) || !!input.note, {
    message: "반려와 수정 요청에는 사유가 필요하다",
    path: ["note"],
  })
  .refine((input) => approves(input.decision) || !input.choices, {
    message: "프로바이더·모델은 승인할 때만 정한다",
    path: ["choices"],
  });
export type DecideApprovalInput = z.infer<typeof decideApprovalInputSchema>;

export const approvalSummarySchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  kind: approvalKindSchema,
  status: approvalStatusSchema,
  requestedByAgentId: z.uuid(),
  previousApprovalId: z.uuid().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  decidedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type ApprovalSummary = z.infer<typeof approvalSummarySchema>;
export const approvalSummaryListSchema = z.array(approvalSummarySchema);

export const decidedWorkerSchema = providerChoiceSchema.extend({
  agentId: z.uuid(),
});
export type DecidedWorker = z.infer<typeof decidedWorkerSchema>;

const decisionFields = {
  decisionNote: z.string().nullable(),
  /** {@link proposedWorkers} 순서다. 승인한 결정에만 있고, 이 필드가 생기기 전에 승인한 요청에는 없다. */
  decidedWorkers: z.array(decidedWorkerSchema).nullable(),
};

export const approvalSchema = z.discriminatedUnion("kind", [
  approvalSummarySchema.extend({
    kind: z.literal("initial_research"),
    proposal: initialResearchProposalSchema,
    ...decisionFields,
  }),
  approvalSummarySchema.extend({
    kind: z.literal("add_worker"),
    proposal: addWorkerProposalSchema,
    ...decisionFields,
  }),
]);
export type Approval = z.infer<typeof approvalSchema>;

/** Lead가 올릴 때의 초기 연구 승인 요청. 아직 아무도 결정하지 않았다. */
export const requestedInitialApprovalSchema = approvalSchema.options[0].extend({
  status: z.literal("pending"),
});

type ProposedMember =
  InitialResearchProposal["team"][number] | AddWorkerProposal;

/** 승인하면 들어올 작업자마다 한 칸. 화면이 보이는 차례, 결정의 `choices`, 들어오는 차례가 모두 이것이다. */
export function proposedMembers(
  subject:
    | { kind: "initial_research"; proposal: InitialResearchProposal }
    | { kind: "add_worker"; proposal: AddWorkerProposal }
): { member: ProposedMember; ordinal: number }[] {
  if (subject.kind === "add_worker")
    return [{ member: subject.proposal, ordinal: 1 }];
  return subject.proposal.team.flatMap((member) =>
    Array.from({ length: member.count }, (_, i) => ({
      member,
      ordinal: i + 1,
    }))
  );
}

/** `ordinal`은 그 Role 안의 순번(1부터)이다. */
export type ProposedWorker = {
  role: string;
  label: string;
  ordinal: number;
  choice: ProviderChoice | undefined;
};

/** 결정의 `choices`와 `decidedWorkers`가 이 순서를 따른다. */
export const proposedWorkers = (
  subject: Parameters<typeof proposedMembers>[0]
): ProposedWorker[] =>
  proposedMembers(subject).map(({ member, ordinal }) => ({
    role: member.role,
    label: member.label,
    ordinal,
    choice: member.choice,
  }));

export const addWorkerResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("added"),
    agent: agentSchema.extend({ role: z.literal("worker") }),
  }),
  z.object({
    status: z.literal("pending_approval"),
    approval: approvalSummarySchema.extend({
      kind: z.literal("add_worker"),
      status: z.literal("pending"),
    }),
  }),
]);
