import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  combinedFailure,
  continueAfterFailure,
  hasErrorCode,
  orIfMissing,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  openedPipeWriters,
  openPipeReader,
  pipeWriters,
  type PipeWriters,
} from "@babojubot/files";
import { runCommand } from "@babojubot/process";
import {
  EmbeddedPostgresFailure,
  type EndUnconfirmedReason,
} from "./embedded-failure.ts";

/**
 * 내장 Postgres의 끝은 그 프로세스들이 물려받아 쥔 것이 모두 놓였는지로 안다. postmaster의 끝은 그것 하나만 말한다.
 * POSIX는 주인 기록 옆의 이름 있는 통로(FIFO), Windows는 로그 파일을 쥔다.
 */
export type ClusterEnd =
  | { end: "ended" }
  | { end: "unconfirmed"; why: EndUnconfirmedReason; cause?: unknown };

export const ownerSuffix = ".owner";
export const logName = "postgres.log";

/** 주인 기록 폴더. */
export const ownerDir = (dataDir: string) =>
  `${path.resolve(dataDir)}${ownerSuffix}`;

/** 놓인 것을 다시 보는 간격. */
const lookAgainMs = 10;
const makeLimitMs = 5_000;

const windows = process.platform === "win32";
const pipeOf = (dataDir: string) => path.join(ownerDir(dataDir), "alive");
const ended: ClusterEnd = { end: "ended" };

/** 보기만 한다. 끝났으면 바로, 아니면 `limitMs`까지 다시 본 마지막 답을 돌려준다. 0이면 한 번만 본다. */
export async function awaitClusterEnd(
  dataDir: string,
  limitMs: number
): Promise<ClusterEnd> {
  const deadline = performance.now() + limitMs;
  for (;;) {
    const seen = windows ? lookAtLog(dataDir) : lookAtPipe(dataDir);
    if (seen.end === "ended") return seen;
    switch (seen.why) {
      case "no-evidence":
        return seen;
      case "held":
      case "unreadable":
        break;
    }
    const left = deadline - performance.now();
    if (left <= 0) return seen;
    await delay(Math.min(lookAgainMs, left));
  }
}

const lookAtPipe = (dataDir: string) =>
  endSeen(pipeWriters(pipeOf(dataDir)), dataDir);

/** 폴더가 지워져도 보는 끝. `close`로 놓는다. */
export type OpenClusterEnd = { look: () => ClusterEnd; close: () => void };

/**
 * cluster가 있는 동안 그 증거를 연다. 없으면 던진다. Windows는 로그를 열어 두면 폴더를 지우지 못하게 되므로 볼 때마다 보며, 쥔 로그는
 * 지워지지 않으므로 지워진 폴더는 끝난 것이다.
 */
export function openClusterEnd(dataDir: string): OpenClusterEnd {
  if (windows) {
    fs.statSync(path.join(dataDir, logName));
    return { look: () => lookAtLog(dataDir), close: () => {} };
  }
  const opened = openPipeReader(pipeOf(dataDir));
  return {
    look: () => endSeen(openedPipeWriters(opened), dataDir),
    close: () => fs.closeSync(opened),
  };
}

function endSeen(seen: PipeWriters, dataDir: string): ClusterEnd {
  switch (seen.state) {
    case "released":
      return ended;
    case "held":
      return { end: "unconfirmed", why: "held" };
    case "missing":
      return lookWithoutEvidence(dataDir);
    case "not-a-pipe":
      return { end: "unconfirmed", why: "no-evidence" };
    case "unreadable":
      return { end: "unconfirmed", why: "unreadable", cause: seen.cause };
  }
}

/** Postgres는 `PG_VERSION`이 없는 폴더에서 뜨지 않으므로, 그 파일도 없으면 그 폴더를 쥔 적이 없다. */
function lookWithoutEvidence(dataDir: string): ClusterEnd {
  try {
    return fs.lstatSync(path.join(dataDir, "PG_VERSION"), {
      throwIfNoEntry: false,
    })
      ? { end: "unconfirmed", why: "no-evidence" }
      : ended;
  } catch (cause) {
    return { end: "unconfirmed", why: "unreadable", cause };
  }
}

/** 이 로그는 감독 실행기가 삭제를 공유하지 않고 연 것(`protocol.rs`의 `open_output`)이라, 쥔 프로그램이 있으면 Windows가 이름을 바꾸지 않는다. */
function lookAtLog(dataDir: string): ClusterEnd {
  const log = path.join(dataDir, logName);
  const aside = `${log}.looked`;
  try {
    fs.renameSync(log, aside);
  } catch (cause) {
    if (hasErrorCode("ENOENT")(cause)) return lookWithoutEvidence(dataDir);
    return {
      end: "unconfirmed",
      why: hasErrorCode("EBUSY")(cause) ? "held" : "unreadable",
      cause,
    };
  }
  continueAfterFailure(
    () => fs.renameSync(aside, log),
    (error) =>
      diagnostic(
        "error",
        "db.log-name-changed",
        "the Postgres log could not be given its name back",
        { fields: { file: aside }, cause: error }
      )
  );
  return ended;
}

/** 통로를 만든다(있으면 그대로). cluster를 만들기 전이나 정상 종료한 cluster에만 부른다: 도는 Postgres는 새 통로를 쥐지 않아 끝난 것으로 보인다. */
export async function prepareClusterEnd(dataDir: string): Promise<void> {
  if (windows) return;
  const pipe = pipeOf(dataDir);
  await orWithoutPipe(dataDir, async () => {
    if (fs.lstatSync(pipe, { throwIfNoEntry: false })?.isFIFO()) return;
    const made = await runCommand("mkfifo", ["-m", "600", pipe], {
      limitMs: makeLimitMs,
    });
    if (made.code !== 0)
      throw new EmbeddedPostgresFailure(
        {
          code: "EMBEDDED_PIPE_NOT_MADE",
          exitCode: made.code,
          signal: made.signal,
        },
        `mkfifo ended with ${made.signal ?? `code ${made.code}`}`
      );
  });
}

/** 새 Postgres에 물려줄 통로의 쓰는 쪽. 부른 쪽이 Postgres를 띄운 뒤 닫는다. 통로가 없으면 만들지 않으며, 그 cluster의 끝은 확인할 수 없다. */
export async function holdClusterEnd(
  dataDir: string
): Promise<number | undefined> {
  if (windows) return undefined;
  return orWithoutPipe(dataDir, () =>
    orIfMissing(
      () => fs.openSync(pipeOf(dataDir), fs.constants.O_RDWR),
      hasErrorCode("ENOENT"),
      undefined
    )
  );
}

/** 통로를 쓰지 못해도 시작은 막지 않는다. 다만 쥐지 않은 통로가 남으면 끝난 것으로 보이므로 치우고, 치우지 못하면 두 원인을 함께 던진다. */
function orWithoutPipe<T>(
  dataDir: string,
  work: () => T | Promise<T>
): Promise<T | undefined> {
  return continueAfterFailure(
    async () => work(),
    (error) => {
      try {
        fs.rmSync(pipeOf(dataDir), { force: true });
      } catch (removeError) {
        throw combinedFailure(
          [error, removeError],
          `the pipe of ${dataDir} could be neither used nor removed`
        );
      }
      diagnostic(
        "error",
        "db.cluster-end-unwatched",
        "the end of this embedded Postgres cannot be confirmed; if its folder is temporary, it will be left",
        { fields: { dataDir }, cause: error }
      );
    }
  );
}
