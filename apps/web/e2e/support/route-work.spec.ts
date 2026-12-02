import { expect, test, type Route } from "@playwright/test";
import { within } from "@babojubot/process/test-support";
import { withCleanup } from "@babojubot/process/test-cleanup";
import { routeWork } from "./route-work.ts";

/** 이 시험의 요청만 가로채는 주소. 서버에 닿지 않고 처리기가 맡는다. */
const probe = "http://route-work.test";

test("a handler that failed before answering is reported with the handler that did not end within the limit", async ({
  page,
}) => {
  const owner = routeWork(page);
  const failure = new Error("the probe handler failed before answering");
  // 두 처리기가 시작했다는 신호. 거절할 수 없는 gate다.
  let failing!: () => void;
  const failingStarted = new Promise<void>((resolve) => (failing = resolve));
  let stuck!: () => void;
  const stuckStarted = new Promise<void>((resolve) => (stuck = resolve));
  // 붙잡힌 처리기는 소유자가 놓아 주지 않는 gate에서 기다린다(소유자의 상한까지 끝나지 않는 일). 시험의 정리가 놓아 주고 그 끝을 본다.
  let letGo!: () => void;
  const stuckHeld = new Promise<void>((resolve) => (letGo = resolve));
  let stuckWork: Promise<void> | undefined;
  await page.route(
    `${probe}/**`,
    owner.handler((route: Route) => {
      if (new URL(route.request().url()).pathname === "/fails") {
        failing();
        return Promise.reject(failure);
      }
      stuck();
      stuckWork = stuckHeld.then(() => route.abort());
      return stuckWork;
    })
  );
  await withCleanup(async (defer) => {
    defer(async () => {
      letGo();
      await within(
        stuckWork ?? Promise.resolve(),
        5_000,
        "the stuck probe handler did not end after it was let go"
      );
    });
    // 문서가 그리는 두 그림이 두 요청을 낸다. 그림은 불러오기를 기다리지 않는다.
    await page.setContent(
      `<img src="${probe}/fails"><img src="${probe}/stuck">`,
      { waitUntil: "domcontentloaded" }
    );
    await within(
      Promise.all([failingStarted, stuckStarted]),
      5_000,
      "the probe handlers did not start"
    );
    // 상한은 이 시험이 넘기는 값이다. 처리기 하나가 이미 실패했고 다른 하나는 그 안에 끝나지 않는다.
    await expect(owner.end(1_000, "the probe routes")).rejects.toMatchObject({
      errors: expect.arrayContaining([
        failure,
        expect.objectContaining({
          message: expect.stringContaining(
            `the handler of GET ${probe}/stuck did not end within 1000 ms`
          ),
        }),
      ]),
    });
  });
});
