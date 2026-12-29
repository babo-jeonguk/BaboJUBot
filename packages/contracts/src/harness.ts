import { z } from "zod";
import { agentRoleSchema } from "./organization.ts";

/** Agent Skills의 `name` 규칙과 같다. */
export const harnessNameSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);

/** `path`는 지침 bundle 안의 상대 경로다(`AGENTS.md`, `SOUL.md`, `skills/<name>/SKILL.md`). */
export const instructionFileSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});
export type InstructionFile = z.infer<typeof instructionFileSchema>;

export const instructionSourceFileSchema = instructionFileSchema.extend({
  source: z.string(),
  sourceDigest: z.string(),
});
export type InstructionSourceFile = z.infer<typeof instructionSourceFileSchema>;

export const instructionKinds = ["role", "soul", "skill"] as const;
export const instructionKindSchema = z.enum(instructionKinds);
export type InstructionKind = z.infer<typeof instructionKindSchema>;

/** 저장하는 열이 32비트 정수다. */
export const instructionRevisionNumberSchema = z
  .number()
  .int()
  .positive()
  .max(2 ** 31 - 1);

export const instructionCopySchema = instructionSourceFileSchema.extend({
  id: z.uuid(),
  organizationId: z.uuid(),
  agentId: z.uuid(),
  kind: instructionKindSchema,
  revision: instructionRevisionNumberSchema,
  createdAt: z.iso.datetime({ offset: true }),
});
export type InstructionCopy = z.infer<typeof instructionCopySchema>;

export const instructionMaxBytes = 1024 * 1024;

/** `agent`는 아직 쓰는 곳이 없다(사본을 고치는 조직 도구가 없다). */
export const instructionEditorSchema = z.discriminatedUnion("author", [
  z.object({ author: z.literal("copy") }),
  z.object({ author: z.literal("owner") }),
  z.object({ author: z.literal("agent"), agentId: z.uuid(), runId: z.uuid() }),
]);
export type InstructionEditor = z.infer<typeof instructionEditorSchema>;

export const instructionRevisionSummarySchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  agentId: z.uuid(),
  copyId: z.uuid(),
  number: instructionRevisionNumberSchema,
  editor: instructionEditorSchema,
  createdAt: z.iso.datetime({ offset: true }),
});
export type InstructionRevisionSummary = z.infer<
  typeof instructionRevisionSummarySchema
>;

export const instructionRevisionSchema =
  instructionRevisionSummarySchema.extend({
    path: z.string(),
    content: z.string(),
  });
export type InstructionRevision = z.infer<typeof instructionRevisionSchema>;

// 짝 없는 UTF-16 surrogate. UTF-8로 저장하면 다른 글자로 바뀌므로 받지 않는다.
const loneSurrogate =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const editInstructionCopyInputSchema = z.strictObject({
  content: z
    .string()
    .refine((s) => !loneSurrogate.test(s), "올바른 유니코드 글자가 아닙니다")
    .refine(
      (s) => new TextEncoder().encode(s).byteLength <= instructionMaxBytes,
      "지침 파일이 1 MiB를 넘습니다"
    ),
  expectedRevision: z.number().int().positive(),
});
export type EditInstructionCopyInput = z.infer<
  typeof editInstructionCopyInputSchema
>;

export const agentInstructionsSchema = z.object({
  agentId: z.uuid(),
  bundleVersion: z.string().nullable(),
  copies: z.array(instructionCopySchema),
});
export type AgentInstructions = z.infer<typeof agentInstructionsSchema>;

export const flowKindSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  label: z.string().trim().min(1),
});
export type FlowKind = z.infer<typeof flowKindSchema>;

export const flowTemplateDefinitionSchema = z.strictObject({
  label: z.string().trim().min(1),
  description: z.string(),
  nodeKinds: z.array(flowKindSchema).min(1),
  linkKinds: z.array(flowKindSchema),
});
export type FlowTemplateDefinition = z.infer<
  typeof flowTemplateDefinitionSchema
>;

export const flowKindsSchema = flowTemplateDefinitionSchema.pick({
  nodeKinds: true,
  linkKinds: true,
});
export type FlowKinds = z.infer<typeof flowKindsSchema>;

export const flowTemplateSnapshotSchema = flowTemplateDefinitionSchema.extend({
  name: harnessNameSchema,
  source: z.string(),
  sourceDigest: z.string(),
});
export type FlowTemplateSnapshot = z.infer<typeof flowTemplateSnapshotSchema>;

export const flowTemplateCopySchema = flowTemplateSnapshotSchema.extend({
  id: z.uuid(),
  organizationId: z.uuid(),
  approvalId: z.uuid(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type FlowTemplateCopy = z.infer<typeof flowTemplateCopySchema>;

export const harnessLibrarySchema = z.object({
  roles: z.array(
    z.object({
      name: harnessNameSchema,
      label: z.string(),
      agent: agentRoleSchema,
      skills: z.array(harnessNameSchema),
    })
  ),
  templates: z.array(
    flowTemplateDefinitionSchema.extend({ name: harnessNameSchema })
  ),
});
export type HarnessLibrary = z.infer<typeof harnessLibrarySchema>;
