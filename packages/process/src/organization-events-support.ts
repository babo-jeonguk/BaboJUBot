import {
  eventStreamPath,
  streamFrameSchema,
  type StreamFrame,
} from "@babojubot/contracts";
import { ownedUntil } from "./script-wait.ts";

type OrganizationStreamDetail =
  | { code: "CLOSED"; organizationId: string; closeCode: number }
  | { code: "TRANSPORT"; organizationId: string }
  | { code: "PROTOCOL"; organizationId: string };

function streamMessage(detail: OrganizationStreamDetail) {
  const stream = `조직 ${detail.organizationId}의 Event stream`;
  switch (detail.code) {
    case "CLOSED":
      return `${stream}이 기다리는 중에 닫혔다(${detail.closeCode})`;
    case "TRANSPORT":
      return `${stream}의 연결이 실패했다`;
    case "PROTOCOL":
      return `${stream}이 계약에 없는 frame을 보냈다`;
  }
}

/** 구독이 끊겨 상태가 바뀌어도 더는 알 수 없다. 다시 붙지 않는다. */
export class OrganizationStreamFailure extends Error {
  override readonly name = "OrganizationStreamFailure";
  readonly code: OrganizationStreamDetail["code"];
  readonly detail: OrganizationStreamDetail;
  constructor(detail: OrganizationStreamDetail, options?: ErrorOptions) {
    super(streamMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 조직의 상태가 `settled`가 되기를 기다려 그 값을 돌려준다. 구독이 성립한 뒤에 처음 읽고 그 조직의 Event가 올 때마다 다시 읽는다.
 * Event는 다시 읽을 때만 알린다. 자기 상한은 없고 `signal`이 멈추며, 도는 읽기와 연결의 끝까지 기다린다: `read`는 받은 신호나 자기 상한을
 * 따르고, 상대가 닫기에 답해야 끝난다. 답하지 않는 상대는 부른 쪽의 단계가 끝나지 않은 일로 알린다.
 */
export function readOnEvent<T, S extends T>(
  at: { server: string; organizationId: string },
  read: (signal: AbortSignal) => Promise<T>,
  settled: (value: T) => value is S,
  signal: AbortSignal
): Promise<S>;
export function readOnEvent<T>(
  at: { server: string; organizationId: string },
  read: (signal: AbortSignal) => Promise<T>,
  settled: (value: T) => boolean,
  signal: AbortSignal
): Promise<T>;
export async function readOnEvent<T>(
  { server, organizationId }: { server: string; organizationId: string },
  read: (signal: AbortSignal) => Promise<T>,
  settled: (value: T) => boolean,
  signal: AbortSignal
): Promise<T> {
  signal.throwIfAborted();
  const url = new URL(eventStreamPath, server);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("organizationId", organizationId);

  const broken = new AbortController();
  const stopped = AbortSignal.any([signal, broken.signal]);
  const fail = (code: "TRANSPORT" | "PROTOCOL", cause: unknown) =>
    broken.abort(
      new OrganizationStreamFailure({ code, organizationId }, { cause })
    );
  // `ready`도 하나로 센다: 첫 읽기도 다음 읽기처럼 앞의 것보다 새 알림을 기다린다. 그 전의 Event는 첫 읽기가 이미 담으므로 세지 않는다.
  let ready = false;
  let heard = 0;
  let wake = () => {};
  stopped.addEventListener("abort", () => wake(), { once: true });
  const hearing = async (after: number) => {
    while (heard === after && !stopped.aborted)
      await new Promise<void>((resolve) => (wake = resolve));
    stopped.throwIfAborted();
    return heard;
  };

  const socket = new WebSocket(url);
  const closed = new Promise<void>((resolve) => {
    socket.addEventListener("close", ({ code: closeCode }) => {
      resolve();
      broken.abort(
        new OrganizationStreamFailure({
          code: "CLOSED",
          organizationId,
          closeCode,
        })
      );
    });
  });
  // Node는 원인을 `error`에 싣지만 DOM의 형에는 그 칸이 없다.
  socket.addEventListener("error", (event) =>
    fail("TRANSPORT", "error" in event ? event.error : undefined)
  );
  socket.addEventListener("message", ({ data }) => {
    let frame: StreamFrame;
    try {
      frame = streamFrameSchema.parse(JSON.parse(String(data)));
    } catch (error) {
      return fail("PROTOCOL", error);
    }
    switch (frame.type) {
      case "settings_changed":
        return;
      case "event":
        if (!ready) return;
        break;
      case "ready":
        ready = true;
    }
    heard++;
    wake();
  });

  const reading = (async () => {
    for (let seen = 0; ;) {
      seen = await hearing(seen);
      const value = await ownedUntil((async () => read(stopped))(), stopped);
      if (settled(value)) return value;
    }
  })().finally(() => socket.close());
  await Promise.allSettled([reading, closed]);
  return reading;
}
