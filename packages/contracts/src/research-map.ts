import { z } from "zod";
import { flowKindSchema } from "./harness.ts";
import type { LifecycleStage } from "./organization.ts";
import { artifactSummarySchema, taskSchema } from "./task.ts";

const text = (max: number) => z.string().trim().min(1).max(max);
export const researchNodeTitleMaxLength = 300;
export const researchNodeBodyMaxLength = 20_000;
const kindName = flowKindSchema.shape.name;

export const researchNodeStatuses = [
  "proposed",
  "in_progress",
  "done",
  "rejected",
  "discarded",
] as const;
export const researchNodeStatusSchema = z.enum(researchNodeStatuses);
export type ResearchNodeStatus = z.infer<typeof researchNodeStatusSchema>;

export const researchNodeWorkStatusSchema = researchNodeStatusSchema.exclude([
  "discarded",
]);
export type ResearchNodeWorkStatus = z.infer<
  typeof researchNodeWorkStatusSchema
>;
export const researchNodeWorkStatuses = researchNodeWorkStatusSchema.options;

export function workStatusOf(
  status: ResearchNodeStatus
): ResearchNodeWorkStatus | null {
  switch (status) {
    case "discarded":
      return null;
    case "proposed":
    case "in_progress":
    case "done":
    case "rejected":
      return status;
  }
}

export function isDiscarded(status: ResearchNodeStatus): boolean {
  return workStatusOf(status) === null;
}

export const discardedNodeStatuses: readonly ResearchNodeStatus[] =
  researchNodeStatuses.filter((status) => isDiscarded(status));

export function acceptsOwnerMapEdit(stage: LifecycleStage): boolean {
  switch (stage) {
    case "researching":
    case "paused":
    case "result_review":
      return true;
    case "goal_setting":
    case "planning":
    case "awaiting_approval":
    case "completed":
    case "stopped":
      return false;
  }
}

export const createResearchNodeInputSchema = z.strictObject({
  kind: kindName,
  title: text(researchNodeTitleMaxLength),
  body: z.string().trim().max(researchNodeBodyMaxLength).default(""),
  parentNodeId: z.uuid().optional(),
});
export type CreateResearchNodeInput = z.input<
  typeof createResearchNodeInputSchema
>;

export const updateResearchNodeInputSchema = z
  .strictObject({
    title: text(researchNodeTitleMaxLength).optional(),
    body: z.string().trim().max(researchNodeBodyMaxLength).optional(),
    status: researchNodeWorkStatusSchema.optional(),
  })
  .refine(
    (x) =>
      x.title !== undefined || x.body !== undefined || x.status !== undefined,
    { message: "title, body or status is required" }
  );
export type UpdateResearchNodeInput = z.infer<
  typeof updateResearchNodeInputSchema
>;

export const assignResearchNodeParentInputSchema = z.strictObject({
  parentNodeId: z.uuid(),
});
export type AssignResearchNodeParentInput = z.infer<
  typeof assignResearchNodeParentInputSchema
>;

export const changeResearchNodeParentInputSchema = z.strictObject({
  parentNodeId: z.uuid().nullable(),
});
export type ChangeResearchNodeParentInput = z.infer<
  typeof changeResearchNodeParentInputSchema
>;

export const addResearchLinkInputSchema = z.strictObject({
  sourceNodeId: z.uuid(),
  targetNodeId: z.uuid(),
  kind: kindName,
});
export type AddResearchLinkInput = z.infer<typeof addResearchLinkInputSchema>;

export const linkTaskResearchNodeInputSchema = z.strictObject({
  researchNodeId: z.uuid(),
});
export type LinkTaskResearchNodeInput = z.infer<
  typeof linkTaskResearchNodeInputSchema
>;

export const emptyCommandInputSchema = z.strictObject({});

const time = z.iso.datetime({ offset: true });

export const mapActorSchema = z.discriminatedUnion("author", [
  z.object({ author: z.literal("owner") }),
  z.object({
    author: z.literal("agent"),
    agentId: z.uuid(),
    runId: z.uuid(),
  }),
]);
export type MapActor = z.infer<typeof mapActorSchema>;

export const researchNodeSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  kind: z.string(),
  title: z.string(),
  body: z.string(),
  status: researchNodeStatusSchema,
  statusBeforeDiscard: researchNodeWorkStatusSchema.nullable(),
  /** 주 연결의 ID는 이 노드(자식)의 ID다. */
  parentNodeId: z.uuid().nullable(),
  createdBy: mapActorSchema,
  createdAt: time,
  updatedAt: time,
});
export type ResearchNode = z.infer<typeof researchNodeSchema>;

export const researchLinkSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  sourceNodeId: z.uuid(),
  targetNodeId: z.uuid(),
  kind: z.string(),
  createdBy: mapActorSchema,
  createdAt: time,
});
export type ResearchLink = z.infer<typeof researchLinkSchema>;

/** 노드·보조 연결은 만든 순서대로다. */
export const researchMapSchema = z.object({
  nodes: z.array(researchNodeSchema),
  links: z.array(researchLinkSchema),
});
export type ResearchMap = z.infer<typeof researchMapSchema>;

export const researchMapOperations = [
  "create_node",
  "update_node",
  "assign_parent",
  "change_parent",
  "add_link",
  "discard_node",
  "restore_node",
  "link_task",
  "relink_task",
  "unlink_task",
] as const;
export const researchMapOperationSchema = z.enum(researchMapOperations);
export type ResearchMapOperation = z.infer<typeof researchMapOperationSchema>;

export const researchMapEditSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  editor: mapActorSchema,
  operation: researchMapOperationSchema,
  nodeId: z.uuid().nullable(),
  linkId: z.uuid().nullable(),
  taskId: z.uuid().nullable(),
  summary: z.string(),
  createdAt: time,
});
export type ResearchMapEdit = z.infer<typeof researchMapEditSchema>;

/** 편집 기록은 오래된 것부터다. */
export const researchNodeDetailSchema = researchNodeSchema.extend({
  tasks: z.array(taskSchema),
  artifacts: z.array(artifactSummarySchema),
  edits: z.array(researchMapEditSchema),
});
export type ResearchNodeDetail = z.infer<typeof researchNodeDetailSchema>;
