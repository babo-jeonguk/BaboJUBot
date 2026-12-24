import { realClock, type Clock } from "@babojubot/process";
import { startProcess } from "./start-process.ts";
import { usersEnded } from "./users-ended.ts";
import { record } from "./record.ts";

// 이 연결은 결과를 모르는 요청을 다시 보내거나 새 세션을 고르지 않는다. 그런 판단과 시한은 부르는 쪽이 정한다.

export class ProtocolRejection extends Error {
  override readonly name = "ProtocolRejection";
  constructor() {
    super("Protocol request rejected");
  }
}
/** 거절도 성공도 아니다. 연결은 그대로이며 닫을지는 부르는 쪽이 정한다. */
export class ProtocolTimeout extends Error {
  override readonly name = "ProtocolTimeout";
  constructor() {
    super("Protocol response timed out");
  }
}
export class ProtocolClosed extends Error {
  override readonly name = "ProtocolClosed";
  constructor() {
    super("Protocol closed");
  }
}

export type RequestOptions = {
  /** 0 이하면 보내지 않고 시간 초과로 끝낸다. 전체 시한을 이어 쓰려면 남은 시간을 넘긴다. */
  timeoutMs: number;
};

export function openCodexConnection(
  options: Omit<Parameters<typeof startProcess>[0], "onFrame"> & {
    /** 프레임 처리 순서 안에서 부르므로 다음 요청을 기다리지 말고 곧 돌아와야 한다. */
    onNotification?: (frame: Record<string, unknown>) => void;
    /** 프로세스 정리 타이머에는 넘기지 않는다. */
    clock?: Clock;
  }
) {
  const { onNotification, clock = realClock, ...launch } = options;
  const pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
      timer: unknown;
    }
  >();
  let sequence = 0,
    closed = false;
  const settle = (
    id: number,
    outcome: { result: Record<string, unknown> } | { error: Error }
  ) => {
    const waiter = pending.get(id);
    if (!waiter) return;
    pending.delete(id);
    clock.clearTimeout(waiter.timer);
    if ("error" in outcome) waiter.reject(outcome.error);
    else waiter.resolve(outcome.result);
  };
  const markClosed = () => {
    closed = true;
    for (const id of [...pending.keys()])
      settle(id, { error: new ProtocolClosed() });
  };
  const child = startProcess({
    ...launch,
    // 응답은 나눠 주기만 하고 곧 돌아온다. 다음 요청은 이 순서 밖에서 기다린다(교착 방지).
    onFrame: async (raw) => {
      const frame = record(raw);
      if (frame.method === undefined) {
        if (typeof frame.id === "number")
          settle(
            frame.id,
            frame.error
              ? { error: new ProtocolRejection() }
              : { result: record(frame.result) }
          );
        return;
      }
      // ID가 있는 서버 요청은 응답으로 오인하지도, 알림으로 넘기지도 않는다.
      if (frame.id === undefined) onNotification?.(frame);
    },
  });
  // 정리 완료(`done`)를 기다리지 않고 대기를 바로 끝낸다.
  void child.exited.then(markClosed);
  void child.inputFailed.then(markClosed);
  const request = (
    method: string,
    params: unknown,
    { timeoutMs }: RequestOptions
  ) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      if (closed) return reject(new ProtocolClosed());
      if (!(timeoutMs > 0)) return reject(new ProtocolTimeout());
      const id = ++sequence;
      // 보내기 전에 등록한다. 응답이 아무리 빨라도 짝을 잃지 않는다.
      pending.set(id, {
        resolve,
        reject,
        timer: clock.setTimeout(
          () => settle(id, { error: new ProtocolTimeout() }),
          timeoutMs
        ),
      });
      let sent: boolean;
      try {
        sent = child.write({ id, method, params });
      } catch (error) {
        // 보내지 못한 요청(직렬화할 수 없는 값 등)은 프로그램에 닿지 않았다. 연결은 그대로 두고 그 원인으로 이 요청만 실패시킨다.
        settle(id, {
          error:
            error instanceof Error
              ? error
              : new Error("the request could not be written", { cause: error }),
        });
        return;
      }
      if (!sent) {
        settle(id, { error: new ProtocolClosed() });
        close();
      }
    });
  /** 보낸 뒤 곧 연결을 닫을 때 쓴다. */
  const send = (method: string, params: unknown) => {
    if (!closed) child.write({ id: ++sequence, method, params });
  };
  const notify = (method: string, params?: unknown) =>
    !closed &&
    child.write(params === undefined ? { method } : { method, params });
  const close = () => {
    markClosed();
    child.end();
  };
  return {
    request,
    send,
    notify,
    async initialize(options: RequestOptions) {
      const result = await request(
        "initialize",
        { clientInfo: { name: "babojubot", version: "0.0.0" } },
        options
      );
      if (!notify("initialized")) throw new ProtocolClosed();
      return result;
    },
    close,
    get closed() {
      return closed;
    },
    done: child.done,
    /** 실행 시도가 설비를 더 쓰지 않게 된 때(`usersEnded`). */
    usersEnded: usersEnded(child),
  };
}
