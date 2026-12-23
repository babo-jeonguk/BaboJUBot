import {
  isTieredCall,
  type Acquiring,
  type ResourceOwner,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { appendFile } from "node:fs/promises";
import type { Deadline } from "@babojubot/process/test-support";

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
  let finish!: (failure: Failed) => void;
  const finished = new Promise<Failed>((resolve) => {
    finish = resolve;
  });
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
 * 부른 쪽은 멈춤 없는 표지(`{ file }`)를 받고, 시험 중간에 멈추려면 `owner.end(writer)`를 부른다. 쓰기 실패는 멈춤이 알린다.
 * 시한 초과로 멈춤이 실패하면 끝나지 않은 쓰기는 취소할 수 없어 뒤 정리와 겹칠 수 있으므로 정리 완료가 아니라 시험 실패로 다룬다.
 * @untiered
 */
export function keepAppending(
  owner: Pick<ResourceOwner, "acquire">,
  file: string,
  text: string,
  options?: { append?: Append; releaseMs?: number }
): { readonly file: string };
/** 티어 소유자: 멈춤은 놓기의 기본 상한 안에서 `APPEND_FINISH` 단계로 진행 중인 덧붙이기의 끝을 기다린다. */
export function keepAppending(
  owner: Pick<TieredOwner, "acquire" | "within">,
  file: string,
  text: string,
  options?: { append?: Append }
): Acquiring<{ readonly file: string }>;
export function keepAppending(
  owner:
    Pick<ResourceOwner, "acquire"> | Pick<TieredOwner, "acquire" | "within">,
  file: string,
  text: string,
  {
    append = appendFile as Append,
    releaseMs,
  }: { append?: Append; releaseMs?: number } = {}
): { readonly file: string } | Acquiring<{ readonly file: string }> {
  const what = `appending to ${file}`;
  const waited = `appends to ${file} to finish`;
  if (isTieredCall([owner] as const)) {
    const tiered = owner as Pick<TieredOwner, "acquire" | "within">;
    let running!: ReturnType<typeof appending>;
    return tiered.acquire(
      async (): Promise<{ readonly file: string }> => {
        running = appending(file, text, append);
        return { file };
      },
      async (_writer, deadline) => {
        const failure = await deadline.within(running.stop(), "APPEND_FINISH", {
          what: waited,
        });
        if (failure) throw failure.reason;
      },
      what
    );
  }
  // 멈춤은 얻는 순간 정하고 놓기만 부른다.
  let stop!: (deadline: Deadline) => Promise<void>;
  return (owner as Pick<ResourceOwner, "acquire">).acquire(
    (): { readonly file: string } => {
      const running = appending(file, text, append);
      stop = async (deadline) => {
        // 소유자가 놓기마다 준 기한이 이 멈춤의 상한이다. 진행 중인 쓰기가 끝나기를 그 안에서 기다린다.
        const failure = await deadline.within(running.stop(), waited, {
          code: "APPEND_FINISH",
        });
        if (failure) throw failure.reason;
      };
      return { file };
    },
    (_writer, deadline) => stop(deadline),
    what,
    { releaseMs }
  );
}
