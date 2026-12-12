import { readFileSync } from "node:fs";
import { hasErrorCode } from "@babojubot/contracts";
import { pollUntil } from "@babojubot/process/testing";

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
 * 서버가 띄운 Postgres가 pid 파일에 번호를 쓸 때까지 기다린다. `observe`는 번호를 읽은 같은 동기 단계에서 그 프로세스를 관찰해
 * (시작 시각 등) 그 결과를 돌려준다. 읽은 뒤 기다림을 거쳐 관찰하면 그사이 그 번호가 다른 프로세스에 쓰였을 수 있다.
 */
export async function waitForPostmaster<T = number>(
  child: ObservedChild,
  pidFile: string,
  {
    timeoutMs,
    read = (file: string) => readFileSync(file, "utf8"),
    observe = (pid: number) => pid as T,
  }: {
    timeoutMs: number;
    read?: (file: string) => string;
    observe?: (pid: number) => T;
  }
): Promise<T> {
  // 확인은 바로 한 번 하고, 그 뒤 간격마다 다시 한다. 준비·자식 종료·읽기나 관찰의 오류 중 하나를 보면 끝낸다.
  return pollUntil(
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
      timeoutMs,
      intervalMs: 20,
      expired: () =>
        new PostmasterWaitFailure({
          code: "NOT_READY",
          ms: timeoutMs,
          stderr: child.stderrText(),
        }),
    }
  ).then(({ observed }) => observed);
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
