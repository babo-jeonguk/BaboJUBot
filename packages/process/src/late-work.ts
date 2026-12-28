import { realClock, type Clock } from "./clock.ts";

/** 닫기가 남은 일을 기다리는 시간의 상한. */
export const lateWorkLimitMs = 5_000;

/** 상한까지 끝나지 않은 일의 종류와 수. */
export type WorkLeft = { kind: string; count: number };

/** 부른 쪽이 결과나 실패를 먼저 정하고 끝을 기다리지 않는 일의 장부. 그 끝은 닫기가 한 번, 상한까지만 기다린다. */
export type LateWork = {
  /** 닫기를 시작하면 울린다. 남은 일은 새 단계를 시작하지 않고 쉼에서 깬다. */
  readonly signal: AbortSignal;
  /** 일을 시작해 그 결과를 그대로 돌려준다. 실제로 끝날 때 장부에서 빠지며, 닫기를 시작한 뒤에도 받는다. */
  run<T>(kind: string, work: () => Promise<T>): Promise<T>;
  /** 상한은 처음 부른 때부터 센다. */
  beginClose(): void;
  /** 남은 일이 없거나 상한이 지날 때까지. 빈 목록이면 모두 끝났다. */
  ended(): Promise<WorkLeft[]>;
};

export function createLateWork({
  limitMs = lateWorkLimitMs,
  clock = realClock,
}: { limitMs?: number; clock?: Clock } = {}): LateWork {
  const running = new Map<symbol, string>();
  const closing = new AbortController();
  let changed = Promise.withResolvers<void>();
  let over = false;
  let limit: unknown;
  const beginClose = () => {
    if (closing.signal.aborted) return;
    // 프로세스를 붙든다: 남은 일이 손잡이 없이 멈춰도 `ended`가 답하기 전에 프로세스가 끝나지 않는다.
    limit = clock.setTimeout(() => {
      over = true;
      changed.resolve();
    }, limitMs);
    closing.abort();
  };
  return {
    signal: closing.signal,
    run(kind, work) {
      const result = work();
      const id = Symbol(kind);
      running.set(id, kind);
      const end = () => {
        running.delete(id);
        changed.resolve();
      };
      void result.then(end, end);
      return result;
    },
    beginClose,
    async ended() {
      beginClose();
      while (running.size > 0 && !over) {
        changed = Promise.withResolvers();
        await changed.promise;
      }
      clock.clearTimeout(limit);
      const left = new Map<string, number>();
      for (const kind of running.values())
        left.set(kind, (left.get(kind) ?? 0) + 1);
      return [...left].map(([kind, count]) => ({ kind, count }));
    },
  };
}
