import {
  attemptEach,
  combinedFailure,
  eventStreamPath,
  settled,
  streamFrameSchema,
} from "@babojubot/contracts";
import {
  awaitedLater,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { StageTimeout } from "@babojubot/process/test-support";
import { test, type Page, type WebSocket } from "@playwright/test";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 화면을 열고 Event stream 구독이 성립하기까지. */
    WEB_LIVE_READY: Record<string, never>;
    /** 붙잡은 Event stream에 그 조직의 다음 Event가 오기까지. */
    WEB_LIVE_EVENT: Record<string, never>;
  }
}

export function isReadyFrame(payload: string | Buffer) {
  try {
    const frame = streamFrameSchema.safeParse(JSON.parse(String(payload)));
    return frame.success && frame.data.type === "ready";
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/**
 * 구독이 성립한 뒤의 변화는 새로고침 없이 Event로 화면에 닿는다.
 * `routeWebSocket`으로 가로챈 page에는 쓰지 않는다: 그때 보이는 socket은 route와 서버 사이의 연결이라, route가 화면에 무엇을 넘겼는지와 다르다.
 */
export async function openWithLiveEvents(
  owner: Pick<TieredOwner, "observe" | "wait">,
  page: Page,
  path: string
) {
  await test.step(
    `${path} 화면을 열고 Event stream 구독 성립을 기다린다`,
    async () => {
      // 화면이 socket을 열기 전에 listener를 등록해야 ready frame을 놓치지 않는다.
      const ready = eventStreamReady(owner, page, path);
      const opened = awaitedLater(page.goto(path));
      await settled(Promise.all([ready.done, opened]));
      ready.dispose();
      // 구독이 먼저 실패해도 화면 열기를 남기고 나가지 않는다. 그 끝은 이동의 시한이 정한다.
      const failures = await attemptEach([() => ready.done, () => opened]);
      if (failures.length > 0)
        throw combinedFailure(failures, `${path} 화면을 열지 못했다`);
    },
    { box: true }
  );
}

/** 이 화면에는 Event가 닿지 않는다. 연 뒤에 다시 부르는 조회는 모두 이 화면이 스스로 한 일 때문이다. 화면을 열기 전에 부른다. */
export const cutOffFromEvents = (page: Page) =>
  page.routeWebSocket(/\/api\/events/, () => {});

/** 화면(`path`)의 Event stream이 ready frame을 내기 전에 그 기다림이 실패했다. */
export type LiveEventsFailureDetail =
  | { code: "NO_READY"; path: string; ms: number }
  /** `error`는 Playwright가 `socketerror`로 준 글이다. */
  | { code: "SOCKET_ERROR"; path: string; error: string }
  | { code: "CLOSED"; path: string }
  | { code: "PAGE_CLOSED"; path: string };

function liveEventsReason(detail: LiveEventsFailureDetail) {
  switch (detail.code) {
    case "NO_READY":
      return `화면을 열기 시작한 뒤 ${detail.ms}ms 안에 ready frame을 받지 못했다`;
    case "SOCKET_ERROR":
      return `ready frame을 받기 전에 오류가 났다(${detail.error})`;
    case "CLOSED":
      return "ready frame을 받기 전에 닫혔다";
    case "PAGE_CLOSED":
      return "ready frame을 받기 전에 page가 닫혔다";
  }
}

export class LiveEventsFailure extends Error {
  override readonly name = "LiveEventsFailure";
  readonly code: LiveEventsFailureDetail["code"];
  readonly detail: LiveEventsFailureDetail;
  constructor(detail: LiveEventsFailureDetail, options?: ErrorOptions) {
    super(
      `${detail.path} 화면의 Event stream(${eventStreamPath}): ${liveEventsReason(detail)}`,
      options
    );
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 시한은 listener를 등록할 때(화면을 열기 전) 재기 시작한다. 소켓 오류·닫힘·page 닫힘은 시한을 기다리지 않고 곧바로 실패한다.
 * `dispose`는 부른 쪽이 `done`을 더 기다리지 않을 때 부른다. 듣기를 떼고, 화면 열기가 먼저 실패해 아직 끝나지 않은 기다림은 실패 없이 끝낸다.
 */
function eventStreamReady(
  owner: Pick<TieredOwner, "observe" | "wait">,
  page: Page,
  path: string
) {
  const sockets = new Set<WebSocket>();
  let dispose = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    const fail = (detail: LiveEventsFailureDetail) =>
      settle(new LiveEventsFailure(detail));
    const onFrame = ({ payload }: { payload: string | Buffer }) => {
      if (isReadyFrame(payload)) settle();
    };
    const onSocketError = (error: string) =>
      fail({ code: "SOCKET_ERROR", path, error });
    const onSocketClose = () => fail({ code: "CLOSED", path });
    const onPageClose = () => fail({ code: "PAGE_CLOSED", path });
    const onSocket = (ws: WebSocket) => {
      if (new URL(ws.url()).pathname !== eventStreamPath) return;
      sockets.add(ws);
      ws.on("framereceived", onFrame);
      ws.on("socketerror", onSocketError);
      ws.on("close", onSocketClose);
    };
    const detach = () => {
      page.off("websocket", onSocket);
      page.off("close", onPageClose);
      for (const ws of sockets) {
        ws.off("framereceived", onFrame);
        ws.off("socketerror", onSocketError);
        ws.off("close", onSocketClose);
      }
      sockets.clear();
    };
    function settle(error?: Error) {
      detach();
      if (error) reject(error);
      else resolve();
    }
    dispose = () => settle();
    page.on("websocket", onSocket);
    page.on("close", onPageClose);
  });
  const done = owner
    .wait(
      owner.observe(ready, `the ready frame of the event stream of ${path}`),
      "WEB_LIVE_READY"
    )
    .catch((failure: unknown) => {
      // 본문 기한의 실패는 이 단계의 시한이 아니라 그대로 낸다.
      if (
        !(failure instanceof StageTimeout) ||
        failure.stage !== "WEB_LIVE_READY"
      )
        throw failure;
      throw new LiveEventsFailure(
        { code: "NO_READY", path, ms: failure.ms },
        { cause: failure }
      );
    });
  return { done, dispose: () => dispose() };
}
