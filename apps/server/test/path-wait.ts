import type { ChildProcess } from "node:child_process";
import { realClock } from "@babojubot/process";
import { pollFor } from "@babojubot/process/test-cleanup";
import { entryState, stageTierMs } from "@babojubot/process/test-support";

type PathWaitDetail =
  | {
      code: "SERVER_ENDED";
      target: string;
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stderr: string;
    }
  | { code: "NOT_APPEARED"; target: string; ms: number; stderr: string };

function pathWaitMessage(detail: PathWaitDetail) {
  switch (detail.code) {
    case "SERVER_ENDED":
      return `server ended before ${detail.target} appeared (code ${detail.exitCode}, signal ${detail.signal}): ${detail.stderr}`;
    case "NOT_APPEARED":
      return `${detail.target} did not appear in ${detail.ms}ms: ${detail.stderr}`;
  }
}

/** `waitForPath`의 실패. 어느 쪽이든 그때까지의 서버 stderr를 싣는다. */
class PathWaitFailure extends Error {
  override readonly name = "PathWaitFailure";
  readonly code: PathWaitDetail["code"];
  readonly detail: PathWaitDetail;
  constructor(detail: PathWaitDetail) {
    super(pathWaitMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

type WatchedServer = Pick<ChildProcess, "exitCode" | "signalCode"> & {
  stderrText: () => string;
};

/** 폴더가 생기는 데는 사건이 없어 다시 본다. 제품 시작(불러오기·initdb)의 일이라 그 티어 값까지 보고, 서버가 먼저 끝나면 바로 실패한다. */
export async function waitForPath(child: WatchedServer, target: string) {
  const ms = stageTierMs.boot;
  await pollFor(
    () => {
      if (entryState(target) === "present") return true;
      if (child.exitCode !== null || child.signalCode !== null)
        throw new PathWaitFailure({
          code: "SERVER_ENDED",
          target,
          exitCode: child.exitCode,
          signal: child.signalCode,
          stderr: child.stderrText(),
        });
      return undefined;
    },
    {
      timers: realClock,
      intervalMs: 10,
      timeoutMs: ms,
      expired: () =>
        new PathWaitFailure({
          code: "NOT_APPEARED",
          target,
          ms,
          stderr: child.stderrText(),
        }),
    }
  );
}
