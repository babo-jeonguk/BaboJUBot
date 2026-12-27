import {
  continueAfterFailure,
  failureCode,
  isThenable,
  type Synchronous,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";

/** 회차는 콜백의 작업을 기다리지 않으므로, 비동기 일은 콜백 안에서 따로 시작하고 그 실패를 스스로 다룬다. */
export class AsyncCallbackError extends TypeError {
  override name = "AsyncCallbackError";
  constructor(callback: "onError" | "onIdle") {
    super(
      `the rerun loop's ${callback} returned a promise; pass a synchronous function and start asynchronous work inside it with its own failure handling`
    );
  }
}

/**
 * 도는 동안 온 요청은 하나로 모아 그 회차가 끝난 뒤 한 번 더 돈다. 키마다 따로 도는 확인은 `RerunLoops`를 쓰며, 새 확인도 이 둘을 쓴다.
 * 첫 요청부터 재실행과 `onIdle`이 모두 끝날 때까지 `begin`으로 올린 등록 하나를 쥔다.
 * 회차의 실패는 `onError`에 넘기고 다음 요청을 받는다. 콜백이 던지거나 promise를 돌려주면 `onIdle`은 `onError`로, `onError`는 서버 로그로 보낸다.
 */
export class RerunLoop<E = void, I = void> {
  readonly #begin: () => () => void;
  readonly #check: () => Promise<void>;
  readonly #onError: (error: unknown) => unknown;
  readonly #onIdle: () => unknown;
  #running: Promise<void> | undefined;
  #end: (() => void) | undefined;
  #again = false;
  #closed = false;

  constructor(
    begin: () => () => void,
    check: () => Promise<void>,
    onError: (error: unknown) => Synchronous<E>,
    onIdle?: () => Synchronous<I>
  ) {
    this.#begin = begin;
    this.#check = check;
    this.#onError = onError;
    this.#onIdle = onIdle ?? (() => {});
  }

  /** 도는 중이면 끝난 뒤 한 번 더 돌게 한다. 닫힌 뒤에는 아무것도 하지 않는다. */
  request(): void {
    if (this.#closed) return;
    if (this.#running) {
      this.#again = true;
      return;
    }
    this.#end ??= this.#begin();
    // 확인을 부르기 전에 도는 중으로 표시한다. 확인이 첫 await 전에 같은 루프를 다시 요청해도 재실행으로 모인다.
    const pass = Promise.withResolvers<void>();
    this.#running = pass.promise;
    void this.#pass().then(() => {
      this.#running = undefined;
      if (this.#again) {
        this.#again = false;
        this.request();
      }
      if (!this.#running)
        continueAfterFailure(
          () => {
            const returned = this.#onIdle();
            if (isThenable(returned)) {
              this.#fail(new AsyncCallbackError("onIdle"));
              // 회차는 그 작업을 기다리지 않는다. 그 실패만 같은 보고로 넘겨 처리되지 않은 거절로 두지 않는다.
              void Promise.resolve(returned).then(undefined, (error: unknown) =>
                this.#fail(error)
              );
            }
          },
          (error) => this.#fail(error)
        );
      // `onIdle`이 이 루프를 다시 요청했으면 그 회차가 등록을 이어받는다.
      if (!this.#running) {
        this.#end?.();
        this.#end = undefined;
      }
      pass.resolve();
    });
  }

  async #pass(): Promise<void> {
    try {
      await this.#check();
    } catch (error) {
      this.#fail(error);
    }
  }

  #fail(error: unknown): void {
    continueAfterFailure(
      () => {
        const returned = this.#onError(error);
        if (isThenable(returned)) {
          diagnostic(
            "error",
            "rerun-loop.on-error-async",
            "onError returned a promise",
            {
              fields: { failure: failureCode(error) },
              cause: new AsyncCallbackError("onError"),
            }
          );
          // 그 작업의 실패도 서버 로그에 남긴다. 회차는 기다리지 않는다.
          void Promise.resolve(returned).then(undefined, (thrown: unknown) =>
            diagnostic(
              "error",
              "rerun-loop.on-error-promise-failed",
              "the promise onError returned failed",
              { cause: thrown }
            )
          );
        }
      },
      (thrown) =>
        diagnostic(
          "error",
          "rerun-loop.on-error-threw",
          "onError threw while handling a failure",
          { fields: { failure: failureCode(error) }, cause: thrown }
        )
    );
  }

  /** 이 호출 뒤에 시작한 회차가 끝날 때까지 기다린다. 그 재실행 뒤에 또 요청된 회차는 기다리지 않는다. */
  async runNow(): Promise<void> {
    if (this.#closed) return;
    if (this.#running) {
      this.#again = true;
      await this.#running; // 이 회차가 끝나며 재실행을 이미 시작했다.
    } else this.request();
    await this.#running;
  }

  /** 지금 도는 회차와 그 뒤로 이어지는 재실행까지 기다린다. */
  async settled(): Promise<void> {
    while (this.#running) await this.#running;
  }

  /** 아직 시작하지 않은 재실행은 돌지 않는다. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.settled();
  }
}

/** 쉬게 된 키는 잊으므로 들고 있는 것은 지금 도는 키뿐이다. `onIdle`은 키를 잊은 뒤 그 키로 부른다. */
export class RerunLoops<E = void, I = void> {
  readonly #begin: (key: string) => () => void;
  readonly #loops = new Map<string, RerunLoop>();
  readonly #check: (key: string) => Promise<void>;
  readonly #onError: (key: string, error: unknown) => unknown;
  readonly #onIdle: (key: string) => unknown;
  #closed = false;

  constructor(
    begin: (key: string) => () => void,
    check: (key: string) => Promise<void>,
    onError: (key: string, error: unknown) => Synchronous<E>,
    onIdle?: (key: string) => Synchronous<I>
  ) {
    this.#begin = begin;
    this.#check = check;
    this.#onError = onError;
    this.#onIdle = onIdle ?? (() => {});
  }

  request(key: string): void {
    if (this.#closed) return;
    let loop = this.#loops.get(key);
    if (!loop) {
      loop = new RerunLoop(
        () => this.#begin(key),
        () => this.#check(key),
        (error) => this.#onError(key, error),
        () => {
          this.#loops.delete(key);
          return this.#onIdle(key);
        }
      );
      this.#loops.set(key, loop);
    }
    loop.request();
  }

  /** 재실행을 기다리는 중도 포함한다. */
  busy(key: string): boolean {
    return this.#loops.has(key);
  }

  /** 기다리는 사이 그 키를 다시 요청해 새로 시작했으면 그것도 기다린다. */
  async settled(key: string): Promise<void> {
    // 기다린 루프가 아직 있으면 그것은 쉬고 있으므로 다시 기다리지 않는다. 그사이 새로 시작한 루프만 이어서 기다린다.
    let waited: RerunLoop | undefined;
    for (let loop; (loop = this.#loops.get(key)) && loop !== waited;) {
      await loop.settled();
      waited = loop;
    }
  }

  /** 기다리는 사이 시작한 키(다른 키의 회차가 요청한 것 포함)도 기다린다. */
  async settledAll(): Promise<void> {
    // settled와 같이, 기다린 루프는 다시 기다리지 않고 그사이 시작한 루프만 이어서 기다린다.
    const waited = new Set<RerunLoop>();
    for (;;) {
      const loops = [...this.#loops.values()].filter(
        (loop) => !waited.has(loop)
      );
      if (!loops.length) return;
      await Promise.all(loops.map((loop) => loop.settled()));
      for (const loop of loops) waited.add(loop);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#loops.values()].map((loop) => loop.close()));
  }
}
