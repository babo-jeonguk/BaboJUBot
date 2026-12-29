import { randomUUID } from "node:crypto";
import {
  approvalSchema,
  approvalSummaryListSchema,
  conversationMessageListSchema,
  conversationMessageSchema,
  conversationPageSchema,
  eventListSchema,
  organizationDetailSchema,
  resultSubmissionSchema,
  resultSubmissionSummaryListSchema,
  taskDetailSchema,
  taskListSchema,
  type OrgToolInput,
  type OrgToolName,
  type RunRequest,
  type RuntimeAdapter,
} from "@babojubot/contracts";
import {
  TestEvidenceFailure,
  answered,
  only,
  present,
} from "@babojubot/contracts/testing";
import { planOrganizationCreation } from "@babojubot/core";
import {
  createScriptedRuntime,
  defaultScriptSelector,
  leadReplyScript,
  type CallStep,
  type FakeProviderSettings,
  type Script,
  type ScriptSelector,
  type ScriptState,
  type ToolCallRecord,
} from "@babojubot/runtime";
import { expect } from "vitest";
import { z } from "zod";
import type { TestServerClient } from "./support.ts";

/** `chatMessages`가 차례로 기다리는 서버 작업 수: 메시지 쪽 조회와 대기 메시지 조회. */
export const chatMessagesSteps = 2;
/**
 * 처음 연 대화 화면이 보는 메시지: 대화에 놓인 메시지의 가장 최근 쪽(받은 순서) 뒤에 줄 세운 메시지 전부.
 * `conversationId`를 비우면 기본 대화다.
 */
export async function chatMessages(
  server: TestServerClient,
  orgId: string,
  conversationId?: string
) {
  const base = conversationId
    ? `/api/organizations/${orgId}/conversations/${conversationId}`
    : `/api/organizations/${orgId}`;
  const page = answered(
    await server.request("GET", `${base}/messages`),
    200,
    conversationPageSchema
  );
  const queued = answered(
    await server.request("GET", `${base}/queued-messages`),
    200,
    conversationMessageListSchema
  );
  return [...page.messages, ...queued];
}

const onlyCreationWake = (request: RunRequest) =>
  request.wakeReasons.every((r) => r.kind === "organization_created");

/**
 * 조직 생성 깨우기만 받은 실행 시도는 맥락만 읽고 끝내고, 나머지 실행 시도는 `inner`에 넘기는 프로바이더.
 * 생성으로 깨어난 Lead의 초기 연구 승인 요청 없이 그 뒤의 흐름만 보는 검사가 쓴다.
 */
export function quietCreation(
  inner: RuntimeAdapter = createScriptedRuntime()
): RuntimeAdapter {
  // 실행 시도마다 바뀌지 않는 단계로 새 스크립트를 만들어 넘긴다(제품은 바꿀 수 있는 스크립트를 받는다).
  const quiet = createScriptedRuntime({
    select: () => ({ steps: [...idleSteps] }),
  });
  return {
    ...inner,
    execute: (request, control) =>
      (onlyCreationWake(request) ? quiet : inner).execute(request, control),
  };
}

/**
 * 에이전트마다 쌓아 둔 시나리오(함수면 받은 요청으로 정한다)를 차례로 쓰고, 없으면 가짜 프로바이더의 기본 시나리오를 쓴다.
 * 조직 생성 깨우기만 받은 실행 시도는 쌓은 것 대신 `created`(기본은 초기 연구 승인 요청)를 쓰고 `of`에서 빠진다.
 * 그래서 조직을 만든 응답보다 그 실행 시도가 먼저 시작해도 쌓은 순서가 어긋나지 않는다.
 */
export function scriptedAgents({
  created = (request) => defaultScriptSelector(request),
}: { created?: Script | ScriptSelector } = {}) {
  const runs: { request: RunRequest; state: ScriptState }[] = [];
  const queued = new Map<string, (Script | ScriptSelector)[]>();
  const select: ScriptSelector = (request) => {
    const next = onlyCreationWake(request)
      ? created
      : queued.get(request.identity.agentId)?.shift();
    const script =
      (typeof next === "function" ? next(request) : next) ??
      defaultScriptSelector(request);
    return {
      ...script,
      summary: (state) => {
        runs.push({ request, state });
        return script.summary?.(state) ?? "끝";
      },
    };
  };
  const runtime = createScriptedRuntime({ select });
  const of = (agentId: string) =>
    runs.filter(
      (r) =>
        r.request.identity.agentId === agentId && !onlyCreationWake(r.request)
    );
  return {
    runtime,
    /** 같은 시나리오 묶음을 쓰되 가짜 프로바이더 설정을 바꾼 adapter. 연결마다 설정이 다른 검사가 쓴다. */
    runtimeWith: (settings: FakeProviderSettings) =>
      createScriptedRuntime({ select, settings }),
    queue(agentId: string, ...scripts: (Script | ScriptSelector)[]) {
      queued.set(agentId, [...(queued.get(agentId) ?? []), ...scripts]);
    },
    of,
    /** 그 에이전트가 가장 나중에 끝낸 실행 시도(`of` 가운데). */
    latest: (agentId: string) =>
      present(of(agentId).at(-1), "a finished run of the agent"),
    createdOf: (agentId: string) =>
      runs.filter(
        (r) =>
          r.request.identity.agentId === agentId && onlyCreationWake(r.request)
      ),
  };
}

/** 에이전트마다 마지막 실행 시도의 신원과 토큰을 붙잡는 프로바이더. 붙잡은 토큰으로 시험이 직접 도구를 부른다. */
export function capturingTokens(inner: RuntimeAdapter) {
  const runs = new Map<string, { runId: string; token: string }>();
  const runtime: RuntimeAdapter = {
    ...inner,
    execute(request, control) {
      runs.set(request.identity.agentId, {
        runId: request.identity.runId,
        token: request.access.token,
      });
      return inner.execute(request, control);
    },
  };
  const runOf = (agentId: string) =>
    present(runs.get(agentId), "the run of the agent");
  return {
    runtime,
    runOf,
    tokenOf: (agentId: string) => runOf(agentId).token,
  };
}

/** 대본 실행의 도구 호출 하나를 결과로 줄인다: 성공은 도구 이름만, 실패는 그 상태와 오류 code까지. */
export const toolCallOutcome = (call: ScriptState["calls"][number]) =>
  call.ok
    ? { tool: call.tool, ok: true as const }
    : {
        tool: call.tool,
        ok: false as const,
        status: call.status,
        code: call.code,
      };

/** 조직의 하나뿐인 Lead. */
export const leadOf = <A extends { role: string }>({
  agents,
}: {
  agents: readonly A[];
}) =>
  only(
    agents.filter((agent) => agent.role === "lead"),
    "the Lead of the organization"
  );

export const goal = {
  goal: "음성 인식 오류율을 절반으로 줄인다",
  completionCriteria: "공개 평가셋 WER 10% 이하",
} as const;
/** 연구원 두 명과 기본 연구 흐름 템플릿의 초기 연구 승인 요청. 조직에 완료 기준이 있을 때의 요청이다. */
export const initialRequest = {
  plan: "# 계획",
  environment: "# 연구 환경",
  team: [{ role: "researcher", count: 2 }],
  template: "basic-research",
};
export const proposeScript: Script = {
  steps: [
    {
      do: "call",
      tool: "request_initial_approval",
      input: () => initialRequest,
    },
  ],
};
type ToolInput<T extends OrgToolName = OrgToolName> = {
  [N in T]: { tool: N; input?: OrgToolInput<N> };
}[T];
const callStep = <T extends OrgToolName>({
  tool,
  input,
}: ToolInput<T>): CallStep<T> => ({
  do: "call",
  tool,
  input: input && (() => input),
  allowRefusal: true,
});
export const calls = (...steps: ToolInput[]): Script => ({
  steps: steps.map((step) => callStep(step)),
});
/** 맥락만 읽고 끝나는 단계. 바뀌지 않는 값이라 스크립트를 만들 때마다 새 목록으로 담는다. */
const idleSteps = [{ do: "read_context" }] as const;
export const idle: Script = { steps: [...idleSteps] };

export const reasons = (runs: { request: Pick<RunRequest, "wakeReasons"> }[]) =>
  runs.flatMap((r) => r.request.wakeReasons);
/** 성공해야 하는 도구 호출의 답. */
export const ok = (record: ToolCallRecord | undefined): unknown => {
  const call = present(record, "the tool call");
  if (!call.ok)
    throw new TestEvidenceFailure({
      code: "UNEXPECTED_KIND",
      what: `the call of ${call.tool}`,
      expected: "ok",
      actual: `${call.status} ${call.code}`,
    });
  return call.output;
};
/** 이 실행 시도가 할당받은 작업의 ID. `title`을 주면 그 제목의 작업이다. */
export const assignedTaskId = ({ request }: ScriptState, title?: string) =>
  present(
    request.wakeReasons
      .flatMap((r) => (r.kind === "task_assigned" ? [r] : []))
      .find((r) => title === undefined || r.title === title),
    "the task the run was assigned"
  ).taskId;
/** 기록 하나를 담은 답에서 그 기록의 ID. */
export const recordId = (answer: unknown) =>
  z.object({ id: z.string() }).parse(answer).id;

/** Lead가 스스로 맡은 작업의 산출물을 근거로 결과를 제출하고, 그 작업이 깨운 실행 시도는 맥락만 읽고 끝난다. */
const submitting = (leadId: string): Script[] => [
  {
    steps: [
      {
        do: "call",
        tool: "create_task",
        input: () => ({ title: "정리", assigneeAgentId: leadId }),
      },
      {
        do: "call",
        tool: "record_artifact",
        input: (state) => ({
          taskId: recordId(ok(state.calls.at(-1))),
          title: "보고서",
          format: "text",
          content: "내용",
        }),
      },
      {
        do: "call",
        tool: "submit_result",
        input: (state) => ({
          summary: "결과",
          artifactIds: [recordId(ok(state.calls.at(-1)))],
        }),
      },
    ],
  },
  { steps: [...idleSteps] },
];

/**
 * `serverHelpers`의 `create`가 차례로 기다리는 서버 작업 수: 조직 만들기 요청과 생성 깨우기의 `drain`. 나머지 helper(`get`·`say`·
 * `tasksOf`·`taskDetail`·`eventsOf`)는 요청 하나라 1로 센다.
 */
export const createSteps = 2;
/** `serverHelpers`의 `researching`이 차례로 기다리는 서버 작업 수: `create`, 승인 목록 조회, 승인 결정 요청, `drain`, 조직 조회. */
export const researchingSteps = createSteps + 4;

export function serverHelpers(t: () => TestServerClient) {
  const get = async <S extends z.ZodType>(path: string, schema: S) =>
    answered(await t().request("GET", path), 200, schema);
  /**
   * 사용자가 목표·완료 기준을 적어 만든 조직. 완료 기준을 `null`로 주면 비워 둔다.
   * 생성으로 깨어난 Lead의 실행 시도가 끝날 때까지 기다리므로, 이어지는 깨우기는 그 다음 실행 시도가 받는다.
   */
  const create = async (
    name: string,
    {
      completionCriteria = goal.completionCriteria,
    }: { completionCriteria?: string | null } = {}
  ) => {
    const created = answered(
      await t().request("POST", "/api/organizations", {
        name,
        goal: goal.goal,
        ...(completionCriteria === null ? {} : { completionCriteria }),
      }),
      201,
      organizationDetailSchema
    );
    await t().drain();
    return created;
  };
  const say = async (orgId: string, body: string) =>
    answered(
      await t().request("POST", `/api/organizations/${orgId}/messages`, {
        body,
      }),
      201,
      conversationMessageSchema
    );
  const tasksOf = (orgId: string) =>
    get(`/api/organizations/${orgId}/tasks`, taskListSchema);
  /** 작업이 하나뿐인 조직의 그 작업. */
  const onlyTask = async (orgId: string) =>
    only(await tasksOf(orgId), "the organization's only task");
  const taskDetail = (orgId: string, taskId: string) =>
    get(`/api/organizations/${orgId}/tasks/${taskId}`, taskDetailSchema);
  const eventsOf = (orgId: string) =>
    get(`/api/organizations/${orgId}/events`, eventListSchema);
  /**
   * 초기 연구 승인을 받아 `연구 진행`에 들어선 조직. 생성으로 깨어난 Lead가 초기 연구 승인을 요청하고,
   * 승인 결정에는 Lead가 답장만 하며 작업은 아직 없다.
   */
  async function researching(
    agents: ReturnType<typeof scriptedAgents>,
    name: string
  ) {
    const created = await create(name);
    const lead = leadOf(created);
    agents.queue(lead.id, leadReplyScript);
    const approval = only(
      await get(
        `/api/organizations/${created.id}/approvals`,
        approvalSummaryListSchema
      ),
      "the initial approval"
    );
    answered(
      await t().request(
        "POST",
        `/api/organizations/${created.id}/approvals/${approval.id}/decision`,
        { decision: "approve" }
      ),
      200,
      approvalSchema
    );
    await t().drain();
    const org = await get(
      `/api/organizations/${created.id}`,
      organizationDetailSchema
    );
    expect(org.stage).toBe("researching");
    const found = org.agents.filter((a) => a.role === "worker");
    const [first, second] = found;
    if (first === undefined || second === undefined || found.length !== 2)
      throw new TestEvidenceFailure({
        code: "WRONG_COUNT",
        what: "the Workers of the approved team",
        expected: 2,
        actual: found.length,
      });
    const workers: readonly [typeof first, typeof second] = [first, second];
    return { id: org.id, lead, workers };
  }

  /** `researching`이 만든 조직의 Lead가 근거를 붙인 결과를 제출하고, 사용자가 최종 완료를 정한다. */
  async function complete(
    agents: ReturnType<typeof scriptedAgents>,
    { id, lead }: { id: string; lead: { id: string } }
  ) {
    agents.queue(lead.id, ...submitting(lead.id));
    await say(id, "결과를 정리해 주세요");
    await t().drain();
    const [submission] = await get(
      `/api/organizations/${id}/results`,
      resultSubmissionSummaryListSchema
    );
    answered(
      await t().request(
        "POST",
        `/api/organizations/${id}/results/${present(submission, "the submitted result").id}/decision`,
        { decision: "complete" }
      ),
      200,
      resultSubmissionSchema
    );
  }

  return {
    get,
    create,
    say,
    tasksOf,
    onlyTask,
    taskDetail,
    eventsOf,
    researching,
    complete,
  };
}

/** DB에 바로 넣을 조직 만들기. 제품의 길을 거치지 않으므로 그 Lead의 생성 깨우기는 아무도 촉진하지 않는다. */
export const unkickedCreation = (index: number, provider = "fake") =>
  planOrganizationCreation(
    {
      name: `촉진하지 않은 조직 ${index}`,
      goal: "목표",
      lead: { provider, model: null },
    },
    { files: [] },
    { newId: randomUUID, now: () => new Date() }
  );
