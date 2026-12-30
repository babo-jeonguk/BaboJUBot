import fs from "node:fs";
import path from "node:path";
import {
  combinedFailure,
  continueAfterFailure,
  hasErrorCode,
  orIfMissing,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  openPipeWriter,
  pipeWriters,
  type PipeWriters,
} from "@babojubot/files";
import { pauseOn, runCommand, type Clock } from "@babojubot/process";
import { EmbeddedPostgresFailure } from "./embedded-failure.ts";

/**
 * 내장 Postgres의 프로세스들이 물려받아 쥔 것을 본 답. POSIX는 주인 기록 옆의 이름 있는 통로(FIFO), Windows는 로그 파일이다.
 * `released`는 본 순간 쥔 것이 없었다는 뜻뿐이다: 실행의 끝은 `LaunchedTree.stop`이, 다시 켤 수 있는지는 새 Postgres가 답한다.
 */
export type ClusterUse =
  | { state: "released" }
  /** 통로도 `PG_VERSION`도 없다. */
  | { state: "never-initialised" }
  | { state: "held" }
  | { state: "no-evidence" }
  | { state: "unreadable"; cause: unknown };

/** 폴더가 놓인 것을 보지 못한 답: 아직 쥔 프로세스가 있음, 볼 통로가 없음, 보지 못함. */
export type NotReleased = Exclude<
  ClusterUse,
  { state: "released" | "never-initialised" }
>;

/** 놓인 것을 보지 못했으면 그 답을, 놓였거나 쥔 적이 없으면 `undefined`를 준다. */
export function notReleased(seen: ClusterUse): NotReleased | undefined {
  switch (seen.state) {
    case "released":
    case "never-initialised":
      return undefined;
    case "held":
    case "no-evidence":
    case "unreadable":
      return seen;
  }
}

export const ownerSuffix = ".owner";
export const logName = "postgres.log";

/** 주인 기록 폴더. */
export const ownerDir = (dataDir: string) =>
  `${path.resolve(dataDir)}${ownerSuffix}`;

/** 놓인 것을 다시 보는 간격. */
const lookAgainMs = 10;
const makeLimitMs = 5_000;

const windows = process.platform === "win32";
export const pipeOf = (dataDir: string) =>
  path.join(ownerDir(dataDir), "alive");

/** 보기만 한다. 쥐었거나 읽지 못하면 `limitMs`까지 다시 보고 마지막 답을 돌려준다. 0이면 한 번만 본다. 시간은 `clock`으로 잰다. */
export async function awaitClusterUse(
  dataDir: string,
  limitMs: number,
  clock: Clock
): Promise<ClusterUse> {
  const deadline = clock.now() + limitMs;
  for (;;) {
    const seen = useSeen(
      windows ? lookAtLog(dataDir) : pipeWriters(pipeOf(dataDir)),
      dataDir
    );
    switch (seen.state) {
      case "released":
      case "never-initialised":
      case "no-evidence":
        return seen;
      case "held":
      case "unreadable":
        break;
    }
    const left = deadline - clock.now();
    if (left <= 0) return seen;
    await pauseOn(clock, Math.min(lookAgainMs, left));
  }
}

export function useSeen(seen: PipeWriters, dataDir: string): ClusterUse {
  switch (seen.state) {
    case "released":
    case "held":
      return { state: seen.state };
    case "missing":
      return lookWithoutEvidence(dataDir);
    case "not-a-pipe":
      return { state: "no-evidence" };
    case "unreadable":
      return { state: "unreadable", cause: seen.cause };
  }
}

/** Postgres는 `PG_VERSION`이 없는 폴더에서 뜨지 않으므로, 그 파일도 없으면 그 폴더를 쥔 적이 없다. */
function lookWithoutEvidence(dataDir: string): ClusterUse {
  try {
    return fs.lstatSync(path.join(dataDir, "PG_VERSION"), {
      throwIfNoEntry: false,
    })
      ? { state: "no-evidence" }
      : { state: "never-initialised" };
  } catch (cause) {
    return { state: "unreadable", cause };
  }
}

/** `missing`은 그 자리에 로그가 없는 것이다. 그 뜻은 부른 쪽이 로그를 본 적이 있는지에 달렸다. */
type LogUse =
  | Extract<ClusterUse, { state: "released" | "held" | "unreadable" }>
  | { state: "missing" };

/** 이 로그는 감독 실행기가 삭제를 공유하지 않고 연 것(`protocol.rs`의 `open_output`)이라, 쥔 프로그램이 있으면 Windows가 이름을 바꾸거나 지우지 않는다. */
export function lookAtLog(dataDir: string): LogUse {
  const log = path.join(dataDir, logName);
  const aside = `${log}.looked`;
  try {
    fs.renameSync(log, aside);
  } catch (cause) {
    if (hasErrorCode("ENOENT")(cause)) return { state: "missing" };
    return hasErrorCode("EBUSY")(cause)
      ? { state: "held" }
      : { state: "unreadable", cause };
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
  return { state: "released" };
}

/** 통로를 만든다(그 자리에 무엇이든 있으면 그대로). 그 폴더에 도는 Postgres가 없음을 아는 때만 부른다(cluster를 만들기 전, 띄운 것의 끝을 본 뒤): 도는 Postgres는 새 통로를 쥐지 않아 놓은 것으로 보인다. */
export async function prepareClusterUse(
  dataDir: string,
  clock: Clock
): Promise<void> {
  if (windows) return;
  const pipe = pipeOf(dataDir);
  await orWithoutPipe(dataDir, async () => {
    if (fs.lstatSync(pipe, { throwIfNoEntry: false })) return;
    const made = await runCommand("mkfifo", ["-m", "600", pipe], {
      limitMs: makeLimitMs,
      clock,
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

/** 새 Postgres에 물려줄 통로의 쓰는 쪽. 부른 쪽이 Postgres를 띄운 뒤 닫는다. 통로가 없으면 만들지 않으며, 그 cluster를 누가 쥐었는지는 볼 수 없다. 그 자리에 있는 것이 통로가 아니어도 같고, 그대로 둔다. */
export async function holdClusterUse(
  dataDir: string
): Promise<number | undefined> {
  if (windows) return undefined;
  return orWithoutPipe(dataDir, () =>
    orIfMissing(
      () => openPipeWriter(pipeOf(dataDir)),
      hasErrorCode("ENOENT"),
      undefined
    )
  );
}

/** 통로를 쓰지 못해도 시작은 막지 않는다. 다만 쥐지 않은 통로가 남으면 놓은 것으로 보이므로 치우고, 치우지 못하면 두 원인을 함께 던진다. */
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
        "db.cluster-use-unwatched",
        "what holds the folder of this embedded Postgres cannot be seen; if the folder is temporary, it will be left",
        { fields: { dataDir }, cause: error }
      );
    }
  );
}
