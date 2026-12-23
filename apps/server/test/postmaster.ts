import { readFileSync } from "node:fs";
import { hasErrorCode } from "@babojubot/contracts";
import type { Clock } from "@babojubot/process";
import { pollFor } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";

/** 서버 자식 프로세스에서 Postgres 준비를 기다리는 데 필요한 관찰만 모은다. */
export type ObservedChild = {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stderrText: () => string;
};

type PostmasterWaitDetail =
  | {
      code: "SERVER_ENDED";
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stderr: string;
    }
  | { code: "PID_UNREADABLE"; file: string }
  | { code: "NOT_READY"; ms: number; stderr: string };

/** 읽기 실패의 OS code와 글. 원인이 오류가 아니면 그 값의 글이다. */
function readFailureText(cause: unknown) {
  if (!(cause instanceof Error)) return String(cause);
  return `(${"code" in cause ? String(cause.code) : undefined}): ${cause.message}`;
}

function postmasterWaitMessage(detail: PostmasterWaitDetail, cause: unknown) {
  switch (detail.code) {
    case "SERVER_ENDED":
      return `server ended before Postgres started (code ${detail.exitCode}, signal ${detail.signal}): ${detail.stderr}`;
    case "PID_UNREADABLE":
      return `could not read ${detail.file} while waiting for Postgres ${readFailureText(cause)}`;
    case "NOT_READY":
      return `Postgres did not start in ${detail.ms}ms: ${detail.stderr}`;
  }
}

/** Postgres 준비 기다림(`waitForPostmaster`)이 준비를 보지 못했다: 서버가 먼저 끝났거나, pid 파일을 읽지 못했거나(원인 `cause`는 그 읽기 오류), 상한까지 준비되지 않았다. */
export class PostmasterWaitFailure extends Error {
  override readonly name = "PostmasterWaitFailure";
  readonly code: PostmasterWaitDetail["code"];
  readonly detail: PostmasterWaitDetail;
  constructor(detail: PostmasterWaitDetail, options?: ErrorOptions) {
    super(postmasterWaitMessage(detail, options?.cause), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 서버가 띄운 Postgres가 pid 파일에 번호를 쓸 때까지 `clock`으로 재며 다시 본다. 상한은 그 일의 티어 값(`limit`)이다.
 * `observe`는 번호를 읽은 같은 동기 단계에서 그 프로세스를 관찰한다: 기다림을 거치면 그 번호가 다른 프로세스에 쓰였을 수 있다.
 */
export async function waitForPostmaster<T = number>(
  child: ObservedChild,
  pidFile: string,
  {
    clock,
    limit,
    read = (file: string) => readFileSync(file, "utf8"),
    observe = (pid: number) => pid as T,
  }: {
    clock: Pick<Clock, "setTimeout" | "clearTimeout">;
    limit: keyof typeof stageTierMs;
    read?: (file: string) => string;
    observe?: (pid: number) => T;
  }
): Promise<T> {
  const ms = stageTierMs[limit];
  // 아직 아님만 다시 본다. 자식 종료·읽기나 관찰의 오류는 다시 보지 않고 그 원인으로 끝난다.
  const { observed } = await pollFor(
    () => {
      if (child.exitCode !== null || child.signalCode !== null)
        throw new PostmasterWaitFailure({
          code: "SERVER_ENDED",
          exitCode: child.exitCode,
          signal: child.signalCode,
          stderr: child.stderrText(),
        });
      const pid = readPid(pidFile, read);
      return pid === undefined ? undefined : { observed: observe(pid) };
    },
    {
      timers: clock,
      intervalMs: 20,
      timeoutMs: ms,
      expired: () =>
        new PostmasterWaitFailure({
          code: "NOT_READY",
          ms,
          stderr: child.stderrText(),
        }),
    }
  );
  return observed;
}

/**
 * 서버로 뜬 postgres의 pid를 한 번 읽는다. 존재 확인과 읽기를 따로 하면 그 사이에 initdb·Postgres가 파일을 지울 수
 * 있으므로 읽기 하나로 관찰한다. 아직 없음·빈 파일·initdb의 음수 pid는 준비 전이고, 그 밖의 읽기 오류는 실패다.
 */
function readPid(pidFile: string, read: (file: string) => string) {
  let text: string;
  try {
    text = read(pidFile);
  } catch (error) {
    if (hasErrorCode("ENOENT")(error)) return undefined;
    throw new PostmasterWaitFailure(
      { code: "PID_UNREADABLE", file: pidFile },
      { cause: error }
    );
  }
  const pid = Number(text.split("\n")[0]);
  return pid > 0 ? pid : undefined;
}
