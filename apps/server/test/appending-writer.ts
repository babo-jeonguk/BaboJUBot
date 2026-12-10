import { appendFile } from "node:fs/promises";
import type { testFolders } from "@babojubot/process/testing";
import type { Deadline } from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 덧붙이기를 멈추며 진행 중인 덧붙이기가 끝나기를 기다리는 단계. */
    APPEND_FINISH: true;
  }
}

type Append = (file: string, text: string) => Promise<void>;

/**
 * 파일에 계속 덧붙이는 writer. 덧붙이기는 한 번에 하나이며, 앞 덧붙이기가 끝난 뒤에 다음을 시작한다.
 * stop(deadline)은 새 덧붙이기를 막은 뒤 이미 시작한 덧붙이기가 끝날 때까지 그 기한 안에서 기다린다. 쓰기 실패는 writer를 멈추고 stop이
 * 알린다. 폴더 정리는 stop 뒤에 한다.
 * writer는 시험 자원의 소유자(owner)가 얻는다. 멈춤은 그 놓기만 쥐고, 부른 쪽은 멈춤 없는 표지(`{ file }`)를 받는다(소유자가 놓는 것의
 * 닫기를 돌려주지 않는다). 시험 중간에 멈추려면 본문이 `owner.end(writer)`를 부르고, 아니면 소유자의 정리가 그 놓기(멈춤)를 자기 기한
 * 안에서 기다린다. 시한 초과로 stop이 실패하면 끝나지 않은 쓰기는 아직 진행 중이다. 그 쓰기는 취소할 수 없어
 * (시한이 없어도 테스트 시한이 끊으면 같다) 뒤의 정리와 겹칠 수 있으므로, 이 실패는 정리 완료가 아니라 시험 실패로 다룬다.
 * 늦게 끝난 쓰기의 결과도 값으로 받으므로 처리되지 않은 거부로 새지 않는다.
 */
export function keepAppending(
  owner: Pick<ReturnType<typeof testFolders>, "acquire">,
  file: string,
  text: string,
  {
    append = appendFile as Append,
    releaseMs,
  }: { append?: Append; releaseMs?: number } = {}
) {
  // 멈춤은 얻는 순간 정하고 놓기만 부른다.
  let stop!: (deadline: Deadline) => Promise<void>;
  return owner.acquire(
    (): { readonly file: string } => {
      let stopped = false;
      let next: ReturnType<typeof setTimeout> | undefined;
      let finish!: (failure: { reason: unknown } | undefined) => void;
      // 덧붙이기가 모두 끝나면 풀린다. 실패는 거부가 아니라 값으로 담는다.
      const finished = new Promise<{ reason: unknown } | undefined>(
        (resolve) => {
          finish = resolve;
        }
      );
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
      stop = async (deadline) => {
        stopped = true;
        // 아직 시작하지 않은 다음 덧붙이기는 취소한다. 진행 중인 것이 있으면 그것이 끝나면서 finished를 푼다.
        clearTimeout(next);
        if (!writing) finish(undefined);
        // 소유자가 놓기마다 준 기한이 이 멈춤의 상한이다. 진행 중인 쓰기가 끝나기를 그 안에서 기다린다.
        const failure = await deadline.within(
          finished,
          `appends to ${file} to finish`,
          { code: "APPEND_FINISH" }
        );
        if (failure) throw failure.reason;
      };
      return { file };
    },
    (_writer, deadline) => stop(deadline),
    `appending to ${file}`,
    { releaseMs }
  );
}
