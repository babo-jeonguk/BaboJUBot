import {
  continueAfterFailure,
  fieldsOf,
  orIfUnreadable,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";

export class EventStreamEnded extends Error {
  override readonly name = "EventStreamEnded";
  readonly code = "event_stream_ended";
  constructor(cause?: unknown) {
    super(
      "The OpenCode event stream ended before the run ended",
      cause === undefined ? undefined : { cause }
    );
  }
}

/** 읽다가 끊기면 끝난 흐름과 같은 원인(`EventStreamEnded`)으로 실패한다. */
async function* chunksOf(body: ReadableStream<Uint8Array>) {
  const iterator = body[Symbol.asyncIterator]();
  try {
    for (;;) {
      let next: IteratorResult<Uint8Array>;
      try {
        next = await iterator.next();
      } catch (cause) {
        throw new EventStreamEnded(cause);
      }
      if (next.done) return;
      yield next.value;
    }
  } finally {
    // 이미 끊긴 흐름은 닫기도 그 원인으로 거절한다. 받은 이벤트의 처리는 그것으로 바뀌지 않는다.
    await continueAfterFailure(
      async () => iterator.return?.(),
      (error) =>
        diagnostic(
          "warn",
          "opencode.event-stream-close-failed",
          "the OpenCode event stream was already broken when it was closed",
          { cause: error }
        )
    );
  }
}

/** 넘으면 그 이벤트를 버리고 다음 이벤트부터 읽는다. */
const maxEventLength = 64 * 1024 * 1024;

type OpenCodeEvent = Record<string, unknown>;

/** 흐름의 이벤트를 차례로 낸다. 읽을 수 없는 이벤트는 건너뛴다. */
async function* eventsOf(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<OpenCodeEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of chunksOf(body)) {
    buffer += decoder.decode(chunk, { stream: true });
    if (buffer.length > maxEventLength) buffer = "";
    let boundary: RegExpExecArray | null;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const block = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      const event = orIfUnreadable(() => fieldsOf(JSON.parse(data)), undefined);
      if (event) yield event;
    }
  }
}

/** 모델 목록을 다시 물을 까닭(목록이 바뀌었다는 알림, 시한 직전)을 센다. 묻기 전에 센 값으로 기다리면 묻는 동안 온 것도 놓치지 않는다. */
export class AskAgain {
  #count = 0;
  readonly #waiting = new Set<() => void>();
  get count() {
    return this.#count;
  }
  now() {
    this.#count += 1;
    for (const wake of [...this.#waiting]) wake();
  }
  /** `seen` 뒤로 까닭이 생기면 끝나고, `signal`이 끊기면 그 이유로 거절한다. */
  after(seen: number, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      if (this.#count > seen) return resolve();
      const settle = () => {
        this.#waiting.delete(wake);
        signal.removeEventListener("abort", stop);
      };
      const wake = () => {
        settle();
        resolve();
      };
      const stop = () => {
        settle();
        reject(signal.reason);
      };
      this.#waiting.add(wake);
      signal.addEventListener("abort", stop, { once: true });
    });
  }
}

/** OpenCode가 plugin 활성화를 마치거나 모델 목록을 바꾼 뒤 내는 이벤트. */
const catalogEvents = new Set<unknown>(["plugin.updated", "model.updated"]);

/**
 * 한 서버의 이벤트 흐름 하나. 목록이 바뀌었다는 알림은 `askAgain`에 세고, 실행이 `follow`로 건 처리에 모든 이벤트를 차례로 넘긴다.
 * 세션을 만들기 전의 이벤트에는 실행의 것이 없으므로 처리를 걸기 전의 것은 넘기지 않는다.
 */
export class EventFeed {
  /** 처리가 끝났다고 답하면 끝나고, 그 전에 흐름이 끝나면 `EventStreamEnded`로 거절한다. */
  readonly done: Promise<void>;
  /** 흐름이 실패하면 그 원인으로 끊긴다. */
  readonly failed: AbortSignal;
  #handle: ((event: OpenCodeEvent) => Promise<"more" | "done">) | undefined;
  constructor(body: ReadableStream<Uint8Array>, askAgain: AskAgain) {
    const failed = new AbortController();
    this.failed = failed.signal;
    this.done = this.#read(body, askAgain);
    // 아무도 따르지 않는 동안의 실패도 받는다. 원인은 `failed`가 나른다.
    this.done.catch((error: unknown) => failed.abort(error));
  }
  follow(handle: (event: OpenCodeEvent) => Promise<"more" | "done">) {
    this.#handle = handle;
    return this.done;
  }
  /** 그 뒤의 이벤트는 넘기지 않는다. 이미 넘긴 것의 처리는 `done`이 기다린다. */
  letGo() {
    this.#handle = undefined;
  }
  async #read(body: ReadableStream<Uint8Array>, askAgain: AskAgain) {
    for await (const event of eventsOf(body)) {
      if (catalogEvents.has(event.type)) askAgain.now();
      if ((await this.#handle?.(event)) === "done") return;
    }
    throw new EventStreamEnded();
  }
}
