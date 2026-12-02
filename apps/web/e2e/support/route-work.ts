import type { Page, Route } from "@playwright/test";
import { attemptAll, settled } from "@babojubot/contracts";
import { within } from "@babojubot/process/test-support";

/**
 * page에 건 route 처리기의 일을 시험이 소유한다. 처리기(`handler`)는 그 일의 결과를 소유자에게 넘기고 끝만 기다린다(Playwright는
 * 처리기가 던진 오류를 처리되지 않은 오류로 다시 던져 시험을 곧바로 끝낸다). 처리기가 요청을 붙잡아 둘 gate는 `hold`로 만든다.
 * `end`는 page가 닫히기 전(시험 본문의 정리)에 부른다. 붙잡은 요청을 모두 놓아 주고 route를 떼고, 떼기와 처리기마다의 일을 저마다
 * 같은 상한 안에서 확인한 뒤, 확인된 실패(처리기의 원래 오류)와 끝나지 않은 일(무엇이 상한 안에 끝나지 않았는지)을 함께 던진다.
 * 차례로 모은 결과를 바깥 시한 하나로 감싸면 시한이 먼저 끝나 이미 난 처리기의 실패를 가렸다(#307 외부 리뷰 3회차 STD-3).
 */
export function routeWork(page: Page) {
  const releases: (() => void)[] = [];
  /** 처리기마다 그 일과 그 요청(실패에 밝힐 이름). */
  const works: { work: Promise<void>; request: string }[] = [];
  return {
    /** `work`를 처리기로 건다. 그 결과는 `end`가 받는다. */
    handler:
      (work: (route: Route) => Promise<void>) =>
      async (route: Route): Promise<void> => {
        // 일이 Promise를 만들기 전에 동기로 던져도 그 실패는 결과로 받는다(처리기가 던지면 Playwright가 시험을 곧바로 끝낸다).
        const done = Promise.resolve().then(() => work(route));
        const request = route.request();
        works.push({
          work: done,
          request: `${request.method()} ${request.url()}`,
        });
        await settled(done);
      },
    /**
     * 처리기가 요청을 붙잡아 둘 gate. 시험이 `release`를 부르거나 `end`가 놓아 준다. 처리기는 기다리는 자리에서 `released()`를 부른다
     * (`createGate().wait()`처럼 기다리는 쪽이 받는 gate). gate는 resolve만 쓰는 Promise라 거절하지 않는다.
     */
    hold() {
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      releases.push(release);
      return { released: () => released, release };
    },
    /**
     * 붙잡은 요청을 놓아 주고 route를 뗀 뒤, 떼기와 모든 처리기의 일을 저마다 `ms` 안에 확인한다(실패는 이 시험의 실패). 확인은 같은
     * 때에 모두 시작하므로 전체도 `ms` 안에 끝난다. 떼기는 `behavior: "wait"`로 진행 중인 처리기가 요청에 답하기를 기다린다(기다리지
     * 않고 떼면 가로채기가 꺼져 진행 중인 요청이 서버로 넘어가고 처리기의 응답이 실패한다). 답하기 전에 실패한 처리기는 떼기를 끝내지
     * 않으므로, 그때 실패는 그 처리기의 원래 오류와 떼기가 끝나지 않았음을 함께 담는다.
     */
    end: async (ms: number, what: string): Promise<void> => {
      releases.forEach((release) => release());
      // 떼기는 부르는 때부터 처리기를 새로 부르지 않는다. 이때까지 시작한 처리기가 확인할 일의 전부다.
      const off = page.unrouteAll({ behavior: "wait" });
      const started = works.length;
      // 확인은 모두 지금 시작해 저마다 상한을 두고, 모두 끝난 뒤(늦어도 상한에) 실패를 함께 모은다.
      const results = await Promise.allSettled([
        within(off, ms, `${what}: taking the routes off did not end`),
        ...works.map(({ work, request }) =>
          within(work, ms, `${what}: the handler of ${request} did not end`)
        ),
      ]);
      await attemptAll(
        [
          ...results.map((result) => () => {
            if (result.status === "rejected") throw result.reason;
          }),
          // 떼기를 부른 뒤에 시작한 처리기는 위 확인에 없다. 그런 처리기가 있으면 그 결과를 보지 못했으므로 실패한다.
          () => {
            if (works.length > started)
              throw new Error(
                `${what}: ${works.length - started} route handler(s) started after the routes were taken off`
              );
          },
        ],
        `${what}: the route handlers did not all end well`
      );
    },
  };
}
