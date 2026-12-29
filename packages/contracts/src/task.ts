import { z } from "zod";
import { messageAuthorSchema, messageBodyMaxLength } from "./message.ts";

const text = (max: number) => z.string().trim().min(1).max(max);
export const taskTitleMaxLength = 200;
export const taskDescriptionMaxLength = 20_000;
export const taskReportMaxLength = 4_000;
export const artifactTitleMaxLength = 200;
export const artifactContentMaxLength = 100_000;

export const taskStatuses = ["open", "in_progress", "completed"] as const;
export const taskStatusSchema = z.enum(taskStatuses);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

export const createTaskInputSchema = z.strictObject({
  title: text(taskTitleMaxLength),
  description: z.string().trim().max(taskDescriptionMaxLength).default(""),
  assigneeAgentId: z.uuid(),
  parentTaskId: z.uuid().optional(),
  researchNodeId: z.uuid().optional(),
});
export type CreateTaskInput = z.input<typeof createTaskInputSchema>;

export const startTaskInputSchema = z.strictObject({});

export const completeTaskInputSchema = z.strictObject({
  summary: text(taskReportMaxLength),
});
export type CompleteTaskInput = z.infer<typeof completeTaskInputSchema>;

export const addTaskCommentInputSchema = z.strictObject({
  body: text(messageBodyMaxLength),
});
export type AddTaskCommentInput = z.infer<typeof addTaskCommentInputSchema>;

export const artifactFormats = ["markdown", "text", "binary"] as const;
export const artifactFormatSchema = z.enum(artifactFormats);
export type ArtifactFormat = z.infer<typeof artifactFormatSchema>;

// 도구 정의의 pattern으로 그대로 나가므로 같은 뜻의 `\0` 표기를 쓰지 않는다: 일부 모델 서비스가 그 표기를 담은 요청 전체를 거부했다.
const nulFreePattern = String.raw`^[^\x00]*$`;

/** 산출물의 내용이 오는 곳: 조직 폴더의 파일이나 글. 둘을 섞었거나 어느 쪽도 다 적지 않았으면 `null`이다. */
export function artifactOrigin(input: {
  path?: string;
  format?: ArtifactFormat;
  content?: string;
}):
  | { from: "file"; path: string }
  | { from: "text"; format: ArtifactFormat; content: string }
  | null {
  const { path, format, content } = input;
  if (path !== undefined)
    return format === undefined && content === undefined
      ? { from: "file", path }
      : null;
  return format !== undefined && content !== undefined
    ? { from: "text", format, content }
    : null;
}

export const recordArtifactInputSchema = z
  .strictObject({
    taskId: z.uuid(),
    title: text(artifactTitleMaxLength),
    format: z.enum(["markdown", "text"]).optional(),
    content: z.string().min(1).max(artifactContentMaxLength).optional(),
    path: z
      .string()
      .min(1)
      .max(4096)
      .superRefine((path, context) => {
        if (path.includes("\0"))
          context.addIssue({
            code: "invalid_format",
            format: "regex",
            pattern: `/${nulFreePattern}/`,
            input: path,
          });
      })
      .meta({ pattern: nulFreePattern })
      .optional(),
  })
  .refine(
    (input) => artifactOrigin(input) !== null,
    "Provide either path or format and content"
  );
export const artifactFileMaxBytes = 10 * 1024 * 1024;
/** 에이전트가 경로를 스스로 고칠 수 있게 이유마다 따로 둔다. */
export const artifactFileRefusals = [
  "file_not_found",
  "path_outside_folder",
  "link_loop",
  "not_regular_file",
  "file_too_large",
  "hard_link_refused",
  "file_changed",
  "file_unreadable",
] as const;
export type ArtifactFileRefusal = (typeof artifactFileRefusals)[number];
export const artifactFileSchema = z.object({
  name: z.string(),
  path: z.string(),
  mediaType: z.string(),
  size: z.number().int().nonnegative(),
});
export type ArtifactFile = z.infer<typeof artifactFileSchema>;
/** `bytes`는 base64다. */
export const artifactSnapshotSchema = z.object({
  format: artifactFormatSchema,
  content: z.string(),
  file: artifactFileSchema,
  bytes: z.string(),
});
export type ArtifactSnapshot = z.infer<typeof artifactSnapshotSchema>;
/** 파일 경로 산출물의 읽기 결과. 거부도 고정할 수 있는 결과다. */
export const artifactFileReadSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), snapshot: artifactSnapshotSchema }),
  z.object({ ok: z.literal(false), refusal: z.enum(artifactFileRefusals) }),
]);
export type ArtifactFileRead = z.infer<typeof artifactFileReadSchema>;
export type RecordArtifactInput = z.infer<typeof recordArtifactInputSchema>;

export const sendAgentToAgentMessageInputSchema = z.strictObject({
  recipientAgentId: z.uuid(),
  body: text(messageBodyMaxLength),
});
export type SendAgentToAgentMessageInput = z.infer<
  typeof sendAgentToAgentMessageInputSchema
>;

const time = z.iso.datetime({ offset: true });

export const taskReportSchema = z.object({
  summary: z.string(),
  agentId: z.uuid(),
  runId: z.uuid(),
  completedAt: time,
});
export type TaskReport = z.infer<typeof taskReportSchema>;

export const taskSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  title: z.string(),
  description: z.string(),
  status: taskStatusSchema,
  assigneeAgentId: z.uuid(),
  parentTaskId: z.uuid().nullable(),
  researchNodeId: z.uuid().nullable(),
  createdByAgentId: z.uuid(),
  createdByRunId: z.uuid(),
  startedAt: time.nullable(),
  report: taskReportSchema.nullable(),
  createdAt: time,
});
export type Task = z.infer<typeof taskSchema>;
export const taskListSchema = z.array(taskSchema);

export const taskCommentSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  taskId: z.uuid(),
  author: messageAuthorSchema,
  agentId: z.uuid().nullable(),
  runId: z.uuid().nullable(),
  body: z.string(),
  deliveredToRunId: z.uuid().nullable(),
  createdAt: time,
});
export type TaskComment = z.infer<typeof taskCommentSchema>;
/** 에이전트가 도구로 남긴 댓글. */
export const agentTaskCommentSchema = taskCommentSchema.extend({
  author: z.literal("agent"),
});
export type AgentTaskComment = z.infer<typeof agentTaskCommentSchema>;

export const artifactSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  taskId: z.uuid(),
  title: z.string(),
  format: artifactFormatSchema,
  content: z.string(),
  file: artifactFileSchema.nullable().optional(),
  createdByAgentId: z.uuid(),
  createdByRunId: z.uuid(),
  createdAt: time,
});
export type Artifact = z.infer<typeof artifactSchema>;
export const artifactSummarySchema = artifactSchema.omit({ content: true });
export type ArtifactSummary = z.infer<typeof artifactSummarySchema>;

export const taskDetailSchema = taskSchema.extend({
  comments: z.array(taskCommentSchema),
  artifacts: z.array(artifactSummarySchema),
});
export type TaskDetail = z.infer<typeof taskDetailSchema>;

export const agentToAgentMessageSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  senderAgentId: z.uuid(),
  senderRunId: z.uuid(),
  recipientAgentId: z.uuid(),
  body: z.string(),
  createdAt: time,
});
export type AgentToAgentMessage = z.infer<typeof agentToAgentMessageSchema>;
