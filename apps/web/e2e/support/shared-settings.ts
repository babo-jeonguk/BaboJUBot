import { present } from "@babojubot/contracts/testing";
import {
  attemptEach,
  combinedFailure,
  providerSettingsSchema,
  type ProviderSettings,
} from "@babojubot/contracts";
import { realClock } from "@babojubot/process";
import {
  neverAborted,
  observeWithin,
  type StageDeadline,
  type TieredOwner,
  reportAfter,
} from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import { requestLimitMs } from "@babojubot/process/test-tiers";
import {
  expect,
  type APIRequestContext,
  type APIResponse,
  type Page,
  type Request,
  type Response,
  type Route,
} from "@playwright/test";
import { test as base } from "./owner.ts";
import { answered } from "./replies.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험이 시작할 때의 전역 설정을 읽기까지. */
    WEB_SETTINGS_READ: Record<string, never>;
    /** 화면이 보낸 전역 설정 변경의 응답이 오기까지. */
    WEB_SETTINGS_WRITE_RESPONSE: Record<string, never>;
    /** 정리 뒤의 화면 변경을 막는 route를 걸기까지. */
    WEB_SETTINGS_GUARD: Record<string, never>;
    /** 전역 설정 하나를 되돌리거나 되돌린 값을 읽기까지. */
    WEB_SETTINGS_RESTORE: Record<string, never>;
  }
}

// 공용 E2E 서버의 전역 프로바이더 설정은 모든 spec이 같이 쓴다. 고정 기본값이 아니라 테스트 시작 전 값으로 되돌려 앞서 있던 설정을 덮지 않는다.
// 저장 버튼이 잠기거나 클릭이 끝난 것은 저장 확정이 아니다. 확정한 뒤에 다음 동작을 하려면 `holdWrite`로 붙잡고 `release`가 돌려준 응답의 저장값을 본다.
// API 요청(`page.request`)은 테스트가 응답을 기다려 추적하지 않는다.

export type Snapshot = {
  leadDefault: ProviderSettings["leadDefault"];
  workerDefault: ProviderSettings["workerDefault"];
  compaction: ProviderSettings["compaction"];
  isolated: boolean;
  limits: Record<string, number>;
};

export type HeldWrite = {
  /** 요청이 route에 닿아 서버로 가지 않고 멈춰 있을 때까지 기다린다. */
  arrived: () => Promise<Request>;
  release: () => Promise<Response>;
  /** 닿은 요청을 서버로 보내기만 하고 응답은 기다리지 않는다(응답을 기다리지 않고 끝나는 테스트를 흉내 낸다). 정리가 그 응답이 성공인지 본다. */
  send: () => void;
};

export type SharedSettings = {
  initial: Snapshot;
  /** 이 page에서 `url`로 가는 다음 PUT 하나를 붙잡는다. 그 뒤의 PUT은 그대로 지나간다. */
  holdWrite: (page: Page, url: string) => Promise<HeldWrite>;
};

/** 시작 값을 읽고 되돌리는 요청. */
export type SettingsRequest = Pick<APIRequestContext, "get" | "put">;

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

const providersPath = "/api/providers";

const settingsOf = async (response: Promise<APIResponse>) =>
  snapshotOf(await answered(response, 200, providerSettingsSchema));

export const readSettings = (request: Pick<SettingsRequest, "get">) =>
  settingsOf(request.get(providersPath, { timeout: stageTierMs.step }));

/**
 * 전역 설정을 `initial`로 되돌리는 요청들과 되돌린 값의 확인. 남은 기한을 똑같이 나눠 쓴다. 몫을 하나 더 나눠, 모두 멈춰도 이 놓기의
 * 시한보다 먼저 끝나고 요청마다의 원인이 남는다.
 */
function restoring(
  request: SettingsRequest,
  initial: Snapshot,
  deadline: Pick<StageDeadline, "remainingMs">
) {
  const { leadDefault, workerDefault, compaction, isolated } = initial;
  const writes: [path: string, data: unknown][] = [
    [`${providersPath}/defaults`, { leadDefault, workerDefault, compaction }],
    [`${providersPath}/isolation`, { isolated }],
    ...Object.entries(initial.limits).map(
      ([provider, maxConcurrentRuns]): [string, unknown] => [
        `${providersPath}/${provider}/limit`,
        { maxConcurrentRuns },
      ]
    ),
  ];
  const share = requestLimitMs(deadline) / (writes.length + 2);
  return [
    ...writes.map(([path, data]) => async () => {
      await answered(
        request.put(path, { data, timeout: share }),
        200,
        providerSettingsSchema
      );
    }),
    async () => {
      const response = request.get(providersPath, { timeout: share });
      expect(await settingsOf(response), "되돌린 전역 설정").toEqual(initial);
    },
  ];
}

const settingsPath = "**/api/providers/**";
const isSettingsWrite = (request: Request) =>
  request.method() === "PUT" &&
  new URL(request.url()).pathname.startsWith("/api/providers/");

export type SettingsWriteFailureDetail =
  | { code: "SENT_WRITE_FAILED"; url: string; status: number }
  /** 화면이 떠나거나 연결이 끊겨 응답 없이 끝났다. */
  | { code: "SENT_WRITE_LOST"; url: string }
  | { code: "NO_ANSWER"; url: string; ms: number }
  /** 붙잡으려던 요청이 오기 전에 보내려 했다. */
  | { code: "NOTHING_HELD"; url: string }
  /** 붙잡았다가 보낸 요청이 응답 없이 끝났다. */
  | { code: "HELD_WRITE_LOST"; url: string };

function settingsWriteMessage(detail: SettingsWriteFailureDetail) {
  switch (detail.code) {
    case "SENT_WRITE_FAILED":
      return `send로 보낸 ${detail.url} PUT이 ${detail.status}로 끝났다`;
    case "SENT_WRITE_LOST":
      return `send로 보낸 ${detail.url} PUT이 응답 없이 끝났다`;
    case "NO_ANSWER":
      return `화면이 보낸 ${detail.url} PUT이 정리의 ${detail.ms}ms 안에 끝나지 않았다`;
    case "NOTHING_HELD":
      return `${detail.url} PUT이 아직 route에 닿지 않았다`;
    case "HELD_WRITE_LOST":
      return `${detail.url} PUT이 응답 없이 실패했다`;
  }
}

/** 화면이 보낸 설정 변경의 끝을 확인할 수 없거나, 붙잡은 것을 보내지 못했거나, 보낸 것이 성공으로 끝나지 않았다. */
export class SettingsWriteFailure extends Error {
  override readonly name = "SettingsWriteFailure";
  readonly code: SettingsWriteFailureDetail["code"];
  readonly detail: SettingsWriteFailureDetail;
  constructor(detail: SettingsWriteFailureDetail) {
    super(settingsWriteMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 시작 값을 읽고 그 값으로 되돌리기를 소유자에 맡긴다. 정리는 맡긴 차례의 거꾸로 돈다: 붙잡은 route → 화면의 늦은 변경 막기 → 보낸 변경의
 * 응답 → 되돌리기. 늦은 변경을 끊지 않으면 되돌린 값을 덮으므로 막기가 먼저이고, 앞 단계가 실패해도 되돌리기는 한다.
 */
export async function holdSharedSettings(
  owner: TieredOwner,
  page: Page,
  request: SettingsRequest
): Promise<SharedSettings> {
  const initial = await owner.step("WEB_SETTINGS_READ", () =>
    readSettings(request)
  );
  const context = page.context();
  const refuseLate = (route: Route) =>
    isSettingsWrite(route.request()) ? route.abort() : route.fallback();
  owner.own(async (deadline) => {
    const failures = await attemptEach(
      restoring(request, initial, deadline).map(
        (step) => () => deadline.within(step(), "WEB_SETTINGS_RESTORE")
      )
    );
    if (failures.length > 0)
      throw combinedFailure(failures, "전역 설정을 모두 되돌리지 못했다");
  }, "restoring the shared settings");

  const writes: Request[] = [];
  const onRequest = (r: Request) => {
    if (isSettingsWrite(r)) writes.push(r);
  };
  // 붙잡았다가 보내지 않고 끊은 요청. 붙잡힌 채 화면이 이동해 취소됐으면 응답도 실패도 알리지 않으므로 정리는 이 요청을 기다리지 않는다.
  const unsent = new Set<Request>();
  const sent = new Set<Request>();
  owner.acquire(
    () => context.on("request", onRequest),
    async (_, deadline) => {
      context.off("request", onRequest);
      // 실패한 요청은 null, 서버에 닿은 요청은 그 응답으로 끝난다. 그 뒤에는 화면이 보낸 변경이 되돌린 값을 덮지 않는다.
      const pending = writes.filter((r) => !unsent.has(r));
      const checked = pending.map((r) =>
        attemptEach([
          async () => {
            const url = r.url();
            const ms = stageTierMs.step;
            const response = await observeWithin(
              realClock,
              r.response(),
              ms,
              () => new SettingsWriteFailure({ code: "NO_ANSWER", url, ms })
            );
            if (!sent.has(r)) return;
            if (!response)
              throw new SettingsWriteFailure({ code: "SENT_WRITE_LOST", url });
            if (response.status() !== 200)
              throw new SettingsWriteFailure({
                code: "SENT_WRITE_FAILED",
                url,
                status: response.status(),
              });
          },
        ])
      );
      const failures = (
        await deadline.within(
          Promise.all(checked),
          "WEB_SETTINGS_WRITE_RESPONSE"
        )
      ).flat();
      if (failures.length > 0)
        throw combinedFailure(failures, "화면이 보낸 변경이 끝나지 않았다");
    },
    "the settings changes this test sent",
    // 응답을 기다리는 상한(`step`)의 결과를 놓기의 시한보다 먼저 낸다.
    { releaseCap: reportAfter(stageTierMs.step) }
  );
  owner.own(
    (deadline) =>
      deadline.within(
        context.route(settingsPath, refuseLate),
        "WEB_SETTINGS_GUARD"
      ),
    // 떼지 않는다: 되돌린 뒤에도 page가 닫힐 때까지 화면이 변경을 보낼 수 있다.
    "refusing late settings changes"
  );

  // 정리가 시작되면 아직 붙잡힌 요청은 보내지 않는다(첫 동기 단계, 붙잡은 route의 gate가 열리기 전에 읽는다).
  const closing = { started: false };
  owner.atClose(() => {
    closing.started = true;
  });

  const holdWrite = async (target: Page, url: string) => {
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
    owner.own(async (deadline) => {
      // callback을 기다리지 못해도 route는 뗀다. 둘은 서로 무관하다.
      const failures = await attemptEach([
        () =>
          deadline.within(
            held.running ?? Promise.resolve(),
            "WEB_ROUTE_DETACH"
          ),
        async () => {
          if (!target.isClosed())
            await deadline.within(
              target.unroute(url, handler),
              "WEB_ROUTE_DETACH"
            );
        },
      ]);
      if (failures.length > 0)
        throw combinedFailure(failures, `${url} route를 정리하지 못했다`);
    }, `the held ${url} PUT`);
    await target.route(url, handler);
    const arrived = async () => {
      await owner.wait(arrival.arrived, "WEB_ROUTE_ARRIVED");
      return present(held.request, `the ${url} PUT that arrived`);
    };
    const send = () => {
      decided.send = true;
      decision.open();
    };
    return {
      arrived,
      send: () => {
        if (!held.request)
          throw new SettingsWriteFailure({ code: "NOTHING_HELD", url });
        sent.add(held.request);
        send();
      },
      release: async () => {
        const write = await arrived();
        send();
        const response = await owner.wait(
          owner.observe(write.response(), `the response to the ${url} PUT`),
          "WEB_SETTINGS_WRITE_RESPONSE"
        );
        if (!response)
          throw new SettingsWriteFailure({ code: "HELD_WRITE_LOST", url });
        return response;
      },
    };
  };
  return { initial, holdWrite };
}

export const test = base.extend<{ sharedSettings: SharedSettings }>({
  // 되돌리기는 시험의 소유자가 한다: page보다 먼저 정리되므로 붙잡은 route를 끊는 동안 page가 열려 있다. `idleServer`에 기대므로
  // 서버를 비우는 일이 늘 먼저 맡겨져, 되돌리기까지 끝난 뒤에 돈다.
  sharedSettings: [
    async ({ page, owner, idleServer }, use) => {
      void idleServer;
      await use(await holdSharedSettings(owner, page, page.request));
    },
    { auto: true },
  ],
});
