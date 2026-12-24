import type { Clock } from "@babojubot/process";
import {
  awaitedLater,
  endLimitMs,
  readOnEvent,
} from "@babojubot/process/test-cleanup";

/** 멈춘 뒤에도 서버가 구독의 닫기에 답하지 않았다. `cause`는 멈춤의 사유다. */
export class StreamLeftOpen extends Error {
  override readonly name = "StreamLeftOpen";
  readonly code = "STREAM_LEFT_OPEN";
  readonly organizationId: string;
  constructor(organizationId: string, options: ErrorOptions) {
    super(
      `조직 ${organizationId}의 Event stream이 닫히지 않은 채 남았다`,
      options
    );
    this.organizationId = organizationId;
  }
}

/**
 * 조직의 Event마다 읽어 `read`가 낸 첫 값을 돌려준다. 도구는 이 기다림이 끝나야 그 서버를 끄므로, 멈춘 뒤 닫기에 답하지 않는 서버는
 * `endLimitMs`까지만 기다린다.
 */
export async function organizationState<T>(
  at: { server: string; organizationId: string },
  read: (signal: AbortSignal) => Promise<T | undefined>,
  {
    signal,
    timers,
  }: { signal: AbortSignal; timers: Pick<Clock, "setTimeout" | "clearTimeout"> }
): Promise<T> {
  const left = Promise.withResolvers<never>();
  let timer: unknown;
  const stopped = () => {
    timer = timers.setTimeout(
      () =>
        left.reject(
          new StreamLeftOpen(at.organizationId, { cause: signal.reason })
        ),
      endLimitMs
    );
  };
  signal.throwIfAborted();
  signal.addEventListener("abort", stopped, { once: true });
  const reading = awaitedLater(
    readOnEvent(at, read, (value) => value !== undefined, signal)
  );
  try {
    // 끝난 조건이 `undefined`가 아님을 본다.
    return (await Promise.race([reading, left.promise])) as T;
  } finally {
    signal.removeEventListener("abort", stopped);
    timers.clearTimeout(timer);
  }
}
