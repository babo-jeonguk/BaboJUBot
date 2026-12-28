import {
  providerReadinessCheckSchema,
  settled,
  type ProviderConnection,
  type ProviderReadinessCheck,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import type { LateWork } from "@babojubot/process";
import type { EventHub } from "./event-hub.ts";

export const readinessCheckTimeoutMs = 30_000;

/** 같은 연결의 확인이 겹치면 마지막에 시작한 확인의 결과만 저장한다. 연결별 저장은 하나씩 하므로 늦게 끝난 옛 확인이 새 결과를 덮지 않는다. */
export class ReadinessMonitor {
  readonly #save: (
    provider: string,
    check: ProviderReadinessCheck,
    checkedAt: Date
  ) => Promise<unknown>;
  readonly #connections: ReadonlyMap<string, ProviderConnection>;
  readonly #hub: Pick<EventHub, "publishSettingsChanged">;
  readonly #now: () => Date;
  readonly #timeoutMs: number;
  readonly #before:
    | ((
        connection: ProviderConnection,
        signal: AbortSignal
      ) => Promise<ProviderReadinessCheck | null>)
    | undefined;
  readonly #lateWork: LateWork;
  readonly #latest = new Map<string, number>();
  /** 마지막에 시작한 확인이 끝나면 확인 중이 아니다. */
  readonly #settled = new Map<string, number>();
  readonly #pending = new Set<Promise<void>>();
  /** 차례에는 `settled`로 바꾼 저장을 둬 한 번의 저장 실패가 뒤 확인의 차례를 막지 않는다(실패는 그 확인이 남긴다). */
  readonly #saving = new Map<string, Promise<void>>();
  readonly #closing = new AbortController();
  /** 이 감시를 닫거나 서버의 닫기가 시작되면 멈춘다. 그 뒤에는 새로 확인하지도 저장하지도 않는다. */
  readonly #stop: AbortSignal;
  #seq = 0;

  constructor(options: {
    save: (
      provider: string,
      check: ProviderReadinessCheck,
      checkedAt: Date
    ) => Promise<unknown>;
    connections: readonly ProviderConnection[];
    /** 확인 중 표시는 저장과 상관없이 바뀌므로 commit 뒤 할 일을 거치지 않는다. */
    hub: Pick<EventHub, "publishSettingsChanged">;
    now: () => Date;
    /** 넘으면 `unknown`·`check_timeout`이다. 격리 안전 확인은 이 시간에 넣지 않는다. */
    timeoutMs?: number;
    /** 결과를 먼저 정하고 떠난 확인도 여기 올라 있다. */
    lateWork: LateWork;
    /** 격리를 켰는데 안전 확인을 통과하지 못했으면 준비안됨, 아니면 `null`이다. `signal` 뒤에는 새 단계를 시작하지 않는다. */
    before?: (
      connection: ProviderConnection,
      signal: AbortSignal
    ) => Promise<ProviderReadinessCheck | null>;
  }) {
    this.#save = options.save;
    this.#connections = new Map(options.connections.map((c) => [c.id, c]));
    this.#hub = options.hub;
    this.#now = options.now;
    this.#timeoutMs = options.timeoutMs ?? readinessCheckTimeoutMs;
    this.#before = options.before;
    this.#lateWork = options.lateWork;
    this.#stop = AbortSignal.any([
      this.#closing.signal,
      options.lateWork.signal,
    ]);
  }

  /** 마지막에 시작한 확인만 보며, 그보다 먼저 시작해 남은 확인은 보지 않는다(그 결과는 저장하지 않는다). */
  checking(provider: string): boolean {
    const latest = this.#latest.get(provider);
    return latest !== undefined && this.#settled.get(provider) !== latest;
  }

  /** 기다리지 않으며 실패는 남기기만 한다. */
  checkAll(): void {
    for (const id of this.#connections.keys()) void this.check(id);
  }

  /** 던지지 않는다. 각 저장은 자기 차례에 다시 마지막에 시작한 확인인지 보므로 순서는 시각이 아니라 확인 번호가 정한다. */
  check(provider: string): Promise<void> {
    const connection = this.#connections.get(provider);
    if (!connection || this.#stop.aborted) return Promise.resolve();
    const seq = ++this.#seq;
    this.#latest.set(provider, seq);
    this.#hub.publishSettingsChanged();
    const startedAt = this.#now();
    const task = (async () => {
      try {
        const result = await this.#run(connection);
        const previous = this.#saving.get(provider) ?? Promise.resolve();
        const saving = previous.then(async () => {
          if (this.#latest.get(provider) !== seq || this.#stop.aborted) return;
          await this.#save(provider, result, startedAt);
        });
        this.#saving.set(provider, settled(saving));
        await saving;
      } catch (error) {
        diagnostic(
          "error",
          "providers.readiness-save-failed",
          "a readiness was not saved",
          { fields: { connectionId: provider }, cause: error }
        );
      } finally {
        // 저장한(또는 저장하지 못한) 마지막 확인만 확인 중을 끝낸다. 옛 확인이 끝난 것은 화면에 바뀔 것이 없다.
        if (this.#latest.get(provider) === seq) {
          this.#settled.set(provider, seq);
          if (!this.#stop.aborted) this.#hub.publishSettingsChanged();
        }
      }
    })();
    this.#pending.add(task);
    void task.finally(() => this.#pending.delete(task));
    return task;
  }

  async close(): Promise<void> {
    this.#closing.abort();
    await Promise.all(this.#pending);
  }

  /** 오류 원문은 남기지 않는다. */
  async #run(connection: ProviderConnection): Promise<ProviderReadinessCheck> {
    const controller = new AbortController();
    const stopped = Promise.withResolvers<"stopped">();
    const stop = () => {
      stopped.resolve("stopped");
      controller.abort();
    };
    this.#stop.addEventListener("abort", stop, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** 끄는 중이면 확인을 기다리지 않는다(그 결과는 저장하지 않는다). 떠난 확인은 남은 일의 장부가 본다. */
    const leave = (work: Promise<unknown>) => {
      reportLateFailure(connection.id, work, controller.signal);
      return { status: "unknown", reason: "check_failed" } as const;
    };
    try {
      // 격리 안전 확인은 자기 시한 안에 결과를 정한다. 연결의 확인 시한은 그 뒤의 연결 확인에만 쓴다.
      const safety = this.#lateWork.run(
        "readiness check",
        async () => this.#before?.(connection, controller.signal) ?? null
      );
      const before = await Promise.race([safety, stopped.promise]);
      if (before === "stopped" || controller.signal.aborted)
        return leave(safety);
      let raw = before;
      if (raw === null) {
        const checking = this.#lateWork.run("readiness check", () =>
          connection.adapter.checkReadiness(controller.signal)
        );
        const checked = await Promise.race([
          checking,
          stopped.promise,
          new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => {
              resolve("timeout");
              controller.abort();
            }, this.#timeoutMs);
          }),
        ]);
        if (checked === "stopped") return leave(checking);
        if (checked === "timeout") {
          reportLateFailure(connection.id, checking, controller.signal);
          return { status: "unknown", reason: "check_timeout" };
        }
        raw = checked;
      }
      const parsed = providerReadinessCheckSchema.safeParse(raw);
      if (parsed.success) return parsed.data;
      diagnostic(
        "error",
        "providers.readiness-invalid",
        "a connection returned an invalid readiness",
        { fields: { connectionId: connection.id }, cause: parsed.error }
      );
      return { status: "unknown", reason: "check_failed" };
    } catch (error) {
      diagnostic(
        "error",
        "providers.readiness-check-failed",
        "a readiness check failed",
        { fields: { connectionId: connection.id }, cause: error }
      );
      return { status: "unknown", reason: "check_failed" };
    } finally {
      clearTimeout(timer);
      this.#stop.removeEventListener("abort", stop);
    }
  }
}

/** 결과를 이미 정한 확인은 기다리지 않는다. 그 뒤의 실패만 한 줄로 남기며, 멈춘 까닭(`stop`) 그대로인 거절은 실패가 아니다. */
function reportLateFailure(
  connectionId: string,
  work: Promise<unknown>,
  stop: AbortSignal
): void {
  void work.catch((error: unknown) => {
    if (stop.aborted && error === stop.reason) return;
    diagnostic(
      "warn",
      "providers.readiness-failed-late",
      "a readiness check failed after its result was decided",
      { fields: { connectionId }, cause: error }
    );
  });
}
