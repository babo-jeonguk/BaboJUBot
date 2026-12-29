import { z } from "zod";
import { agentAppearanceSchema } from "./agent-profile.ts";
import { approvalKinds } from "./approval.ts";
import { eventSchema } from "./event.ts";
import { agentRoleSchema, lifecycleStageSchema } from "./organization.ts";
import {
  agentStatusSchema,
  runEndReasonSchema,
  runStatusSchema,
  runSummarySchema,
  type RunEndReason,
  type WakeKind,
} from "./run.ts";
import { taskStatusSchema } from "./task.ts";

export const dashboardDays = 14;
export const dashboardRecentEventLimit = 10;

/** 모양만 본다. 부호가 뒤집히는 POSIX 표기(`UTC+9`)는 받지 않고, 서버가 아는 이름인지는 DB가 본다. */
export const timeZoneSchema = z
  .string()
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/);

const count = z.number().int().nonnegative();

export const dashboardDaySchema = z.object({
  date: z.iso.date(),
  runsStarted: z.record(runStatusSchema, count),
  runsFinished: z.record(runEndReasonSchema, count),
  tasksCreated: z.record(taskStatusSchema, count),
  artifactsRecorded: count,
});
export type DashboardDay = z.infer<typeof dashboardDaySchema>;

export const organizationDashboardSchema = z.object({
  organizationId: z.uuid(),
  asOf: z.iso.datetime({ offset: true }),
  timeZone: z.string(),
  /** 화면은 브라우저 시계가 아니라 `asOf`부터 이 시각까지 기다렸다 다시 불러온다. */
  nextDayAt: z.iso.datetime({ offset: true }),
  tasks: z.record(taskStatusSchema, count),
  runs: z.record(runStatusSchema, count),
  cancelling: count,
  artifacts: count,
  days: z
    .tuple([dashboardDaySchema], dashboardDaySchema)
    .refine((days) => days.length === dashboardDays, {
      message: `the dashboard shows ${dashboardDays} days`,
    }),
  /** 에이전트당 하나라 자르지 않는다. 최근 시작한 것이 먼저다. */
  runningRuns: z.array(runSummarySchema),
  /** 최근 것이 먼저다. */
  recentEvents: z.array(eventSchema),
});
export type OrganizationDashboard = z.infer<typeof organizationDashboardSchema>;

export const runningCountSchema = z.object({
  running: count,
  cancelling: count,
});
export type RunningCount = z.infer<typeof runningCountSchema>;

export const wakeKinds = [
  "owner_message",
  "approval_decision",
  "task_assigned",
  "task_completed",
  "task_comment",
  "agent_to_agent_message",
  "research_map_edit",
  "instruction_edit",
  "result_changes_requested",
  "intent_recovery",
  "organization_created",
  "heartbeat",
] as const satisfies readonly WakeKind[];
// 깨우기 사유가 늘면 여기서 타입 오류가 나서 목록을 함께 고친다.
const allWakeKinds: Exclude<WakeKind, (typeof wakeKinds)[number]> extends never
  ? true
  : never = true;
void allWakeKinds;
export const wakeKindSchema = z.enum(wakeKinds);

export const pendingDecisionKinds = [
  ...approvalKinds,
  "result_submission",
] as const;
export const pendingDecisionKindSchema = z.enum(pendingDecisionKinds);
export type PendingDecisionKind = z.infer<typeof pendingDecisionKindSchema>;

export const overviewAgentSchema = z.object({
  id: z.uuid(),
  role: agentRoleSchema,
  name: z.string(),
  appearance: agentAppearanceSchema,
  status: agentStatusSchema,
  paused: z.boolean(),
  /** 실행 중이면 거짓이다. */
  lastRunFailed: z.boolean(),
  /** 진행 중인 작업, 없으면 실행 시도가 받은 깨우기의 작업이다. 실행 중이 아니거나 작업과 상관없는 일이면 없다. */
  currentTask: z.string().nullable(),
  /** 실행 시도가 받은 가장 최근 깨우기다. 실행 중이 아니면 없다. */
  wakeKind: wakeKindSchema.nullable(),
});
export type OverviewAgent = z.infer<typeof overviewAgentSchema>;

export const overviewSchema = z.object({
  asOf: z.iso.datetime({ offset: true }),
  runs: runningCountSchema,
  organizations: z.array(
    runningCountSchema.extend({
      organizationId: z.uuid(),
      lastActivityAt: z.iso.datetime({ offset: true }).nullable(),
      name: z.string(),
      goal: z.string().nullable(),
      stage: lifecycleStageSchema,
      createdAt: z.iso.datetime({ offset: true }),
      agents: z.array(overviewAgentSchema),
      /** 오래된 것이 먼저다. */
      pendingDecisions: z.array(
        z.object({
          kind: pendingDecisionKindSchema,
          createdAt: z.iso.datetime({ offset: true }),
        })
      ),
    })
  ),
});
export type OverviewOrganization = Overview["organizations"][number];
export type Overview = z.infer<typeof overviewSchema>;

export const activeRunCount = ({ running, cancelling }: RunningCount) =>
  running - cancelling;

export function runSuccessRate(finished: Record<RunEndReason, number>[]) {
  const completed = finished.reduce((n, f) => n + f.completed, 0);
  const failed = finished.reduce((n, f) => n + f.failed, 0);
  const total = completed + failed;
  return { completed, failed, rate: total ? completed / total : null };
}
