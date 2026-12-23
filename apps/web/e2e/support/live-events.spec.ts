import type { Page } from "@playwright/test";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import {
  manualClock,
  stageTierMs,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import { detailOf, expect } from "./failure-of.ts";
import {
  isReadyFrame,
  LiveEventsFailure,
  openWithLiveEvents,
} from "./live-events.ts";
import { test } from "./owner.ts";

/** helper가 page에 남긴 listener 수. Playwright `Page`는 EventEmitter지만 타입에 `listenerCount`를 드러내지 않는다. */
const listeners = (page: Page) => {
  const emitter = page as Page & { listenerCount(event: string): number };
  return emitter.listenerCount("websocket") + emitter.listenerCount("close");
};

test("ready is the frame's type, not a substring of its payload", () => {
  expect(isReadyFrame(JSON.stringify({ type: "ready" }))).toBe(true);
  expect(isReadyFrame('{"type":"event","event":{"note":"\\"ready\\""}}')).toBe(
    false
  );
  expect(isReadyFrame('"ready"')).toBe(false);
  expect(isReadyFrame("not json")).toBe(false);
});

test("opening the same page again and again leaves no listener behind", async ({
  page,
  owner,
}) => {
  const before = listeners(page);
  for (const path of ["/", "/inbox", "/"])
    await openWithLiveEvents(owner, page, path);
  expect(listeners(page)).toBe(before);
});

test("a page whose stream never sends ready fails within the deadline, naming what it waited for", async ({
  page,
  owner,
}) => {
  await page.addInitScript(() => {
    // 연결을 시작하지 않는 대역. 화면이 쓰는 생성자와 close만 둔다.
    window.WebSocket = class {
      constructor(_url: string | URL, _protocols?: string | string[]) {}
      close() {}
    } as typeof WebSocket;
  });
  const before = listeners(page);
  // 실패의 `ms`는 실패를 낸 시한이다. 걸린 시간은 재지 않는다(CODING_STANDARDS.md#시간).
  const clock = manualClock();
  const rounds = testedRoundsOn(owner, clock, "process");
  const opened = awaitedLater(openWithLiveEvents(rounds.owner, page, "/"));
  // 기다림은 화면을 열기 전에 시작하므로, 화면이 열렸으면 그 시한이 이미 걸려 있다.
  await page.waitForURL("/");
  clock.advance(stageTierMs.step);
  await expect(opened).rejects.toBeFailureOf(LiveEventsFailure, {
    detail: { code: "NO_READY", path: "/", ms: stageTierMs.step },
  });
  expect(listeners(page)).toBe(before);
});

test("a stream the server refuses fails at once as a socket error on its path", async ({
  page,
  owner,
}) => {
  // 없는 조직의 구독을 요청하게 해 실제 서버가 연결을 거부(404)한다.
  await page.addInitScript(() => {
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        const refused = new URL(url);
        refused.searchParams.set(
          "organizationId",
          "00000000-0000-0000-0000-000000000000"
        );
        super(refused, protocols);
      }
    };
  });
  const before = listeners(page);
  // 시한까지 기다렸다면 `NO_READY`로 실패한다. `SOCKET_ERROR`로 실패했다는 것이 오류에서 바로 멈췄다는 뜻이다. 걸린 시간은
  // 재지 않는다(CODING_STANDARDS.md#시간).
  const refused = await openWithLiveEvents(owner, page, "/").then(
    () => undefined,
    (error: unknown) => error
  );
  // 소켓 오류는 Playwright(브라우저)가 준 글뿐이라 견주지 않는다.
  const { error: _error, ...refusedDetail } = detailOf(
    refused,
    LiveEventsFailure,
    "SOCKET_ERROR"
  );
  expect(refusedDetail).toEqual({ code: "SOCKET_ERROR", path: "/" });
  expect(listeners(page)).toBe(before);
});
