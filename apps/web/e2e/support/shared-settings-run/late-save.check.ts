import { settled, type ProviderSettings } from "@babojubot/contracts";
import type { APIRequestContext } from "@playwright/test";
import {
  awaitedLater,
  withOwner,
  type ResourceOwner,
} from "@babojubot/process/test-cleanup";
import { outerMarginMs } from "@babojubot/process/test-support";
import { openWithLiveEvents } from "../live-events.ts";
import { record, test as base } from "./fixture.ts";

// 서버로 보낸 저장의 응답을 기다리지 않고 끝난 테스트(응답 대기 시한을 넘긴 경우와 같다). 정리는 그 저장이 끝난 뒤에 되돌려야
// 늦게 끝난 저장이 되돌린 값을 덮지 않는다. 느린 서버는 route가 page와 상관없는 연결로 같은 PUT을 보내 흉내 낸다. 그 PUT은
// 테스트 본문이 끝난 뒤(afterEach) 보낸다. Playwright는 afterEach 뒤에 fixture를 정리하므로, 정리가 시작될 때 저장은 늘 오는 중이다.
// 늦은 저장의 응답과 fixture의 되돌리기 PUT은 기록 파일에 차례대로 남아, 바깥 시험이 저장 성공과 그 뒤의 되돌리기를 확인한다.
let sendLateWrite: ReturnType<ResourceOwner["signal"]> | undefined;

/**
 * 느린 연결 하나를 만들거나 닫는 상한, 그리고 늦은 저장의 PUT 하나의 상한. 셀 수 없는 몫이라 시험이 정한다: 같은 컴퓨터의 E2E 서버에
 * 보내는 요청 하나다.
 */
const slowRequestMs = 10_000;

/** 늦은 저장을 보내는 연결과, 그 저장(저장·응답 넘기기)을 이 fixture의 소유자가 얻어 시작하는 곳. */
type LateSave = {
  slowServer: APIRequestContext;
  start: (work: () => Promise<void>) => Promise<void>;
};

// Playwright는 route 처리기가 던진 오류를 처리되지 않은 오류로 다시 던져 테스트를 곧바로 끝낸다. 그러면 공용 설정 정리의
// 되돌리기도 닫힌 연결로 실패한다. 그래서 처리기는 늦은 저장을 이 fixture의 소유자 범위(`withOwner`)가 얻게 시작하고, 이 fixture의
// 정리가 공용 설정 정리 뒤에 그 끝을 확인해 실패를 원인과 함께 이 테스트의 실패로 남긴 다음 연결을 닫는다. 공용 설정 정리
// (sharedSettings)가 기대는 `request`를 이 fixture에 기대게 해 정리 순서를 정한다(기대는 쪽이 먼저 정리된다).
const test = base.extend<{ lateSave: LateSave }>({
  lateSave: [
    async ({ playwright, baseURL }, use) =>
      withOwner(async (owner) => {
        const slowServer = await owner.within(
          owner.acquire(
            () => playwright.request.newContext({ baseURL }),
            (context, deadline) =>
              deadline.within(context.dispose(), "the slow server to close"),
            "the slow server",
            { startMs: slowRequestMs, releaseMs: slowRequestMs }
          ),
          slowRequestMs,
          "the slow server was not made"
        );
        await use({
          slowServer,
          // 늦은 저장은 본문이 끝난 뒤(afterEach) 보내는 PUT 하나와 그 응답 넘기기다.
          start: (work) =>
            owner.acquire(work, "ends by itself", "the late save", {
              startMs: slowRequestMs + outerMarginMs,
            }),
        });
      }),
    { timeout: 0 },
  ],
  request: async ({ request, lateSave: _ }, use) => {
    await use(request);
  },
});

test.afterEach(() => {
  sendLateWrite?.fire();
  sendLateWrite = undefined;
});

test("ends while a released settings save is still on its way", async ({
  page,
  lateSave,
  sharedSettings,
  owner,
}) => {
  await openWithLiveEvents(page, "/settings");
  const form = page.getByRole("form", { name: "기본 프로바이더" });
  const threshold = form.getByRole("spinbutton", { name: "압축 기준" });
  await threshold.fill("600000");
  await threshold.blur();
  // 나중에 등록한 route가 먼저 돈다. 붙잡은 요청을 보내면 아래 느린 서버로 넘어간다. 이 route를 테스트 내내 두는 것은
  // page의 route가 모두 없어지면 붙잡혀 있던 요청이 곧바로 서버로 가기 때문이다(정리가 문 route를 떼어도 느린 서버는 남는다).
  let tookOver = false;
  const tookOverWrite = owner.signal();
  const writeSent = owner.signal();
  sendLateWrite = writeSent;
  await page.route("**/api/providers/defaults", async (route) => {
    if (tookOver || route.request().method() !== "PUT") return route.fallback();
    tookOver = true;
    const bodyEnded = awaitedLater(
      writeSent.arrived(
        slowRequestMs,
        "the late write was not sent before the test ended"
      )
    );
    const work = lateSave.start(async () => {
      await bodyEnded;
      const response = await lateSave.slowServer.put(route.request().url(), {
        data: route.request().postDataJSON(),
        timeout: slowRequestMs,
      });
      const saved = response.ok()
        ? ((await response.json()) as ProviderSettings)
        : undefined;
      record({
        step: "late write answered",
        status: response.status(),
        thresholdTokens: saved?.compaction?.thresholdTokens,
      });
      // 공용 설정 정리(sharedSettings)는 page보다 먼저 정리되고 이 PUT의 응답을 기다린 뒤 되돌리므로, 응답을 넘길 때 page는 열려 있다.
      // page가 먼저 닫혀 넘기지 못하면 정리가 이 저장을 기다리지 않은 것이라 그 실패를 lateSave가 이 테스트의 실패로 남긴다.
      await route.fulfill({ response });
    });
    tookOverWrite.fire();
    // 처리기는 늦은 저장이 끝날 때까지 머물되 그 실패는 lateSave가 받는다.
    await settled(work);
  });
  const held = await sharedSettings.holdWrite(
    page,
    "**/api/providers/defaults"
  );
  await form.getByRole("button", { name: /^저장/ }).click();
  await held.arrived();
  held.send();
  // 느린 서버가 저장을 넘겨받은 뒤에 끝낸다.
  await tookOverWrite.arrived(
    slowRequestMs,
    "the slow server did not take over the write"
  );
});
