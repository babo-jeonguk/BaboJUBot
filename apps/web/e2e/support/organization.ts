import {
  expect,
  type APIRequestContext,
  type APIResponse,
  type Locator,
  type Page,
} from "@playwright/test";
import {
  approvalSchema,
  approvalSummaryListSchema,
  conversationMessageSchema,
  conversationPageSchema,
  healthSchema,
  organizationDetailSchema,
  organizationSchema,
  runDetailSchema,
  runEnded,
  runSummaryListSchema,
  startConversationResultSchema,
  taskCommentSchema,
  taskListSchema,
  type ConversationMessage,
  type CreateOrganizationInput,
} from "@babojubot/contracts";
import { realClock } from "@babojubot/process";
import {
  awaitedLater,
  boundedBy,
  readOnEvent,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import { z } from "zod";
import { answered, type ReplyResponse } from "./replies.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 조직을 만들 때 시작한 첫 실행이 완료되기까지. */
    WEB_FIRST_RUN_COMPLETED: Record<string, never>;
    /** 조직을 멈춘 뒤 붙잡은 실행이 모두 끝나기까지. */
    WEB_HELD_RUNS_ENDED: Record<string, never>;
    /** 실행 하나나 실행 중인 수가 정한 상태가 되기까지. */
    WEB_RUN_STATE: Record<string, never>;
    /** 승인 요청이 정한 수나 상태가 되기까지. */
    WEB_APPROVAL_STATE: Record<string, never>;
    /** 작업이 정한 수나 상태가 되기까지. */
    WEB_TASK_STATE: Record<string, never>;
    /** 작업자·agent가 정한 수나 상태가 되기까지. */
    WEB_WORKER_STATE: Record<string, never>;
    /** 결과 제출이 정한 수나 상태가 되기까지. */
    WEB_RESULT_STATE: Record<string, never>;
    /** 조직이 정한 단계가 되기까지. */
    WEB_ORGANIZATION_STATE: Record<string, never>;
    /** 메시지가 전달되고 답을 받기까지. */
    WEB_MESSAGE_STATE: Record<string, never>;
    /** 연구 지도의 노드·링크가 정한 상태가 되기까지. */
    WEB_MAP_STATE: Record<string, never>;
    /** 대화 목록이 정한 상태가 되기까지. */
    WEB_CONVERSATION_STATE: Record<string, never>;
  }
}

/** 조직을 만들면 가짜 Lead가 이 목표로 곧바로 초기 연구 승인을 요청한다. */
export const goalInput = {
  goal: "오류 유형을 정리한다",
  completionCriteria: "유형 목록",
} as const;

// E2E 서버와 DB는 여러 spec과 반복 실행이 같이 쓰므로 같은 표시 이름의 조직이 여럿 있을 수 있다(제품도 이름 중복을 막지 않는다).
// 아래 locator는 어느 조직인지를 링크가 가리키는 조직 ID로 가리고, 표시 이름은 화면이 보이는 내용으로만 확인한다.

export function railOrganizationLink(
  rail: Locator,
  organizationId: string,
  name: string | RegExp
) {
  return rail
    .getByRole("link", { name })
    .and(rail.locator(`a[href="/orgs/${organizationId}"]`));
}

export function inboxOrganizationLinks(
  list: Locator,
  organizationId: string,
  name?: string | RegExp
) {
  const links = list.locator(`a[href^="/inbox/${organizationId}/"]`);
  return name === undefined
    ? links
    : links.and(list.getByRole("link", { name }));
}

/**
 * 탐색 띠의 버튼으로 닫힌 Inbox 패널을 연다. 폭 1280px부터는 항목을 골라도 화면을 새로 열 때까지 패널이 열려 있으므로, 그동안은 다시 부르지
 * 않는다.
 */
export async function openInbox(page: Page) {
  const button = page
    .getByRole("navigation", { name: "연구 조직" })
    .getByRole("button", { name: /^Inbox/ });
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await button.click();
  await expect(button).toHaveAttribute("aria-expanded", "true");
}

export function inboxOrganizationItems(list: Locator, organizationId: string) {
  // `has`는 항목 안에서 찾으므로 목록에서 이어 만든 locator가 아니라 page 기준 locator를 넘긴다.
  return list.getByRole("listitem").filter({
    has: list.page().locator(`a[href^="/inbox/${organizationId}/"]`),
  });
}

/** 같은 안내 문구가 승인·결과 화면과 대화 목록 미리보기에도 있으므로 입력창 아래 안내(전송·일시정지·가득 참)는 이 안에서 찾는다. */
export function leadComposer(page: Page) {
  return page
    .locator("form")
    .filter({ has: page.getByLabel("Lead에게 보낼 메시지") });
}

/** 조직을 만든다. 목표를 주지 않으면 공용 목표를 쓴다. */
export const createdOrganization = (
  request: Pick<OrganizationRequest, "post">,
  input: Pick<CreateOrganizationInput, "name"> &
    Partial<CreateOrganizationInput>
) =>
  answered(
    request.post("/api/organizations", {
      data: { ...goalInput, ...input },
      timeout: stageTierMs.step,
    }),
    201,
    organizationDetailSchema
  );

/** 승인 요청을 승인한다. */
export const approved = (
  request: Pick<OrganizationRequest, "post">,
  organizationId: string,
  approvalId: string
) =>
  answered(
    request.post(
      `/api/organizations/${organizationId}/approvals/${approvalId}/decision`,
      { data: { decision: "approve" }, timeout: stageTierMs.step }
    ),
    200,
    approvalSchema
  );

/** 조직을 멈추거나 다시 움직인다. */
export const commanded = (
  request: Pick<OrganizationRequest, "post">,
  organizationId: string,
  command: "pause" | "resume" | "stop"
) =>
  answered(
    request.post(`/api/organizations/${organizationId}/${command}`, {
      data: {},
      timeout: stageTierMs.step,
    }),
    200,
    organizationSchema
  );

/** 소유자가 Lead 대화에 메시지를 보낸다. */
export const toldLead = (
  request: Pick<OrganizationRequest, "post">,
  organizationId: string,
  body: string
) =>
  answered(
    request.post(`/api/organizations/${organizationId}/messages`, {
      data: { body },
      timeout: stageTierMs.step,
    }),
    201,
    conversationMessageSchema
  );

/**
 * 실행 시도는 그때까지 쌓인 깨움을 모두 한꺼번에 받으므로, 바로 이어 보낸 메시지(`실패 연습` 등)가 생성의 깨움과 한 실행 시도로 묶이면
 * 초기 연구 승인 요청이 생기지 않는다. 이어서 메시지를 보낼 spec은 이 함수로 만들어 첫 실행 시도가 끝나기를 기다린다.
 */
export async function createSettledOrganization(
  owner: Pick<TieredOwner, "step">,
  page: Page,
  name: string,
  input: { goal: string; completionCriteria: string } = goalInput
) {
  const org = await createdOrganization(page.request, { name, ...input });
  await firstRunCompleted(owner, page.request, org.id);
  return org;
}

type StateResponse = Pick<APIResponse, "status" | "text" | "url">;
type RequestTimeout = Pick<
  NonNullable<Parameters<APIRequestContext["get"]>[1]>,
  "timeout"
>;
/** 상태를 읽는 요청. Playwright의 요청 문맥이 이 모양이다. */
export type StateReader = {
  get(path: string, options: RequestTimeout): Promise<StateResponse>;
};
/** 상태를 읽고 조직에 부탁하는 요청. */
export type OrganizationRequest = StateReader & {
  post(
    path: string,
    options: RequestTimeout & { data: unknown }
  ): Promise<StateResponse>;
};

const asked = (request: StateReader) => (path: string) =>
  request.get(path, { timeout: stageTierMs.step });

/** 서버의 현재 상태를 한 번 읽는다. 200이 아닌 답은 아직 아닌 상태가 아니라 읽기의 실패다. */
export const readState = <S extends z.ZodType>(
  request: StateReader,
  path: string,
  schema: S
): Promise<z.output<S>> => answered(asked(request)(path), 200, schema);

type OrganizationAt = { request: StateReader; organizationId: string };
/** 조직 아래의 주소(`/runs` 등)를 그 조직의 서버에서 한 번 읽는다. */
type OrganizationGet = <S extends z.ZodType>(
  path: string,
  schema: S
) => Promise<z.output<S>>;

/**
 * 읽기에 답한 서버를 구독한다: 읽기와 구독이 서로 다른 서버를 볼 수 없다. 멈춘 뒤에는 새 요청을 시작하지 않으므로, `read`가 차례로 여러
 * 번 읽어도 멈춘 뒤에 남는 것은 돌던 요청 하나뿐이다.
 */
async function stateOnEvent<T>(
  ask: (path: string) => Promise<StateResponse>,
  organizationId: string,
  read: (get: OrganizationGet) => Promise<T>,
  settled: (value: T) => boolean,
  signal: AbortSignal
): Promise<T> {
  const health = "/api/health";
  const response = await ask(health);
  await answered(response, 200, healthSchema);
  return readOnEvent(
    { server: response.url(), organizationId },
    (stopped) =>
      read(async (path, schema) => {
        stopped.throwIfAborted();
        return answered(
          ask(`/api/organizations/${organizationId}${path}`),
          200,
          schema
        );
      }),
    settled,
    signal
  );
}

/** 조직의 상태가 `settled`가 되기를 단계 하나로 기다려 그 값을 돌려준다. 처음 한 번, 그 뒤로는 조직의 Event마다 읽는다. */
export function organizationState<T, U extends T>(
  owner: Pick<TieredOwner, "step">,
  stage: Parameters<TieredOwner["step"]>[0],
  at: OrganizationAt,
  read: (get: OrganizationGet) => Promise<T>,
  settled: (value: T) => value is U
): Promise<U>;
export function organizationState<T>(
  owner: Pick<TieredOwner, "step">,
  stage: Parameters<TieredOwner["step"]>[0],
  at: OrganizationAt,
  read: (get: OrganizationGet) => Promise<T>,
  settled: (value: T) => boolean
): Promise<T>;
export function organizationState<T>(
  owner: Pick<TieredOwner, "step">,
  stage: Parameters<TieredOwner["step"]>[0],
  { request, organizationId }: OrganizationAt,
  read: (get: OrganizationGet) => Promise<T>,
  settled: (value: T) => boolean
): Promise<T> {
  return owner.step(
    stage,
    (signal) =>
      stateOnEvent(asked(request), organizationId, read, settled, signal),
    { cancel: { endMs: stageTierMs.step } }
  );
}

/** 조직에 첫 실행 말고 다른 실행이 있어, 첫 실행의 끝이 부른 쪽이 필요로 하는 상태가 아니다. */
export class FirstRunFailure extends Error {
  override readonly name = "FirstRunFailure";
  readonly code = "NOT_THE_ONLY_RUN";
  readonly detail: { organizationId: string; runIds: string[] };
  constructor(detail: FirstRunFailure["detail"]) {
    super(
      `조직 ${detail.organizationId}에 실행이 여럿이다(${detail.runIds.join(", ")})`
    );
    this.detail = detail;
  }
}

/**
 * 조직을 만든 직후 그때 시작한 실행이 완료되기를 기다린다. 다른 일을 시킨 뒤에는 쓰지 않는다: 실행이 모두 완료된 때는 다음 실행이
 * 시작하기 전의 틈에도 있으므로, 그때는 그 일을 받은 실행의 끝을 ID로 기다린다.
 */
export async function firstRunCompleted(
  owner: Pick<TieredOwner, "step">,
  request: StateReader,
  organizationId: string
) {
  await organizationState(
    owner,
    "WEB_FIRST_RUN_COMPLETED",
    { request, organizationId },
    async (get) => {
      const runs = await get("/runs", runSummaryListSchema);
      if (runs.length > 1)
        throw new FirstRunFailure({
          organizationId,
          runIds: runs.map((run) => run.id),
        });
      return runs[0]?.status;
    },
    (status) => status === "completed"
  );
}

/** ID로 정한 실행이 완료되기를 기다린다. */
export async function runCompleted(
  owner: Pick<TieredOwner, "step">,
  request: StateReader,
  organizationId: string,
  runId: string
) {
  await organizationState(
    owner,
    "WEB_RUN_STATE",
    { request, organizationId },
    (get) => get(`/runs/${runId}`, runDetailSchema),
    ({ status }) => status === "completed"
  );
}

/** 초기 승인으로 생긴 작업 둘이 완료되기를 기다려 그 작업을 돌려준다. 완료를 전달받은 Lead의 실행은 그 뒤에 시작한다. */
export function initialTasksCompleted(
  owner: Pick<TieredOwner, "step">,
  request: StateReader,
  organizationId: string
) {
  return organizationState(
    owner,
    "WEB_TASK_STATE",
    { request, organizationId },
    (get) => get("/tasks", taskListSchema),
    (tasks) => tasks.filter((t) => t.status === "completed").length === 2
  );
}

type HeldRunsDetail =
  | { code: "RUNS_LEFT"; organizationId: string; runIds: string[]; ms: number }
  | { code: "RUNS_UNREAD"; organizationId: string; ms: number };

function heldRunsMessage(detail: HeldRunsDetail) {
  const within = `멈춘 뒤 ${detail.ms}ms 안에`;
  switch (detail.code) {
    case "RUNS_LEFT":
      return `조직 ${detail.organizationId}의 실행 ${detail.runIds.join(", ")}이 ${within} 끝나지 않았다`;
    case "RUNS_UNREAD":
      return `조직 ${detail.organizationId}의 실행을 ${within} 읽지 못했다`;
  }
}

/** 시험이 붙잡은 실행이 조직을 멈춘 뒤에도 정리의 몫 안에 끝나지 않았거나, 끝났는지 읽지 못했다. */
export class HeldRunsFailure extends Error {
  override readonly name = "HeldRunsFailure";
  readonly code: HeldRunsDetail["code"];
  readonly detail: HeldRunsDetail;
  constructor(detail: HeldRunsDetail) {
    super(heldRunsMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 가짜 프로바이더의 실행을 붙잡는 손잡이. 붙잡은 실행은 저절로 끝나지 않고 공용 서버의 동시 실행 칸을 쥐므로, 시험이 어디서 끝나든 조직을
 * 멈추고 실행이 끝났는지 보는 일을 붙잡기 전에 소유자에 맡긴다.
 */
export function heldRuns(
  owner: Pick<TieredOwner, "own">,
  request: OrganizationRequest,
  organizationId: string
) {
  const api = `/api/organizations/${organizationId}`;
  // 멈춤, 끝을 기다리기, 마지막으로 돌던 읽기가 한 몫씩 쓴다. 몫을 하나 더 나눠, 셋이 모두 다 써도 놓기의 시한보다 먼저 끝나고
  // 남은 실행의 ID가 드러난다.
  const share = stageTierMs.step / 4;
  owner.own(async (deadline) => {
    const stopped = await deadline.within(
      request.post(`${api}/stop`, { data: {}, timeout: share }),
      "WEB_ORGANIZATION_STATE"
    );
    await answered(stopped, 200, organizationSchema);
    let left: string[] | undefined;
    await deadline.within(
      boundedBy(
        (signal) =>
          stateOnEvent(
            (path) => request.get(path, { timeout: share }),
            organizationId,
            async (get) => {
              const runs = await get("/runs", runSummaryListSchema);
              left = runs.filter((r) => !runEnded(r.status)).map((r) => r.id);
              return left;
            },
            (runIds) => runIds.length === 0,
            signal
          ),
        {
          ms: share,
          timers: realClock,
          expired: () =>
            new HeldRunsFailure({
              organizationId,
              ms: share,
              ...(left === undefined
                ? { code: "RUNS_UNREAD" }
                : { code: "RUNS_LEFT", runIds: left }),
            }),
        }
      ),
      "WEB_HELD_RUNS_ENDED"
    );
  }, `stopping the runs held in organization ${organizationId}`);
  const hold = async (body: string) => {
    await toldLead(request, organizationId, body);
  };
  return {
    /** 취소될 때까지 끝나지 않는 Lead 실행. */
    holdLead: () => hold("실행 유지 연습"),
    /** 끼워 넣은 말을 받아 답할 때까지 끝나지 않는 Lead 실행. */
    holdLeadUntilSteered: () => hold("끼워 넣기 연습"),
    /** 취소될 때까지 끝나지 않는, 그 작업 담당자의 실행. */
    async holdTask(taskId: string) {
      await answered(
        request.post(`${api}/tasks/${taskId}/comments`, {
          data: { body: "실행 유지 연습" },
          timeout: stageTierMs.step,
        }),
        201,
        taskCommentSchema
      );
    },
  };
}

/** 승인 요청이 생길 때까지만 기다리고 그것을 낸 실행이 끝났는지는 보지 않는다. 그것까지 필요하면 `firstRunCompleted`를 함께 쓴다. */
export async function firstApprovalId(
  owner: Pick<TieredOwner, "step">,
  request: StateReader,
  organizationId: string
) {
  const first = await organizationState(
    owner,
    "WEB_APPROVAL_STATE",
    { request, organizationId },
    async (get) => (await get("/approvals", approvalSummaryListSchema))[0],
    (approval) => approval !== undefined
  );
  return first.id;
}

export type SentMessage = Pick<ConversationMessage, "id" | "conversationId">;

/** 보내기 응답(`/messages`는 메시지, 새 대화는 `{ conversation, message }`)에서 저장된 메시지를 꺼낸다. */
export async function sentMessage(
  response: ReplyResponse | Promise<ReplyResponse>
): Promise<SentMessage> {
  const body = await answered(
    response,
    201,
    z.union([startConversationResultSchema, conversationMessageSchema])
  );
  return "message" in body ? body.message : body;
}

export async function sendingMessage(
  page: Page,
  send: () => Promise<unknown>
): Promise<SentMessage> {
  const posted = awaitedLater(
    page.waitForResponse((res) => {
      const { pathname } = new URL(res.url());
      return (
        res.request().method() === "POST" &&
        /^\/api\/organizations\/[^/]+\/(messages|conversations|conversations\/[^/]+\/messages)$/.test(
          pathname
        )
      );
    })
  );
  await send();
  return sentMessage(await posted);
}

/** 메시지 ID로 그 메시지를 찾고 그 메시지가 전달된 실행 시도의 ID로 상태를 보므로, 같은 글의 앞선 메시지나 앞서 끝난 실행 시도에 속지 않는다. */
export async function messageAnswered(
  owner: Pick<TieredOwner, "step">,
  request: StateReader,
  organizationId: string,
  sent: SentMessage
) {
  await organizationState(
    owner,
    "WEB_MESSAGE_STATE",
    { request, organizationId },
    async (get) => {
      const { messages } = await get(
        `/conversations/${sent.conversationId}/messages`,
        conversationPageSchema
      );
      const runId = messages.find((m) => m.id === sent.id)?.deliveredToRunId;
      if (!runId) return "not delivered";
      return (await get(`/runs/${runId}`, runDetailSchema)).status;
    },
    (status) => status === "completed"
  );
}
