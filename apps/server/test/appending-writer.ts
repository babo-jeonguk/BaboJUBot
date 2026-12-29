import { present } from "@babojubot/contracts/testing";
import type { Acquiring, TieredOwner } from "@babojubot/process/test-cleanup";
import { appendFile } from "node:fs/promises";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 덧붙이기를 멈추며 진행 중인 덧붙이기가 끝나기를 기다리는 단계. */
    APPEND_FINISH: Record<string, never>;
  }
}

type Append = (file: string, text: string) => Promise<void>;
type Failed = { reason: unknown } | undefined;

/** 덧붙이기를 한 번에 하나씩 이어 간다. 멈추면(`stop`) 새 덧붙이기를 막고, 모든 덧붙이기가 끝나면 풀리는 값(실패는 값으로)을 준다. */
function appending(file: string, text: string, append: Append) {
  let stopped = false;
  let next: ReturnType<typeof setTimeout> | undefined;
  const { promise: finished, resolve: finish } =
    Promise.withResolvers<Failed>();
  let writing = false;
  const write = () => {
    writing = true;
    append(file, text).then(
      () => {
        writing = false;
        if (stopped) finish(undefined);
        else next = setTimeout(write, 1);
      },
      (reason: unknown) => {
        writing = false;
        stopped = true;
        finish({ reason });
      }
    );
  };
  next = setTimeout(write, 1);
  return {
    stop() {
      stopped = true;
      // 아직 시작하지 않은 다음 덧붙이기는 취소한다. 진행 중인 것이 있으면 그것이 끝나면서 finished를 푼다.
      clearTimeout(next);
      if (!writing) finish(undefined);
      return finished;
    },
  };
}

/**
 * 부른 쪽은 멈춤 없는 표지(`{ file }`)의 획득을 받고, 시험 중간에 멈추려면 `owner.end(writer)`를 부른다. 쓰기 실패는 멈춤이 알린다.
 * 멈춤은 놓기의 기본 상한 안에서 `APPEND_FINISH` 단계로 진행 중인 덧붙이기의 끝을 기다린다.
 */
export function keepAppending(
  owner: Pick<TieredOwner, "acquire" | "within">,
  file: string,
  text: string,
  { append = appendFile as Append }: { append?: Append } = {}
): Acquiring<{ readonly file: string }> {
  let running: ReturnType<typeof appending> | undefined;
  return owner.acquire(
    async (): Promise<{ readonly file: string }> => {
      running = appending(file, text, append);
      return { file };
    },
    async (_writer, deadline) => {
      const { stop } = present(running, `the appends to ${file}`);
      const failure = await deadline.within(stop(), "APPEND_FINISH", {
        what: `appends to ${file} to finish`,
      });
      if (failure) throw failure.reason;
    },
    `appending to ${file}`
  );
}
