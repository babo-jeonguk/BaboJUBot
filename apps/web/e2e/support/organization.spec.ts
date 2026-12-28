import {
  conversationMessageListSchema,
  conversationMessageSchema,
  runSummaryListSchema,
  startConversationResultSchema,
} from "@babojubot/contracts";
import { realClock } from "@babojubot/process";
import {
  awaitedLater,
  neverAborted,
  TestResourceFailure,
} from "@babojubot/process/test-cleanup";
import {
  manualClock,
  stageTierMs,
  StageTimeout,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import { insideStepMs } from "@babojubot/process/test-tiers";
import type { Page } from "@playwright/test";
import { z } from "zod";
import { expect } from "./failure-of.ts";
import {
  createSettledOrganization,
  firstRunCompleted,
  FirstRunFailure,
  messageAnswered,
  organizationState,
  sendingMessage,
  sentMessage,
  type StateReader,
} from "./organization.ts";
import { test } from "./owner.ts";
import { fulfillJson, replyToPost, UnansweredRequest } from "./replies.ts";
import { routeWork } from "./route-work.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 여러 번 읽는 기다림의 첫 요청이 답을 받기까지. */
    WEB_FIRST_READ_ANSWERED: Record<string, never>;
  }
}

const sentBodySchema = z.object({ id: z.uuid(), held: z.boolean() });

test("waiting for the first run refuses an organization that already ran something else", async ({
  page,
  owner,
}) => {
  const { id } = await createSettledOrganization(
    owner,
    page,
    "첫 실행 뒤에 더 일한 조직"
  );
  const asked = await page.request.post(`/api/organizations/${id}/messages`, {
    data: { body: "다음 일을 부탁합니다" },
  });
  await messageAnswered(owner, page.request, id, await sentMessage(asked));
  const rounds = testedRoundsOn(owner, realClock, "process");
  await expect(
    firstRunCompleted(rounds.owner, page.request, id)
  ).rejects.toBeFailureOf(FirstRunFailure, { code: "NOT_THE_ONLY_RUN" });
  // 단계의 실패는 본문이 받을 수 없어, 회차의 정리가 같은 원인으로 다시 알린다.
  await expect(rounds.finish("failed")).rejects.toBeFailureOf(
    TestResourceFailure,
    { detail: { code: "UNRECEIVED_FAILURE", what: "WEB_FIRST_RUN_COMPLETED" } }
  );
});

test("a wait stopped during its first read starts no second request", async ({
  page,
  owner,
}) => {
  const { id } = await createSettledOrganization(
    owner,
    page,
    "읽는 중에 기다림을 멈춘 조직"
  );
  const answered = owner.signal();
  const given = owner.gate();
  const asked: string[] = [];
  const request: StateReader = {
    async get(path, options) {
      asked.push(path);
      const response = await page.request.get(path, options);
      if (path.endsWith("/queued-messages")) {
        answered.fire();
        await given.wait(neverAborted);
      }
      return response;
    },
  };
  const clock = manualClock();
  const rounds = testedRoundsOn(owner, clock, "process");
  const ended = awaitedLater(
    organizationState(
      rounds.owner,
      "WEB_RUN_STATE",
      { request, organizationId: id },
      async (get) => [
        await get("/queued-messages", conversationMessageListSchema),
        await get("/runs", runSummaryListSchema),
      ],
      () => true
    ).then(
      () => "returned" as const,
      (failure: unknown) => failure
    )
  );
  await owner.wait(answered.arrived, "WEB_FIRST_READ_ANSWERED", {
    unless: owner.observe(ended, "the wait for the organization"),
  });
  clock.advance(stageTierMs.step);
  given.open();
  expect(await ended).toBeFailureOf(StageTimeout, {
    stage: "WEB_RUN_STATE",
  });
  // 시한은 도는 읽기보다 먼저 알려진다. 정리가 그 읽기의 끝까지 기다린다.
  await rounds.finish("failed");
  expect(asked).toEqual([
    "/api/health",
    `/api/organizations/${id}/queued-messages`,
  ]);
});

const conversationMessage = (id: string, conversationId: string) => ({
  id,
  organizationId: crypto.randomUUID(),
  agentId: crypto.randomUUID(),
  conversationId,
  author: "owner" as const,
  body: "보낸 글",
  delivery: null,
  sentByRunId: null,
  deliveredToRunId: null,
  deliveredAt: null,
  createdAt: "2026-11-01T00:00:00.000Z",
});

test("a sent message is the one its own action posted to its conversation, whatever other reply arrives first", async ({
  page,
  owner,
}) => {
  const organizationId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const api = `/api/organizations/${organizationId}`;
  const routes = routeWork(owner, page, "stood in message replies");
  const earlier = routes.hold();
  // 답의 메시지 ID는 보낸 글이다. "앞선"으로 보낸 것의 답만 붙잡는다.
  await page.route(
    "**/api/organizations/**",
    routes.handler(async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const { id, held } = sentBodySchema.parse(route.request().postDataJSON());
      if (held) await earlier.released();
      const message = conversationMessage(id, conversationId);
      if (new URL(route.request().url()).pathname.endsWith("/conversations"))
        await fulfillJson(
          route,
          startConversationResultSchema,
          {
            conversation: {
              id: conversationId,
              organizationId,
              title: "새 대화",
              isDefault: false,
              createdAt: message.createdAt,
            },
            message,
          },
          { status: 201 }
        );
      else
        await fulfillJson(route, conversationMessageSchema, message, {
          status: 201,
        });
    })
  );
  await page.goto("/");
  const post = async (path: string, held = false) => {
    const id = crypto.randomUUID();
    const status = await page.evaluate(
      async ([to, body]) =>
        (
          await fetch(to, {
            method: "POST",
            body,
            headers: { "content-type": "application/json" },
          })
        ).status,
      [path, JSON.stringify({ id, held })] as const
    );
    expect(status).toBe(201);
    return id;
  };
  const other = `/api/organizations/${crypto.randomUUID()}`;
  const under = {
    default: "/messages",
    new: "/conversations",
    existing: `/conversations/${conversationId}/messages`,
  };
  const existing = api + under.existing;
  const sent = page.waitForRequest((r) => r.method() === "POST");
  const before = awaitedLater(post(existing, true));
  await sent;
  const ids: string[] = [];
  const message = await sendingMessage(
    owner,
    page,
    { organizationId, conversation: { existing: conversationId } },
    async () => {
      earlier.release();
      await before;
      await post(other + under.existing);
      await post(api + under.default);
      await post(api + under.new);
      await post(`${api}/conversations/${crypto.randomUUID()}/messages`);
      ids.push(await post(existing));
    }
  );
  expect([message.id]).toEqual(ids);
  for (const conversation of ["default", "new"] as const) {
    const made = await sendingMessage(
      owner,
      page,
      { organizationId, conversation },
      async () => {
        await post(other + under[conversation]);
        await post(existing);
        ids.push(await post(api + under[conversation]));
      }
    );
    expect(made.id).toBe(ids.at(-1));
  }
});

/** 답을 기다리는 도움이 page에 남긴 듣기 수. Playwright `Page`는 EventEmitter지만 타입에 `listenerCount`를 드러내지 않는다. */
const listeners = (page: Page) => {
  const emitter = page as Page & { listenerCount(event: string): number };
  return ["request", "response", "requestfailed"].map((event) =>
    emitter.listenerCount(event)
  );
};

test("a post without a reply fails at one deadline that says whether it was sent, and leaves nothing listening", async ({
  page,
  owner,
}) => {
  const path = `/api/organizations/${crypto.randomUUID()}/messages`;
  const routes = routeWork(owner, page, "the post held without a reply");
  const held = routes.hold();
  const arrived = owner.signal();
  await page.route(
    `**${path}`,
    routes.handler(async (route) => {
      arrived.fire();
      await held.released();
      await route.abort();
    })
  );
  await page.goto("/");
  await page.setContent(
    `<button onclick="fetch('${path}', { method: 'POST' })">보내기</button>`
  );
  const before = listeners(page);
  const clock = manualClock();
  const detail = { method: "POST", path, reason: undefined } as const;

  const unsent = awaitedLater(
    replyToPost(page, path, () => Promise.resolve(), clock)
  );
  clock.advance(insideStepMs);
  await expect(unsent).rejects.toBeFailureOf(UnansweredRequest, {
    code: "NOT_SENT",
    detail,
  });
  expect(listeners(page)).toEqual(before);

  const unanswered = awaitedLater(
    replyToPost(
      page,
      path,
      () => page.getByRole("button", { name: "보내기" }).click(),
      clock
    )
  );
  await owner.wait(arrived.arrived, "WEB_ROUTE_ARRIVED");
  clock.advance(insideStepMs);
  await expect(unanswered).rejects.toBeFailureOf(UnansweredRequest, {
    code: "NO_REPLY",
    detail,
  });
  expect(listeners(page)).toEqual(before);
});

test("an action that fails gives its own failure, whether or not its post was answered, and leaves nothing listening", async ({
  page,
}) => {
  const path = `/api/organizations/${crypto.randomUUID()}/messages`;
  await page.goto("/");
  const before = listeners(page);
  const clock = manualClock();
  const failure = new Error("화면의 동작이 실패했다");
  for (const posts of [false, true]) {
    await expect(
      replyToPost(
        page,
        path,
        async () => {
          if (posts)
            expect(
              await page.evaluate(
                async (to) => (await fetch(to, { method: "POST" })).status,
                path
              )
            ).toBe(404);
          throw failure;
        },
        clock
      )
    ).rejects.toBe(failure);
    expect(clock.scheduled()).toEqual([]);
    expect(listeners(page)).toEqual(before);
  }
});
