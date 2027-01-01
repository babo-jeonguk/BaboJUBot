import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { getBinaries } from "embedded-postgres";
import {
  combinedFailure,
  continueAfterFailure,
  failureCode,
  hasErrorCode,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  BoundChildFailure,
  CommandOutputOpen,
  readCommand,
  type BoundedRun,
  type Clock,
} from "@babojubot/process";
import { removeFolder } from "@babojubot/process/remove-folder";
import {
  EmbeddedPostgresFailure,
  type EmbeddedFailureDetail,
  type InitStage,
} from "./embedded-failure.ts";

/** 멈춘 initdb만 끊는 상한이다. 정상 길은 이보다 훨씬 짧다. */
export const initdbLimitMs = 75_000;
/** initdb가 쓰는 출력(몇 KB)을 담는다. 넘치면 앞부분만 남는다. */
const initdbOutputBytes = 64 * 1024;
/** initdb를 돌리는 옆 폴더의 이름 앞부분. 남은 임시 cluster 정리(`babojubot-pg-`)는 이 폴더를 찾지 않는다. */
export const stagePrefix = "babojubot-init-";

const creating = new Set<string>();

/**
 * `dataDir` 옆 새 폴더에서 initdb를 돌리고, initdb 트리 전체가 끝나고 성공한 뒤에만 그 cluster를 `dataDir` 자리로 옮긴다.
 * 자리가 없거나 빈 폴더여야 한다. 내용이 있으면 아무것도 지우지 않고 거절한다.
 */
export async function initialiseDataDir(
  dataDir: string,
  clock: Clock
): Promise<void> {
  const target = path.resolve(dataDir);
  if (creating.has(target))
    throw new EmbeddedPostgresFailure(
      { code: "EMBEDDED_IN_USE", ownerPid: process.pid },
      `this process is already creating embedded Postgres in ${target}`
    );
  creating.add(target);
  try {
    await create(target, clock);
  } finally {
    creating.delete(target);
  }
}

type Place = "absent" | "empty" | "nonempty" | "not-folder";

async function placeOf(target: string): Promise<Place> {
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(target);
  } catch (error) {
    if (hasErrorCode("ENOENT")(error)) return "absent";
    throw error;
  }
  if (!stat.isDirectory()) return "not-folder";
  return (await fsp.readdir(target)).length ? "nonempty" : "empty";
}

const conflict = (
  target: string,
  phase: "prepare" | "publish",
  place: "nonempty" | "not-folder",
  stage: InitStage
) =>
  new EmbeddedPostgresFailure(
    { code: "EMBEDDED_INIT_TARGET_CONFLICT", phase, target: place, ...stage },
    `${target} already has content, so embedded Postgres was not created there${"stagePath" in stage ? `; the new cluster was left in ${stage.stagePath}` : ""}`
  );

async function create(target: string, clock: Clock) {
  const before = await placeOf(target);
  switch (before) {
    case "absent":
    case "empty":
      break;
    case "nonempty":
    case "not-folder":
      throw conflict(target, "prepare", before, { stage: "not-created" });
  }
  const { initdb } = await getBinaries();
  const stage = await fsp.mkdtemp(path.join(path.dirname(target), stagePrefix));
  const data = path.join(stage, "data");
  let run: BoundedRun;
  try {
    const passwordFile = path.join(stage, "password");
    await fsp.writeFile(passwordFile, "postgres\n", { mode: 0o600 });
    run = await readCommand(
      initdb,
      [
        `--pgdata=${data}`,
        "--auth=password",
        "--username=postgres",
        `--pwfile=${passwordFile}`,
        "--lc-messages=C",
        "--encoding=UTF8",
        "--locale=C",
      ],
      {
        cwd: stage,
        env: { ...process.env, LC_MESSAGES: "C" },
        limitMs: initdbLimitMs,
        clock,
        maxOutputBytes: initdbOutputBytes,
      }
    );
  } catch (error) {
    // 시한에 끊은 initdb의 끝조차 보지 못했다.
    if (error instanceof BoundChildFailure)
      throw timedOut(target, stage, error);
    // initdb가 띄운 무엇이 출력을 쥐고 남아 옆 폴더에 쓰고 있을 수 있다.
    if (error instanceof CommandOutputOpen)
      throw error.run.killed
        ? timedOut(target, stage, error)
        : endUnconfirmed(target, stage, error.run, error);
    throw await failedIn(
      stage,
      clock,
      createFailed,
      `could not create embedded Postgres in ${target}`,
      error
    );
  }
  // 시한에 끊으면 initdb가 띄운 postgres가 남아 옆 폴더에 쓰고 있을 수 있다.
  if (run.killed) throw timedOut(target, stage, run.childError);
  // 스스로 낸 종료 code만 initdb가 띄운 postgres를 기다리고 끝났다는 근거다. 다른 끝은 옆 폴더를 남긴다.
  if (run.code === null || run.signal !== null)
    throw endUnconfirmed(target, stage, run);
  if (run.code !== 0 || run.childError !== undefined)
    throw await failedIn(
      stage,
      clock,
      createFailed,
      `could not create embedded Postgres in ${target}: ${outputTail(run)}`,
      run.childError
    );
  await publish(target, stage, data, clock);
}

/** initdb는 띄운 postgres를 기다린 뒤 끝난다. 스스로 끝났으면 그 트리가 끝난 것으로 본다. */
const createFailed = (left: InitStage): EmbeddedFailureDetail => ({
  code: "EMBEDDED_CREATE_FAILED",
  treeEnd: "confirmed",
  ...left,
});

const timedOut = (target: string, stage: string, cause?: unknown) =>
  new EmbeddedPostgresFailure(
    {
      code: "EMBEDDED_INIT_TIMEOUT",
      limitMs: initdbLimitMs,
      treeEnd: "unconfirmed",
      stage: "kept",
      stagePath: stage,
    },
    `initdb for ${target} did not finish within ${initdbLimitMs / 1000}s and was ended; its folder ${stage} was left`,
    cause === undefined ? undefined : { cause }
  );

const endUnconfirmed = (
  target: string,
  stage: string,
  { code, signal, childError }: BoundedRun,
  outputOpen?: CommandOutputOpen
) =>
  new EmbeddedPostgresFailure(
    {
      code: "EMBEDDED_INIT_END_UNCONFIRMED",
      exitCode: code,
      signal,
      outputOpen: outputOpen !== undefined,
      treeEnd: "unconfirmed",
      stage: "kept",
      stagePath: stage,
    },
    `initdb for ${target} ended by ${signal ?? (code === null ? "an unknown end" : `code ${code}`)}${outputOpen ? " but its output stayed open" : " instead of exiting by itself"}; its folder ${stage} was left`,
    outputOpen === undefined && childError === undefined
      ? undefined
      : { cause: outputOpen ?? childError }
  );

function outputTail(run: BoundedRun) {
  const output = `${run.stdout}${run.stderr}`.trim();
  return (
    output.slice(-1000) ||
    `initdb exited with ${run.signal ?? `code ${run.code}`}`
  );
}

/** initdb 트리가 끝난 뒤의 실패: 옆 폴더를 지우고, 지우지 못하면 그 자리와 원인을 함께 남긴다. */
async function failedIn(
  stage: string,
  clock: Clock,
  detail: (stage: InitStage) => EmbeddedFailureDetail,
  message: string,
  cause?: unknown
) {
  try {
    await removeFolder(stage, { clock });
  } catch (removeError) {
    return new EmbeddedPostgresFailure(
      detail({ stage: "removal-failed", stagePath: stage }),
      `${message}; its folder ${stage} could not be removed`,
      {
        cause:
          cause === undefined
            ? removeError
            : combinedFailure([cause, removeError], message),
      }
    );
  }
  return new EmbeddedPostgresFailure(
    detail({ stage: "removed" }),
    message,
    cause === undefined ? undefined : { cause }
  );
}

/**
 * 빈 자리는 치우고 옮긴다. 옮기기는 내용이 있는 폴더를 덮지 않는다(POSIX는 ENOTEMPTY·EEXIST, Windows는 있는 대상을 거절).
 * 치운 뒤 옮기기 전에 남이 만든 빈 폴더는 POSIX에서 덮일 수 있다(잃는 내용 없음). 실패하면 아무것도 지우지 않는다.
 */
async function publish(
  target: string,
  stage: string,
  data: string,
  clock: Clock
) {
  const kept: InitStage = { stage: "kept", stagePath: stage };
  const now = await placeOf(target).catch((error: unknown) => {
    throw publishFailed(target, "reservation", error, kept);
  });
  switch (now) {
    case "nonempty":
    case "not-folder":
      throw conflict(target, "publish", now, kept);
    case "empty":
      await fsp.rmdir(target).catch((error: unknown) => {
        if (hasErrorCode("ENOTEMPTY", "EEXIST")(error))
          throw conflict(target, "publish", "nonempty", kept);
        throw publishFailed(target, "reservation", error, kept);
      });
      break;
    case "absent":
      break;
  }
  await fsp.rename(data, target).catch((error: unknown) => {
    if (hasErrorCode("ENOTEMPTY", "EEXIST")(error))
      throw conflict(target, "publish", "nonempty", kept);
    throw publishFailed(target, "rename", error, kept);
  });
  await continueAfterFailure(
    () => removeFolder(stage, { clock }),
    (error) =>
      diagnostic(
        "error",
        "db.stage-folder-kept",
        "the folder embedded Postgres was created in could not be removed after the move",
        { fields: { stage }, cause: error }
      )
  );
}

const publishFailed = (
  target: string,
  reason: "reservation" | "rename",
  error: unknown,
  stage: InitStage
) =>
  new EmbeddedPostgresFailure(
    {
      code: "EMBEDDED_INIT_PUBLISH_FAILED",
      reason,
      errorCode: failureCode(error),
      ...stage,
    },
    `the new embedded Postgres could not be moved to ${target}${"stagePath" in stage ? `; it was left in ${stage.stagePath}` : ""}`,
    { cause: error }
  );
