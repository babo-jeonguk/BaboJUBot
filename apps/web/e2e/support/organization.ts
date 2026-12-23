import {
  expect,
  type APIRequestContext,
  type APIResponse,
  type Locator,
  type Page,
} from "@playwright/test";
import { runEnded, type RunStatus } from "@babojubot/contracts";
import { realClock } from "@babojubot/process";
import {
  awaitedLater,
  pollFor,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { readUntil, stageTierMs } from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 조직의 실행이 모두 끝나기까지. */
    WEB_RUNS_SETTLED: Record<string, never>;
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
  const created = await page.request.post("/api/organizations", {
    data: { name, ...input },
  });
  expect(created.status()).toBe(201);
  const org = (await created.json()) as {
    id: string;
    agents: { id: string; role: string }[];
  };
  await runsSettled(owner, page.request, org.id);
  return org;
}

/**
 * 가짜 Lead 실행 시도 하나를 기다리는 상한. 깨우기 → 가짜 프로바이더 → DB → Event를 거치고, 가짜 프로바이더의 동시 실행 칸(2)을
 * 앞 spec의 조직이 쓰고 있으면 그 실행이 끝나기를 기다린다. 2 CPU에 부하를 건 기기에서 기본 5초를 넘겼다.
 * 이 대기는 실행 시도가 끝났는지만 보고, 화면 확인은 그 뒤에 기본 대기로 한다.
 */
export const leadRun = { timeout: 30_000 } as const;

type StateResponse = Pick<APIResponse, "status" | "json">;
/** 상태를 읽는 요청. Playwright의 요청 문맥이 이 모양이다. */
export type StateReader = {
  get(path: string, options: { timeout: number }): Promise<StateResponse>;
};
/** 상태를 읽고 조직에 부탁하는 요청. */
export type OrganizationRequest = StateReader & {
  post(
    path: string,
    options: { data: unknown; timeout?: number }
  ): Promise<StateResponse>;
};

/** 서버의 현재 상태를 한 번 읽는다. 200이 아닌 답은 아직 아닌 상태가 아니라 읽기의 실패다. */
export async function readState<T>(
  request: StateReader,
  path: string,
  timeout: number = stageTierMs.step
): Promise<T> {
  const response = await request.get(path, { timeout });
  expect(response.status(), `GET ${path}`).toBe(200);
  return (await response.json()) as T;
}

/**
 * 조직의 실행이 하나 이상이고 모두 끝날 때까지 기다린다. `until`이 `completed`면 모두 완료여야 하고, 시험이 실행을 멈추거나 취소하는
 * 자리만 취소·실패로 끝난 것도 받는 `ended`를 준다.
 */
export async function runsSettled(
  owner: Pick<TieredOwner, "step">,
  request: APIRequestContext,
  organizationId: string,
  until: "completed" | "ended" = "completed"
) {
  await readUntil(
    owner,
    "WEB_RUNS_SETTLED",
    () =>
      readState<{ status: RunStatus }[]>(
        request,
        `/api/organizations/${organizationId}/runs`
      ),
    (runs) =>
      runs.length > 0 &&
      runs.every(({ status }) =>
        until === "completed" ? status === "completed" : runEnded(status)
      )
  );
}

/** 시험이 붙잡은 실행이 조직을 멈춘 뒤에도 정리의 몫 안에 끝나지 않았다. */
export class HeldRunsFailure extends Error {
  override readonly name = "HeldRunsFailure";
  readonly code = "RUNS_LEFT";
  readonly detail: { organizationId: string; runIds: string[]; ms: number };
  constructor(detail: HeldRunsFailure["detail"]) {
    super(
      `조직 ${detail.organizationId}의 실행 ${detail.runIds.join(", ")}이 멈춘 뒤 ${detail.ms}ms 안에 끝나지 않았다`
    );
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
  // 멈춤, 되풀이 읽기, 마지막으로 돌던 읽기가 한 몫씩 쓴다. 몫을 하나 더 나눠, 셋이 모두 다 써도 놓기의 시한보다 먼저 끝나고
  // 남은 실행의 ID가 드러난다.
  const share = stageTierMs.step / 4;
  owner.own(async (deadline) => {
    const stopped = await deadline.within(
      request.post(`${api}/stop`, { data: {}, timeout: share }),
      "WEB_ORGANIZATION_STATE"
    );
    expect(stopped.status(), `POST ${api}/stop`).toBe(200);
    let left: string[] = [];
    const ended = await deadline.within(
      pollFor<boolean>(
        async () => {
          const runs = await readState<{ id: string; status: RunStatus }[]>(
            request,
            `${api}/runs`,
            share
          );
          left = runs.filter((r) => !runEnded(r.status)).map((r) => r.id);
          return left.length === 0 ? true : undefined;
        },
        {
          timers: realClock,
          intervalMs: 50,
          timeoutMs: share,
          atLimit: () => false,
        }
      ),
      "WEB_RUNS_SETTLED"
    );
    if (!ended)
      throw new HeldRunsFailure({ organizationId, runIds: left, ms: share });
  }, `stopping the runs held in organization ${organizationId}`);
  const send = async (path: string, body: string) => {
    const response = await request.post(`${api}${path}`, { data: { body } });
    expect(response.status(), `POST ${path}`).toBe(201);
  };
  return {
    /** 취소될 때까지 끝나지 않는 Lead 실행. */
    holdLead: () => send("/messages", "실행 유지 연습"),
    /** 끼워 넣은 말을 받아 답할 때까지 끝나지 않는 Lead 실행. */
    holdLeadUntilSteered: () => send("/messages", "끼워 넣기 연습"),
    /** 취소될 때까지 끝나지 않는, 그 작업 담당자의 실행. */
    holdTask: (taskId: string) =>
      send(`/tasks/${taskId}/comments`, "실행 유지 연습"),
  };
}

/** 승인 요청이 생길 때까지만 기다리고 실행 시도가 끝났는지는 보지 않는다. 그것까지 필요하면 `runsSettled`를 함께 쓴다. */
export async function firstApprovalId(
  owner: Pick<TieredOwner, "step">,
  request: APIRequestContext,
  organizationId: string
) {
  const [first] = await readUntil(
    owner,
    "WEB_APPROVAL_STATE",
    () =>
      readState<{ id: string }[]>(
        request,
        `/api/organizations/${organizationId}/approvals`
      ),
    (approvals) => approvals.length > 0
  );
  return first!.id;
}

export type SentMessage = { id: string; conversationId: string };

/** 보내기 응답(`/messages`는 메시지, 새 대화는 `{ conversation, message }`)에서 저장된 메시지를 꺼낸다. */
export async function sentMessage(
  response: Pick<APIResponse, "status" | "json">
): Promise<SentMessage> {
  expect(response.status()).toBe(201);
  const body = (await response.json()) as
    SentMessage | { message: SentMessage };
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
    }, leadRun)
  );
  await send();
  return sentMessage(await posted);
}

/** 메시지 ID로 그 메시지를 찾고 그 메시지가 전달된 실행 시도의 ID로 상태를 보므로, 같은 글의 앞선 메시지나 앞서 끝난 실행 시도에 속지 않는다. */
export async function messageAnswered(
  owner: Pick<TieredOwner, "step">,
  request: APIRequestContext,
  organizationId: string,
  sent: SentMessage
) {
  const api = `/api/organizations/${organizationId}`;
  await readUntil(
    owner,
    "WEB_MESSAGE_STATE",
    async () => {
      const { messages } = await readState<{
        messages: { id: string; deliveredToRunId: string | null }[];
      }>(request, `${api}/conversations/${sent.conversationId}/messages`);
      const runId = messages.find((m) => m.id === sent.id)?.deliveredToRunId;
      if (!runId) return "not delivered";
      return (
        await readState<{ status: RunStatus }>(request, `${api}/runs/${runId}`)
      ).status;
    },
    (status) => status === "completed"
  );
}
