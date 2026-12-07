import { expect, type Route } from "@playwright/test";
import { neverAborted, withOwner } from "@babojubot/process/test-cleanup";
import { outerMarginMs } from "@babojubot/process/test-support";
import { failureMessages, test } from "./owner.ts";
import { routeWork } from "./route-work.ts";

/** 이 시험의 요청만 가로채는 주소. 서버에 닿지 않고 처리기가 맡는다. */
const probe = "http://route-work.test";
/** 처리기가 시작하기를 기다리는 상한. 문서가 그리는 그림 둘이 곧바로 요청을 낸다. */
const handlerStartMs = 5_000;
/** 시험하는 소유자가 처리기마다의 끝과 정리 단계를 확인하는 시한. 실패한 처리기는 그 안에 끝나고 붙잡힌 처리기는 끝나지 않는다. */
const handlerEndMs = 1_000;
/**
 * 시험하는 범위(안쪽 `withOwner`) 하나의 상한: 두 처리기의 시작 기다림, 정리의 진행 중인 획득 끝 확인(획득마다 함께 확인하므로 한 칸)과
 * route 떼기 단계(각 `handlerEndMs`), 여유. 그 실행은 이 시험의 소유자(시한 없는 fixture)가 얻는다: 본문이 시한을 넘겨도 fixture의
 * 정리가 그 끝을 확인하고 실패를 알린다.
 */
const testedScopeMs = 2 * handlerStartMs + 2 * handlerEndMs + outerMarginMs;

test("a handler that failed before answering is reported with the handler that did not end within the limit", async ({
  page,
  owner,
}) => {
  const failure = new Error("the probe handler failed before answering");
  // 두 처리기가 시작했다는 신호.
  const failingStarted = owner.signal();
  const stuckStarted = owner.signal();
  // 붙잡힌 처리기는 이 시험의 소유자 gate에서 기다린다. 시험하는 소유자(안쪽)의 정리는 그것을 열지 않아 그 시한까지 끝나지 않는다.
  // 이 시험의 정리가 첫 동기 단계에서 열고, 그 처리기가 끝났는지 확인한다.
  const stuckHeld = owner.gate();
  const stuck: { work?: Promise<void> } = {};
  owner.own(async (deadline) => {
    if (stuck.work)
      await deadline.within(
        stuck.work,
        "the stuck probe handler to end after it was let go"
      );
  }, "the stuck probe handler");
  const testedScope = owner.acquire(
    () =>
      withOwner(
        async (tested) => {
          const routes = routeWork(
            tested,
            page,
            "the probe routes",
            handlerEndMs
          );
          await page.route(
            `${probe}/**`,
            routes.handler((route: Route) => {
              if (new URL(route.request().url()).pathname === "/fails") {
                failingStarted.fire();
                return Promise.reject(failure);
              }
              stuckStarted.fire();
              stuck.work = stuckHeld
                .wait(neverAborted)
                .then(() => route.abort());
              return stuck.work;
            })
          );
          // 문서가 그리는 두 그림이 두 요청을 낸다. 그림은 불러오기를 기다리지 않는다.
          await page.setContent(
            `<img src="${probe}/fails"><img src="${probe}/stuck">`,
            { waitUntil: "domcontentloaded" }
          );
          await failingStarted.arrived(
            handlerStartMs,
            "the failing probe handler did not start"
          );
          await stuckStarted.arrived(
            handlerStartMs,
            "the stuck probe handler did not start"
          );
        },
        { stopTimeoutMs: handlerEndMs }
      ),
    "ends by itself",
    "the tested routes' scope",
    { startMs: testedScopeMs }
  );
  // 기대한 거절이라 소유자가 받는다(받은 거절은 정리가 다시 알리지 않는다).
  const cleanup = await owner.rejection(
    testedScope,
    testedScopeMs,
    "the tested owner's cleanup did not fail"
  );
  // 처리기 하나가 이미 실패했고 다른 하나는 시한 안에 끝나지 않았다. 둘 다 정리의 실패에 남는다.
  const reported = failureMessages(cleanup);
  expect(reported).toContain(failure.message);
  expect(reported).toContain(
    `the acquisition of the probe routes: the handler of GET ${probe}/stuck did not end within ${handlerEndMs} ms`
  );
});
