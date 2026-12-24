import type { Page, Route } from "@playwright/test";
import {
  neverAborted,
  type StageDeadline,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 붙잡은 처리기에 요청이 닿기까지. */
    WEB_ROUTE_ARRIVED: Record<string, never>;
    /** 처리기가 정한 차례의 요청을 받기까지. */
    WEB_REQUEST_STARTED: Record<string, never>;
    /** 처리기가 요청의 끊김을 보기까지. */
    WEB_ROUTE_LOST: Record<string, never>;
    /** 진행 중인 처리기가 끝나고 route를 떼기까지. */
    WEB_ROUTE_DETACH: Record<string, never>;
  }
}

/**
 * 시험이 스스로 닫은 page에는 뗄 route가 없다. 그 밖에는 `behavior: "wait"`로 진행 중인 처리기가 요청에 답하기를 기다린다. 기다리지 않고 떼면 가로채기가 꺼져 진행 중인 요청이 서버로 넘어가고 처리기의 응답이 실패한다.
 * 소유자는 page보다 먼저 정리돼야 한다(`owner` fixture가 page에 기대는 까닭).
 */
async function detachRoutes(page: Page, deadline: StageDeadline) {
  if (page.isClosed()) return;
  await deadline.within(
    page.unrouteAll({ behavior: "wait" }),
    "WEB_ROUTE_DETACH"
  );
}

/**
 * 처리기가 기다릴 gate(소유자 gate)와 그 page의 route 떼기를 놓기로 둔 획득을 함께 만든다. route를 걸기 전에 부른다.
 * 시험 중간의 한 지점에서 붙잡기를 끝내려면 `end()`를 부른다: 놓기를 그때 한 번 돌려 gate를 열고 route를 떼고, 정리는 같은 결과를 받는다.
 * 처리기는 기다리는 자리에서 `released()`를 부르고, 시험은 `release()`로 gate만 연다.
 */
export function heldRoutes(
  owner: Pick<TieredOwner, "acquire" | "end" | "gate">,
  page: Page,
  what: string
) {
  const gate = owner.gate();
  const routes = owner.acquire(
    () => ({ page }),
    async (_held, deadline) => {
      gate.open();
      await detachRoutes(page, deadline);
    },
    what
  );
  return {
    released: () => gate.wait(neverAborted),
    release: () => gate.open(),
    end: () => owner.end(routes),
  };
}

/**
 * 처리기는 일을 소유자의 획득으로 시작하고 끝만 기다린다: Playwright는 처리기가 던진 오류를 처리되지 않은 오류로 다시 던져 시험을 곧바로 끝낸다.
 * route 떼기는 처리기의 일보다 먼저 소유자에 맡겨, 늦게 맡긴 것부터 놓는 정리에서 처리기의 일이 모두 끝난 뒤에 돈다.
 * 정리가 시작된 뒤 떼기 전에 온 요청은 맡지 않고 다음 처리기·서버로 넘긴다(`fallback`): 떼어 낸 route의 요청과 같다.
 */
export function routeWork(
  owner: Pick<TieredOwner, "acquire" | "atClose" | "gate" | "own">,
  page: Page,
  what: string
) {
  // 정리의 첫 동기 단계에서 표시한다. 그 뒤 온 요청은 닫힌 소유자에 시작하지 않는다.
  const closing = { started: false };
  owner.atClose(() => {
    closing.started = true;
  });
  owner.own((deadline) => detachRoutes(page, deadline), `${what}: the routes`);
  return {
    handler:
      (work: (route: Route) => Promise<void>) =>
      async (route: Route): Promise<void> => {
        if (closing.started) return route.fallback();
        const request = route.request();
        const ended = Promise.withResolvers<void>();
        // 일이 Promise를 만들기 전에 동기로 던져도 그 실패는 획득의 거절이다.
        owner.acquire(
          async () => {
            try {
              await work(route);
            } finally {
              ended.resolve();
            }
          },
          "ends by itself",
          `${what}: the handler of ${request.method()} ${request.url()}`
        );
        await ended.promise;
      },
    /** 처리기가 요청을 붙잡아 둘 gate. 시험이 `release`를 부르거나 정리의 첫 동기 단계가 열므로 멈춤 신호는 받지 않는다. */
    hold() {
      const gate = owner.gate();
      return {
        released: () => gate.wait(neverAborted),
        release: () => gate.open(),
      };
    },
  };
}
