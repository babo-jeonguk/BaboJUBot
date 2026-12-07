import {
  attemptAll,
  attemptEach,
  combinedFailure,
  type ProviderSettings,
} from "@babojubot/contracts";
import {
  neverAborted,
  withOwner,
  type ResourceOwner,
} from "@babojubot/process/test-cleanup";
import {
  outerMarginMs,
  within,
  type Deadline,
} from "@babojubot/process/test-support";
import {
  expect,
  type APIRequestContext,
  type Page,
  type Request,
  type Response,
  type Route,
} from "@playwright/test";
// 설정을 바꾸는 시험도 본문 소유자(`owner`)를 받는다. 그 소유자는 이 파일의 자동 fixture보다 늦게 서므로 먼저 정리된다.
import { test as base } from "./owner.ts";

// 공용 E2E 서버의 전역 프로바이더 설정(Lead·작업자 기본값·압축·격리 실행·연결별 동시 실행 상한)은 모든 spec이 같이 쓴다.
// 이 fixture는 테스트 시작 전 값을 보존하고, 테스트가 성공하든 중간에 실패하든 그 값으로 되돌린 뒤 저장된 값을 확인한다.
// 고정 기본값이 아니라 시작 전 값으로 되돌리므로 앞서 있던 설정을 덮지 않는다.
//
// 저장 버튼이 잠기거나 클릭이 끝난 것은 저장 확정이 아니다. 저장을 확정한 뒤에 다음 동작을 하려면 `holdWrite`로 그 요청을
// 붙잡아 진행 중 상태를 보고, `release`가 돌려준 서버 응답과 그 안의 저장값을 확인한다.
// 정리는 이 fixture가 연 소유자 범위(`withOwner`)가 한다. (1) 정리의 첫 동기 단계에서 아직 붙잡힌 요청을 서버에 보내지 않고
// 끊기로 정한다(본문이 어디서 실패해도 route callback이 풀린다). 그 뒤 차례에 기대는 단계들을 소유자 단계 하나(`own`, fixture
// 시작에 맡김)가 기한 하나 안에서 차례로 한다: (2) 이 테스트의 화면(browser context)이 새로 보내는 전역 설정 변경을 서버에 닿기 전에
// 끊고 (3) 붙잡은 route의 callback이 끝나기를 기다려 route를 떼고 (4) 그 전에 화면이 서버로 보낸 전역 설정 변경 요청(`release`로
// 보낸 요청 포함)이 모두 끝나기를 기다린 뒤 (5) 설정마다 따로 되돌리고 (6) 막기를 푼다. 차례를 늦게 얻은 것부터 놓는 단계들로 쪼개지
// 않는다: 서로 기대는 차례다. 기다리다 시한을 넘기거나 설정 하나를 되돌리지 못해도 나머지 단계는 하고 정리를 실패로 알린다. API
// 요청(`request`·`page.request`)은 테스트가 응답을 기다리므로 추적하지 않는다. 그래서 늦게 도착한 화면의 저장이 되돌린 값을 덮지 않고,
// 정리 뒤 route callback이 닫힌 page를 쓰지 않는다.

/** 붙잡은 요청의 도착·응답, 정리가 기다리는 화면 요청의 응답, 되돌리는 API 요청 하나마다의 시한. */
export const settleMs = 10_000;
/**
 * 정리 단계(위 (2)~(6))의 기한. 붙잡은 route의 callback 끝(route마다 함께 기다림), 화면이 보낸 변경의 응답, 되돌리기의 API 요청
 * (기본값·격리 실행·연결마다의 상한, 그리고 되돌린 값 읽기)이 저마다 `settleMs` 안이고, 여유를 더한다. 앞 단계가 시한을 넘겨도 되돌리기를
 * 할 시간이 남는다. `connections`는 되돌릴 연결별 상한의 수(서버의 연결 수)다. 안쪽 실행의 시한을 셈하는 시험(shared-settings.spec.ts)도
 * 이것을 더한다.
 */
export const cleanupMs = (connections: number) =>
  (2 + 2 + connections + 1) * settleMs + outerMarginMs;

/** 되돌릴 전역 설정. */
export type Snapshot = {
  leadDefault: ProviderSettings["leadDefault"];
  workerDefault: ProviderSettings["workerDefault"];
  compaction: ProviderSettings["compaction"];
  isolated: boolean;
  limits: Record<string, number>;
};

/** `holdWrite`가 붙잡은 요청 하나. */
export type HeldWrite = {
  /** 요청이 route에 닿아 서버로 가지 않고 멈춰 있을 때까지 기다린다. */
  arrived: () => Promise<Request>;
  /** 붙잡은 요청을 서버로 보내고 서버 응답을 돌려준다. 응답 없이 실패하면 오류다. */
  release: () => Promise<Response>;
  /**
   * 닿은 요청을 서버로 보내기만 하고 응답은 기다리지 않는다. 응답을 기다리지 않고 끝나는 테스트를 흉내 낼 때 쓴다.
   * 정리가 그 응답을 기다려 성공 응답인지 확인하고, 아니면 정리를 실패로 알린다. 닿기 전에 부르면 오류다.
   */
  send: () => void;
};

export type SharedSettings = {
  /** 테스트 시작 전 전역 설정. 정리 때 이 값으로 되돌린다. */
  initial: Snapshot;
  /** 이 page에서 `url`로 가는 다음 PUT 하나를 붙잡는다. 그 뒤의 PUT은 그대로 지나간다. */
  holdWrite: (page: Page, url: string) => Promise<HeldWrite>;
};

function snapshotOf(settings: ProviderSettings): Snapshot {
  return {
    leadDefault: settings.leadDefault,
    workerDefault: settings.workerDefault,
    compaction: settings.compaction,
    isolated: settings.isolated,
    limits: Object.fromEntries(
      settings.providers.map((p) => [p.id, p.maxConcurrentRuns])
    ),
  };
}

/** 서버에 저장된 전역 설정. */
export async function readSettings(request: APIRequestContext) {
  const response = await request.get("/api/providers", { timeout: settleMs });
  expect(response.status()).toBe(200);
  return snapshotOf((await response.json()) as ProviderSettings);
}

async function put(request: APIRequestContext, path: string, data: unknown) {
  const response = await request.put(path, { data, timeout: settleMs });
  expect(response.status(), `${path} 되돌리기`).toBe(200);
}

/** 설정마다 따로 되돌린다. 기본값·격리 실행·연결별 상한은 서로 무관해 하나를 되돌리지 못해도 나머지를 되돌린다. */
async function restore(request: APIRequestContext, initial: Snapshot) {
  await attemptAll(
    [
      () =>
        put(request, "/api/providers/defaults", {
          leadDefault: initial.leadDefault,
          workerDefault: initial.workerDefault,
          compaction: initial.compaction,
        }),
      () =>
        put(request, "/api/providers/isolation", {
          isolated: initial.isolated,
        }),
      ...Object.entries(initial.limits).map(
        ([provider, maxConcurrentRuns]) =>
          () =>
            put(request, `/api/providers/${provider}/limit`, {
              maxConcurrentRuns,
            })
      ),
    ],
    "전역 설정을 모두 되돌리지 못했다"
  );
  expect(await readSettings(request), "되돌린 전역 설정").toEqual(initial);
}

/** 전역 프로바이더 설정을 바꾸는 요청. 정리는 이 요청들이 끝난 뒤에 되돌린다. */
const isSettingsWrite = (request: Request) =>
  request.method() === "PUT" &&
  new URL(request.url()).pathname.startsWith("/api/providers/");

export const test = base.extend<{ sharedSettings: SharedSettings }>({
  // 이 test를 쓰는 spec은 모든 테스트에서 되돌린다(auto). page에 기대어 page보다 먼저 정리하므로 붙잡은 route를 끊는 동안 page가 열려 있다.
  // 자원을 쥐는 fixture라 시한을 두지 않는다(`timeout: 0`): 정리의 끝은 소유자 단계의 기한(`cleanupMs`)이 정한다.
  sharedSettings: [
    async ({ page, request }, use) => {
      const initial = await readSettings(request);
      await withOwner(
        (owner) => settingsScope(owner, page, request, initial, use),
        { stopTimeoutMs: cleanupMs(Object.keys(initial.limits).length) }
      );
    },
    { auto: true, timeout: 0 },
  ],
});

/** 붙잡은 route 하나: 값만 쥔다. 끊기는 정리의 첫 동기 단계가, callback의 끝과 떼기는 정리 단계가 한다. */
type Gate = { settle: (deadline: Deadline) => Promise<void> };

/** fixture의 소유자 범위: 정리 단계를 먼저 맡기고 테스트에 `sharedSettings`를 내준다. */
async function settingsScope(
  owner: ResourceOwner,
  page: Page,
  request: APIRequestContext,
  initial: Snapshot,
  use: (settings: SharedSettings) => Promise<void>
) {
  const writes: Request[] = [];
  const onRequest = (r: Request) => {
    if (isSettingsWrite(r)) writes.push(r);
  };
  const gates: Gate[] = [];
  // 붙잡았다가 보내지 않고 끊은 요청. 서버에 닿지 않았고, 붙잡힌 채 화면이 이동해 취소됐으면 응답도 실패도 알리지 않으므로
  // 정리는 이 요청을 기다리지 않는다. 서버로 보낸 요청은 다른 화면 요청처럼 정리가 끝날 때까지 기다린다.
  const unsent = new Set<Request>();
  // `send`로 보내고 테스트가 응답을 보지 않은 요청. 정리가 응답을 기다려 성공했는지 본다.
  const sent: { url: string; request: Request }[] = [];
  // 정리가 시작되면 아직 붙잡힌 요청은 보내지 않는다(첫 동기 단계, 붙잡은 route의 gate가 열리기 전에 읽는다).
  const closing = { started: false };
  owner.atClose(() => {
    closing.started = true;
  });
  // 차례에 기대는 정리 단계 전체. 앞 단계가 실패해도 되돌리기는 시도하고, 모은 실패를 함께 알린다. 단계마다의 기다림은 이 기한 안이다.
  owner.own(async (deadline) => {
    // 이제부터 화면이 보내는 전역 설정 변경은 서버에 닿기 전에 끊는다. 아래에서 기다리는 요청은 이 앞에 보낸 것뿐이므로, 끊지
    // 않으면 기다리는 동안이나 되돌린 뒤에 보낸 변경이 되돌린 값을 덮는다. 붙잡은 요청을 보내는 route(page)는 이것(context)보다
    // 먼저 돈다.
    const refuseLate = (route: Route) =>
      isSettingsWrite(route.request()) ? route.abort() : route.fallback();
    const problems = await attemptEach([
      () =>
        deadline.within(
          page.context().route("**/api/providers/**", refuseLate),
          "the late settings changes to be refused"
        ),
      // 붙잡은 route는 서로 무관해 함께 기다린다(하나가 실패해도 나머지를 뗀다).
      () =>
        attemptAll(
          [() => Promise.all(gates.map((gate) => gate.settle(deadline)))],
          "붙잡은 route를 정리하지 못했다"
        ),
      async () => {
        page.context().off("request", onRequest);
        // 실패한 요청은 null, 서버에 닿은 요청은 그 응답으로 끝난다. 그 뒤에는 화면이 보낸 변경이 되돌린 값을 덮지 않는다.
        // 응답은 시한을 둔 이 한 번만 기다린다. 시한을 넘기면 그 실패를 남기고 되돌리기로 간다.
        const pending = writes.filter((r) => !unsent.has(r));
        const responses = await deadline.within(
          within(
            Promise.all(pending.map((r) => r.response())),
            settleMs,
            "the settings changes this test sent did not end"
          ),
          "the settings changes this test sent to end"
        );
        const answered = new Map(pending.map((r, i) => [r, responses[i]!]));
        // `send`로 보낸 요청은 테스트가 응답을 보지 않았으므로 위에서 받은 응답이 성공인지 본다.
        const unanswered = sent.flatMap(({ url, request: write }) => {
          const response = answered.get(write);
          return response?.ok()
            ? []
            : [
                new Error(
                  `send로 보낸 ${url} PUT이 ${response ? `${response.status()}로` : "응답 없이"} 끝났다`
                ),
              ];
        });
        if (unanswered.length)
          throw combinedFailure(unanswered, "send로 보낸 변경이 끝나지 않았다");
      },
      () =>
        deadline.within(
          restore(request, initial),
          "the settings to be restored"
        ),
      // 되돌린 뒤에야 막기를 푼다.
      () =>
        deadline.within(
          page.context().unroute("**/api/providers/**", refuseLate),
          "the late settings changes to be let through"
        ),
    ]);
    if (problems.length)
      throw combinedFailure(problems, "전역 설정 정리가 실패했다");
  }, "restoring the shared settings");
  page.context().on("request", onRequest);

  const holdWrite = async (target: Page, url: string) => {
    // route callback이 기다리는 결정(보냄·끊음). 정리가 시작되면 소유자가 첫 동기 단계에서 열고, 그때는 끊는다.
    const decision = owner.gate();
    const decided = { send: false };
    const arrival = owner.signal();
    const held: { request?: Request; running?: Promise<void> } = {};
    const handler = (route: Route) => {
      if (held.request || route.request().method() !== "PUT")
        return route.fallback();
      held.request = route.request();
      arrival.fire();
      held.running = decision.wait(neverAborted).then(() => {
        if (decided.send && !closing.started) return route.fallback();
        unsent.add(route.request());
        return route.abort();
      });
      return held.running;
    };
    await target.route(url, handler);
    gates.push({
      // callback을 기다리지 못해도 route는 뗀다. 둘은 서로 무관하다.
      settle: (deadline) =>
        attemptAll(
          [
            () =>
              deadline.within(
                within(
                  held.running ?? Promise.resolve(),
                  settleMs,
                  `the ${url} route callback did not end`
                ),
                `the ${url} route callback to end`
              ),
            async () => {
              if (!target.isClosed())
                await deadline.within(
                  target.unroute(url, handler),
                  `the ${url} route to be removed`
                );
            },
          ],
          `${url} route를 정리하지 못했다`
        ),
    });
    const arrived = async () => {
      await arrival.arrived(settleMs, `the ${url} PUT did not reach the route`);
      return held.request!;
    };
    const send = () => {
      decided.send = true;
      decision.open();
    };
    return {
      arrived,
      send: () => {
        if (!held.request)
          throw new Error(`${url} PUT이 아직 route에 닿지 않았다`);
        sent.push({ url, request: held.request });
        send();
      },
      release: async () => {
        const write = await arrived();
        send();
        const response = await within(
          write.response(),
          settleMs,
          `the response to ${url} did not come`
        );
        if (!response) throw new Error(`${url} PUT이 응답 없이 실패했다`);
        return response;
      },
    };
  };

  // 테스트가 실패해도 use는 돌아오고, 범위의 정리가 이어진다.
  await use({ initial, holdWrite });
}
