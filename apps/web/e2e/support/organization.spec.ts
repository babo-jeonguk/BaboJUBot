import {
  conversationMessageListSchema,
  runSummaryListSchema,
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
import { expect } from "./failure-of.ts";
import {
  createSettledOrganization,
  firstRunCompleted,
  FirstRunFailure,
  messageAnswered,
  organizationState,
  sentMessage,
  type StateReader,
} from "./organization.ts";
import { test } from "./owner.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 여러 번 읽는 기다림의 첫 요청이 답을 받기까지. */
    WEB_FIRST_READ_ANSWERED: Record<string, never>;
  }
}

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
