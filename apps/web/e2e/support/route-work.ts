import type { Page, Route } from "@playwright/test";
import { attemptAll, settled } from "@babojubot/contracts";
import { within } from "@babojubot/process/test-support";

/**
 * page에 건 route 처리기의 일을 시험이 소유한다. 처리기(`handler`)는 그 일의 결과를 소유자에게 넘기고 끝만 기다린다(Playwright는
 * 처리기가 던진 오류를 시험 밖의 오류로 다시 던진다). 처리기가 요청을 붙잡아 둘 gate는 `hold`로 만든다. `end`는 page가 닫히기 전
 * (시험 본문의 정리)에 붙잡은 요청을 모두 놓아 주고 route를 뗀 뒤, 떼기와 모든 처리기의 결과를 상한 안에서 확인한다.
 */
export function routeWork(page: Page) {
  const releases: (() => void)[] = [];
  /** 처리기마다 그 일의 결과를 돌려주는 단계. `end`가 모두 시도해 실패를 모은다. */
  const handled: (() => Promise<void>)[] = [];
  return {
    /** `work`를 처리기로 건다. 그 결과는 `end`가 받는다. */
    handler:
      (work: (route: Route) => Promise<void>) =>
      async (route: Route): Promise<void> => {
        const done = work(route);
        handled.push(() => done);
        await settled(done);
      },
    /** 처리기가 요청을 붙잡아 둘 gate. 시험이 `release`를 부르거나 `end`가 놓아 준다. */
    hold() {
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      releases.push(release);
      return { released, release };
    },
    /** 붙잡은 요청을 놓아 주고 route를 뗀 뒤 떼기와 모든 처리기의 결과를 `ms` 안에 확인한다(실패는 이 시험의 실패). */
    end: async (ms: number, what: string): Promise<void> => {
      releases.forEach((release) => release());
      await within(
        Promise.all([
          page.unrouteAll({ behavior: "wait" }),
          attemptAll(handled, `${what}: a route handler failed`),
        ]),
        ms,
        `${what}: the route handlers did not end`
      );
    },
  };
}
