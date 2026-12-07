import type { Page, Route } from "@playwright/test";
import { settled } from "@babojubot/contracts";
import {
  neverAborted,
  type ResourceOwner,
} from "@babojubot/process/test-cleanup";

/** route 처리기의 일을 맡는 소유자의 면(시험 본문의 `owner` fixture, `withOwner`가 연 소유자). */
export type RouteOwner = Pick<
  ResourceOwner,
  "acquire" | "atClose" | "gate" | "own"
>;

/**
 * page의 route를 모두 떼는 단계를 소유자에 맡긴다(`behavior: "wait"`: 진행 중인 처리기가 요청에 답하기를 그 단계의 기한 안에서
 * 기다린다). 기다리지 않고 떼면 가로채기가 꺼져 진행 중인 요청이 서버로 넘어가고 처리기의 응답이 실패한다. 처리기가 기다리는 gate는
 * 소유자 gate로 만들면 정리의 첫 동기 단계가 먼저 연다. 소유자는 page보다 먼저 정리돼야 한다(`owner` fixture가 page에 기대는 까닭).
 */
function routesOff(
  owner: Pick<ResourceOwner, "own">,
  page: Page,
  what: string
) {
  owner.own(
    (deadline) =>
      deadline.within(
        page.unrouteAll({ behavior: "wait" }),
        `${what}: taking the routes off`
      ),
    `${what}: the routes`
  );
}

/**
 * 붙잡는 route들. 처리기가 기다릴 gate(소유자 gate)와, 그 page의 route 떼기를 놓기로 둔 획득을 함께 만든다. route를 걸기 전에 부른다.
 * 본문이 실패하면 정리의 첫 동기 단계가 gate를 열고, 놓기가 route를 뗀다(진행 중인 처리기가 답하기를 그 놓기의 기한 안에서 기다린다).
 * 시험 중간의 한 지점에서 붙잡기를 끝내려면 `end()`를 부른다: 놓기를 그때 한 번 돌려 gate를 열고 route를 떼고, 정리는 같은 결과를
 * 받는다(손으로 "한 번만 떼기"를 짜지 않는다). 처리기는 기다리는 자리에서 `released()`를 부르고, 시험은 `release()`로 gate만 연다.
 */
export function heldRoutes(
  owner: Pick<ResourceOwner, "acquire" | "end" | "gate">,
  page: Page,
  what: string
) {
  const gate = owner.gate();
  const routes = owner.acquire(
    () => ({ page }),
    async (_held, deadline) => {
      gate.open();
      await deadline.within(
        page.unrouteAll({ behavior: "wait" }),
        `${what}: taking the routes off`
      );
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
 * page에 건 route 처리기의 일을 시험의 소유자가 얻는다. 처리기(`handler`)는 그 일을 소유자의 획득으로 시작하고 끝만 기다린다(Playwright는
 * 처리기가 던진 오류를 처리되지 않은 오류로 다시 던져 시험을 곧바로 끝낸다). 일의 실패(처리기의 원래 오류)는 소유자의 정리가 원인과 함께
 * 알리고, 일마다의 끝은 정리가 `ms` 안에서 확인한다(끝나지 않으면 무엇이 끝나지 않았는지 알린다). 처리기가 요청을 붙잡아 둘 gate는
 * `hold`로 만든다(소유자 gate: 정리의 첫 동기 단계가 연다).
 *
 * route 떼기는 처리기의 일보다 먼저 소유자에 맡긴다. 정리는 gate를 열고 진행 중인 일의 끝을 확인한 뒤에 늦게 맡긴 것부터 놓으므로,
 * 떼기는 처리기의 일이 모두 끝난 뒤에 돈다. 떼기는 `behavior: "wait"`로 진행 중인 처리기가 요청에 답하기를 기다린다(기다리지 않고 떼면
 * 가로채기가 꺼져 진행 중인 요청이 서버로 넘어가고 처리기의 응답이 실패한다). 정리가 시작된 뒤 떼기 전에 온 요청은 처리기가 맡지 않고
 * 다음 처리기·서버로 넘긴다(`fallback`): 떼어 낸 route의 요청과 같다. 이 소유자는 page보다 먼저 정리돼야 한다(`owner` fixture가
 * page에 기대는 까닭).
 * 차례로 모은 결과를 바깥 시한 하나로 감싸면 시한이 먼저 끝나 이미 난 처리기의 실패를 가렸다(#307 외부 리뷰 3회차 STD-3). 소유자는
 * 일마다 시한을 따로 두고 실패를 모두 모은다.
 */
export function routeWork(
  owner: RouteOwner,
  page: Page,
  what: string,
  ms: number
) {
  // 정리의 첫 동기 단계에서 표시한다. 그 뒤 온 요청은 닫힌 소유자에 시작하지 않는다.
  const closing = { started: false };
  owner.atClose(() => {
    closing.started = true;
  });
  routesOff(owner, page, what);
  return {
    /** `work`를 처리기로 건다. 그 일은 소유자가 얻는다. */
    handler:
      (work: (route: Route) => Promise<void>) =>
      async (route: Route): Promise<void> => {
        if (closing.started) return route.fallback();
        const request = route.request();
        // 일이 Promise를 만들기 전에 동기로 던져도 그 실패는 획득의 거절이다.
        const done = owner.acquire(
          () => Promise.resolve().then(() => work(route)),
          "ends by itself",
          `${what}: the handler of ${request.method()} ${request.url()}`,
          { startMs: ms }
        );
        await settled(done);
      },
    /**
     * 처리기가 요청을 붙잡아 둘 gate(소유자 gate). 시험이 `release`를 부르거나 정리의 첫 동기 단계가 연다. 처리기는 기다리는 자리에서
     * `released()`를 부른다. 멈춤 신호는 받지 않는다: gate는 정리가 연다.
     */
    hold() {
      const gate = owner.gate();
      return {
        released: () => gate.wait(neverAborted),
        release: () => gate.open(),
      };
    },
  };
}
