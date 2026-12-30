import { present } from "@babojubot/contracts/testing";
import type { Route } from "@playwright/test";
import { awaitedLater, neverAborted } from "@babojubot/process/test-cleanup";
import {
  failureNodes,
  manualClock,
  StageTimeout,
  stageTierMs,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import { expect } from "./failure-of.ts";
import { test } from "./owner.ts";
import { routeWork } from "./route-work.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 놓아준 뒤 붙잡혔던 처리기가 끝나기까지. */
    PROBE_HANDLER_END: Record<string, never>;
    /** 시험하는 회차가 정리의 다음 상한에 닿기까지. */
    PROBE_CLEANUP_LIMIT: Record<string, never>;
  }
}

const probe = "http://route-work.test";

test("a handler that failed before answering is reported with the handler that did not end within the limit", async ({
  page,
  owner,
}) => {
  const failure = new Error("the probe handler failed before answering");
  const failingStarted = owner.signal();
  const stuckStarted = owner.signal();
  // 붙잡힌 처리기는 이 시험의 소유자 gate에서 기다린다. 시험하는 회차의 정리는 그것을 열지 않아 그 상한까지 끝나지 않는다.
  // 이 시험의 정리가 첫 동기 단계에서 열고, 그 처리기가 끝났는지 확인한다.
  const stuckHeld = owner.gate();
  const stuck: { work?: Promise<void> } = {};
  owner.own(async (deadline) => {
    if (stuck.work) await deadline.within(stuck.work, "PROBE_HANDLER_END");
  }, "the stuck probe handler");
  const clock = manualClock();
  const rounds = testedRoundsOn(owner, clock, "process");
  const routes = routeWork(rounds.owner, page, "the probe routes");
  await page.route(
    `${probe}/**`,
    routes.handler((route: Route) => {
      if (new URL(route.request().url()).pathname === "/fails") {
        failingStarted.fire();
        return Promise.reject(failure);
      }
      stuckStarted.fire();
      stuck.work = stuckHeld.wait(neverAborted).then(() => route.abort());
      return stuck.work;
    })
  );
  // 문서가 그리는 두 그림이 두 요청을 낸다. 그림은 불러오기를 기다리지 않는다.
  await page.setContent(
    `<img src="${probe}/fails"><img src="${probe}/stuck">`,
    { waitUntil: "domcontentloaded" }
  );
  await owner.wait(failingStarted.arrived, "WEB_ROUTE_ARRIVED");
  await owner.wait(stuckStarted.arrived, "WEB_ROUTE_ARRIVED");

  const cleanup = awaitedLater(rounds.finish("passed"));
  // 정리의 두 상한: 끝나지 않은 처리기의 확인, 그 처리기를 기다리는 route 떼기.
  for (const _limit of ["handler", "routes"]) {
    await owner.wait(
      owner.observe(
        clock.whenScheduled(stageTierMs.step),
        "the next cleanup limit"
      ),
      "PROBE_CLEANUP_LIMIT"
    );
    clock.advance(stageTierMs.step);
  }
  const failed = await cleanup.then(
    () => undefined,
    (error: unknown) => error
  );
  expect(failureNodes(failed)).toContain(failure);
  const limits = failureNodes(failed).filter(
    (node) => node instanceof StageTimeout
  );
  expect(limits.map(({ stage }) => stage)).toEqual([
    "ACQUISITION_END",
    "RELEASE",
  ]);
  expect(limits[0]?.inProgress.map(({ what }) => what)).toEqual([
    `the probe routes: the handler of GET ${probe}/stuck`,
  ]);
  expect(limits[1]?.waiting).toEqual([{ code: "WEB_ROUTE_DETACH" }]);
});

test("opening the gate answers the held request and every later one, and leaves the page's other routes in place", async ({
  page,
  owner,
}) => {
  const routes = routeWork(owner, page, "the probe routes");
  const held = routes.hold();
  const reached = owner.signal();
  await page.route(`${probe}/**`, (route) =>
    route.fulfill({ body: new URL(route.request().url()).pathname })
  );
  await page.route(
    `${probe}/held*`,
    routes.handler(async (route) => {
      reached.fire();
      await held.released();
      await route.fulfill({ body: "answered after the gate" });
    })
  );
  const read = async (path: string) =>
    present(await page.goto(`${probe}${path}`), `the answer to ${path}`).text();
  const first = awaitedLater(read("/held"));
  await owner.wait(reached.arrived, "WEB_ROUTE_ARRIVED");
  held.release();
  expect(await first).toBe("answered after the gate");
  expect(await read("/held-again")).toBe("answered after the gate");
  expect(await read("/other")).toBe("/other");
});
