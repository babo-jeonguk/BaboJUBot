import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  attemptAll,
  attemptEach,
  combinedFailure,
  combinedParts,
  continueAfterFailure,
  distinctParts,
  failureCode,
  settled,
} from "@babojubot/contracts";
import { launchTree, prepareSupervisor, realClock } from "@babojubot/process";
import {
  awaitedLater,
  folderMakeMs,
  folderRemoval,
  folderRemoveMs,
  ownedUntil,
  ProcessCheckFailure,
  supervisorStartLimitMs,
  withOwner,
} from "@babojubot/process/test-cleanup";
import { processRecordPids } from "@babojubot/runtime";
import {
  createLedger,
  limits,
  sceneRunCap,
  writeBudget,
  writeSecretFile,
} from "./chaos-budget.mjs";
import {
  chaosServer,
  folderOutcome,
  maxServerStarts,
  removeEndedFolder,
  reportedStep,
  serverKillWaitMs,
  serverStopGraceMs,
} from "./chaos-server.mjs";
import { failurePart } from "./failure-parts.ts";
import { commandEndWaitMs, endCommands, pgrepLimitMs } from "./processes.mjs";
import {
  brief,
  busyPids,
  check,
  fakeRunMaxSeconds,
  InvariantBroken,
  NotRun,
  sceneOutcome,
} from "./chaos-scenes.mjs";

/** 본문이 끝난 뒤 맡긴 일. 아무도 그 끝을 기다리지 않으므로 시작하지 않고 실패로 남긴다. */
class HandedAfterBody extends Error {
  name = "HandedAfterBody";
  code = "HANDED_AFTER_BODY";
  constructor() {
    super("work was handed to the scene after its body ended");
  }
}

/**
 * 가짜 연결 장면 본문의 API 호출 몫. 셀 수 없음: 루프백 API 왕복, 조용함 판정(`quietMs`), 가짜 준비 확인. 덮는 것: 가짜 연결 장면
 * 본문에서 가짜 명령 밖의 시간.
 */
const fakeSceneCallsMs = 30_000;
/**
 * 장면 본문이 멈춤 뒤에 끝나기를 기다리는 몫. 셀 수 없음: 장면 본문의 로컬 DB 조회(`ctx.query`)는 신호를 받지 않는다.
 * 덮는 것: 같은 컴퓨터의 짧은 질의.
 */
const sceneQueryMs = 10_000;
const fakeSceneBodyMs =
  Math.max(...Object.values(limits.sceneRuns)) * fakeRunMaxSeconds * 1000 +
  fakeSceneCallsMs;

const boundNames = [
  "prepareMs",
  "serverReadyMs",
  "treeStopMs",
  "databaseReopenMs",
  "recordRecoveryMs",
  "marginMs",
];
/**
 * @param {{ prepareMs: number, serverReadyMs: number, treeStopMs: number, databaseReopenMs: number, recordRecoveryMs: number, marginMs: number }} bounds
 * @param {{ scenes: number, sceneMs?: number }} run
 */
export function chaosTestRun(bounds, { scenes, sceneMs }) {
  // 빠진 상한은 NaN 시한이 되어 아무것도 끊지 못한다. 기한 뒤 넘침은 준비(`prepareSupervisor`)를 중단할 수 없어 기한이 시작 중에 오면 생긴다.
  // 기록 복구는 기본 장면 몫만큼 센다: 이 자동 검사는 몫이 더 큰 장면(d)을 돌리지 않는다. `sceneMs`는 시간 초과를 내려는 시험만 준다.
  const given = { ...bounds, ...(sceneMs === undefined ? {} : { sceneMs }) };
  for (const name of [...boundNames, ...Object.keys(given)]) {
    const ms = given[name];
    if (!(Number.isFinite(ms) && ms > 0))
      throw new RangeError(`${name} must be a positive number, got ${ms}`);
  }
  if (!Number.isInteger(scenes) || scenes < 1)
    throw new RangeError(
      `scenes must be a whole number 1 or more, got ${scenes}`
    );
  const startMs = bounds.prepareMs + bounds.serverReadyMs;
  const deadlineMs =
    sceneMs ??
    maxServerStarts * startMs +
      (maxServerStarts - 1) * serverKillWaitMs +
      fakeSceneBodyMs;
  const startOverrunMs =
    bounds.prepareMs + serverKillWaitMs + supervisorStartLimitMs;
  const sceneCleanupMs =
    serverStopGraceMs +
    bounds.treeStopMs +
    bounds.databaseReopenMs +
    limits.sceneRuns.default * bounds.recordRecoveryMs +
    maxServerStarts * bounds.treeStopMs +
    folderRemoveMs +
    2 * pgrepLimitMs +
    commandEndWaitMs +
    folderRemoveMs;
  const sceneShareMs =
    deadlineMs + startOverrunMs + sceneQueryMs + sceneCleanupMs;
  return {
    /** @type {import("./chaos-budget.mjs").ChaosLimits} */
    limits: Object.freeze({
      ...limits,
      totalMs: scenes * sceneShareMs + limits.minSceneMs,
      sceneMs: deadlineMs,
      serverReadyMs: bounds.serverReadyMs,
      cleanupMs: startOverrunMs + sceneQueryMs + sceneCleanupMs,
    }),
    runnerMs:
      scenes * sceneShareMs + folderMakeMs + folderRemoveMs + bounds.marginMs,
    startOverrunMs,
  };
}

export async function runChaos({
  launch,
  connection,
  scenes,
  signal = new AbortController().signal,
  limits: run = limits,
  /** 전체 시한·장면 시한·넘침을 세는 시계. 장면 안의 판정 창과 자식 서버는 실제 시각을 쓴다. */
  timers,
  log = (_line) => {},
  /** 전체 시간의 시작(`timers` 시각). 실제 호출 전 확인을 먼저 했으면 그 시작 시각을 준다. */
  startedAt = timers.now(),
  /** 실행 폴더를 만들 곳. */
  root = tmpdir(),
  /** 실행 폴더를 남길 때 그 자리와 사유(`stopped`: 본문이 던짐, `unconfirmed`: 정리를 확인하지 못한 장면)를 알린다. */
  kept = ({ folder, reason, scenes: left }) =>
    console.error(
      `[chaos] the run folder ${folder} is kept (${reason}): the cleanup of ${left.length ? left.join(", ") : "the run"} was not confirmed`
    ),
}) {
  const deadlineAt = startedAt + run.totalMs - run.cleanupMs;
  const secrets = new Set();
  const results = [];
  const fake = connection !== "opencode";
  // 장면 서버들이 이 폴더의 기록·예산 파일을 쓰므로, 띄운 장면의 정리가 모두 끝났음을 본문 끝에서 봤을 때만 소유자의 폴더 단계에
  // 맡긴다. 남기는 것은 실패가 아니다. 본문이 중간에 던지면 정리를 확인하지 못한 것이라 남긴다.
  const uncleaned = [];
  await withOwner(
    async (owner) => {
      const runDir = await owner.within(
        owner.acquire(
          () => mkdtemp(path.join(root, "babojubot-chaos-run-")),
          "ends by itself",
          "the chaos run folder",
          { startMs: folderMakeMs }
        ),
        folderMakeMs,
        "the chaos run folder was not made"
      );
      // 본문이 던지면 장면들의 정리를 확인하지 못한 것이라 폴더를 남긴다: 그 실패는 그대로 던지고 남긴 자리만 알린다.
      try {
        await chmod(runDir, 0o700);
        const ledger = createLedger(path.join(runDir, "ledger.jsonl"));
        const budgetFile = path.join(runDir, "budget.json");
        for (const scene of scenes) {
          const base = {
            id: scene.id,
            title: scene.title,
            optional: !!scene.optional,
          };
          const claims = () => ledger.read().filter((e) => e.kind === "claim");
          const skip = (reason, code) => {
            results.push({
              ...base,
              outcome: "not_run",
              code,
              what: null,
              reason,
              checks: [],
            });
            log(`${scene.id} ${scene.title}: 미실행 (${reason})`);
          };
          if (!launch.scenes.includes(scene.id)) {
            skip("선택하지 않음", "NOT_SELECTED");
            continue;
          }
          if (signal.aborted) {
            skip("사용자 중단", "USER_STOPPED");
            continue;
          }
          if (deadlineAt - timers.now() < run.minSceneMs) {
            skip("전체 시간 한도", "RUN_TIME_LIMIT");
            continue;
          }
          const remainingRuns = launch.maxLiveRuns - claims().length;
          if (remainingRuns < scene.minLiveRuns) {
            skip(
              `남은 실제 실행 예산 부족(${remainingRuns}회 남음, ${scene.minLiveRuns}회 필요)`,
              "BUDGET_SHORT"
            );
            continue;
          }
          log(`${scene.id} ${scene.title}: 시작`);
          // 정리가 끝났음을 본 뒤에만 뺀다. 장면이 결과 없이 던지면(정리 뒤의 읽기 실패 등) 정리됐다고 볼 근거가 없어 남는다.
          uncleaned.push(scene.id);
          results.push(
            await runScene({
              scene,
              base,
              launch,
              connection,
              fake,
              ledger,
              budgetFile,
              secrets,
              signal,
              sceneDeadlineAt: Math.min(timers.now() + run.sceneMs, deadlineAt),
              timers,
              serverReadyMs: run.serverReadyMs,
              globalDeadlineAt: deadlineAt,
            })
          );
          const last = results.at(-1);
          if (sceneCleanedUp(last.cleanup)) uncleaned.pop();
          log(
            `${scene.id} ${scene.title}: ${last.outcome}${last.reason ? ` (${last.reason})` : ""}`
          );
        }
      } catch (failure) {
        kept({ folder: runDir, reason: "stopped", scenes: [...uncleaned] });
        throw failure;
      }
      if (uncleaned.length)
        kept({ folder: runDir, reason: "unconfirmed", scenes: uncleaned });
      else owner.adopt(runDir);
    },
    {
      lateFailure: (failure) => {
        console.error(
          "[chaos] a cleanup failed after its time limit:",
          failure
        );
        process.exitCode = 1;
      },
    }
  );
  const liveRuns = results.reduce((n, r) => n + (r.liveRuns ?? 0), 0);
  const inputTokens = results.reduce((n, r) => n + (r.inputTokens ?? 0), 0);
  const allChecks = results.flatMap((r) => r.checks);
  const overrunSeconds = Math.max(
    0,
    (timers.now() - startedAt - run.totalMs) / 1000
  );
  const outcome =
    overrunSeconds > 0 || results.some((r) => r.outcome === "failed")
      ? "failed"
      : results.every((r) => r.outcome === "passed")
        ? "passed"
        : "incomplete";
  return {
    summary: {
      outcome,
      connection: fake ? "fake-live" : "opencode",
      model: fake ? "fake-live-mini" : "product-default-free",
      startedAt: new Date(startedAt).toISOString(),
      seconds: (timers.now() - startedAt) / 1000,
      overrunSeconds,
      timeLimitExceeded: overrunSeconds > 0,
      limits: {
        maxLiveRuns: launch.maxLiveRuns,
        totalSeconds: run.totalMs / 1000,
        sceneSeconds: run.sceneMs / 1000,
        longCommandSeconds: run.longCommandSeconds,
        inputTokenAdvisory: run.inputTokenAdvisory,
      },
      liveRuns,
      inputTokens,
      inputTokenAdvisoryExceeded: inputTokens > run.inputTokenAdvisory,
      checks: {
        passed: allChecks.filter((c) => c.outcome === "passed").length,
        failed: allChecks.filter((c) => c.outcome === "failed").length,
        notRun: allChecks.filter((c) => c.outcome === "not_run").length,
      },
      scenes: results,
    },
    secrets,
  };
}

async function runScene({
  scene,
  base,
  launch,
  connection,
  fake,
  ledger,
  budgetFile,
  secrets,
  signal,
  sceneDeadlineAt,
  globalDeadlineAt,
  serverReadyMs,
  timers,
}) {
  const at = timers.now();
  // 도구는 준비 실패 뒤의 폴더 지우기를 상한에서 보고받고 넘어간다: 진짜 끝은 시험 소유자만 기다린다.
  const { home, harnessDir } = await prepareScene(() =>
    writeBudget(budgetFile, {
      scene: scene.id,
      maxLiveRuns: launch.maxLiveRuns,
      sceneMaxRuns: sceneRunCap(scene.id),
      // 예산 파일은 자식 서버가 실제 시각으로 읽는다: 남은 시간을 실제 지금에 더한다.
      deadlineAt: Date.now() + (sceneDeadlineAt - timers.now()),
    })
  ).reported;
  const server = chaosServer({
    home,
    harnessDir,
    connection,
    database: scene.database,
    brief,
    ledgerFile: ledger.file,
    budgetFile,
    readyMs: serverReadyMs,
    timers: realClock,
    prepare: prepareSupervisor,
    launch: launchTree,
  });
  const marker = `chaos${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const timeout = new AbortController();
  const sceneTimer = timers.setTimeout(
    () =>
      timeout.abort(
        new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError"
        )
      ),
    Math.max(0, sceneDeadlineAt - timers.now())
  );
  const sceneSignal = AbortSignal.any([signal, timeout.signal]);
  const sceneClaims = () =>
    ledger.read().filter((e) => e.kind === "claim" && e.scene === scene.id)
      .length;
  /** @type {Promise<unknown[]>[]} */
  const companions = [];
  let bodyEnded = false;
  const ctx = {
    scene: scene.id,
    fake,
    home,
    marker,
    signal: sceneSignal,
    secrets,
    ledger,
    server,
    model: fake ? "fake-live-mini" : null,
    get liveId() {
      return server.info.liveProviderId;
    },
    api: async (method, route, body) => {
      const response = await fetch(server.info.url + route, {
        method,
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: sceneSignal,
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    },
    /** 장면 본문과 함께 돌리는 일을 맡긴다. 일은 장면 신호를 따라야 하고(그 끝의 상한은 장면 시한), 맡긴 일의 실패는 목록으로 모아 본문이 끝난 뒤 장면 실패에 더하며, 본문이 어떻게 끝나든 정리 전에 그 끝을 기다린다. */
    alongside: (work) => {
      if (bodyEnded) throw new HandedAfterBody();
      sceneSignal.throwIfAborted();
      companions.push(attemptEach([work]));
    },
    query: async (sql, params) => {
      const { withClient } = await import("@babojubot/db/admin");
      sceneSignal.throwIfAborted();
      return ownedUntil(
        withClient(server.info.dbUrl, async (client) => {
          return (await client.query(sql, params)).rows;
        }),
        sceneSignal
      );
    },
    control: (settings) =>
      writeSecretFile(server.files.control, JSON.stringify(settings), {
        replace: true,
      }),
    processRecordPids: () => processRecordPids(home),
    remainingSceneRuns: () =>
      Math.min(
        sceneRunCap(scene.id) - sceneClaims(),
        launch.maxLiveRuns -
          ledger.read().filter((e) => e.kind === "claim").length
      ),
    assertBudget: () => {
      const refused = ledger
        .read()
        .find((e) => e.kind === "refused" && e.scene === scene.id);
      if (refused)
        throw refused.reason === "time_limit"
          ? new NotRun("시간 한도에 닿아 새 실제 실행을 막음", {
              code: "TIME_LIMIT_REFUSED",
            })
          : refused.reason === "no_free_model"
            ? new NotRun("무료 모델을 확인하지 못해 새 실제 실행을 막음", {
                code: "NO_FREE_MODEL_REFUSED",
              })
            : new NotRun("실제 실행 예산에 닿아 새 실제 실행을 막음", {
                code: "BUDGET_REFUSED",
              });
    },
  };
  const sceneWork = async () => {
    /** @type {unknown} */ let result;
    const failures = await attemptEach([
      async () => {
        result = await scene.run(ctx);
      },
    ]);
    bodyEnded = true;
    failures.push(...(await Promise.all(companions)).flat());
    if (failures.length)
      throw combinedFailure(distinctParts(failures), "the scene failed");
    return /** @type {Awaited<ReturnType<typeof scene.run>>} */ (result);
  };
  let outcome,
    code = null,
    what = null,
    reason = null,
    checks = [],
    observations = {},
    failures = [];
  try {
    await server.start(sceneSignal);
    secrets.add(server.info.dbUrl);
    ({ checks, observations } = await ownedUntil(sceneWork(), sceneSignal));
    outcome = sceneOutcome(checks);
  } catch (error) {
    const failed = sceneFailure(error, {
      userStopped: signal.aborted,
      sceneTimedOut: timeout.signal.aborted,
      wholeRunCap: sceneDeadlineAt >= globalDeadlineAt,
    });
    outcome = failed.outcome;
    code = failed.code;
    what = failed.what;
    reason = failed.reason;
    failures = failed.failures;
  } finally {
    timers.clearTimeout(sceneTimer);
  }
  // 도구는 harness 지우기를 상한에서 보고받고 넘어간다: 진짜 끝은 시험 소유자만 기다린다.
  const { cleanup } = await cleanupScene({ server, harnessDir, marker });
  if (!sceneCleanedUp(cleanup)) {
    checks = [
      ...checks,
      check("cleanup_complete", false, { source: fake ? "fake" : "live" }),
    ];
    outcome = "failed";
    code ??= "CLEANUP_UNCONFIRMED";
    reason ??= "장면 정리가 끝나지 않음";
  }
  const sceneEntries = ledger.read().filter((e) => e.scene === scene.id);
  const ends = sceneEntries.filter((e) => e.kind === "end" && e.live);
  return {
    ...base,
    outcome,
    code,
    what,
    reason,
    failures,
    seconds: (timers.now() - at) / 1000,
    liveRuns: sceneEntries.filter((e) => e.kind === "claim").length,
    refusedRuns: sceneEntries.filter((e) => e.kind === "refused").length,
    inputTokens: ends.reduce((n, e) => n + (e.inputTokens ?? 0), 0),
    outputTokens: ends.reduce((n, e) => n + (e.outputTokens ?? 0), 0),
    serverStarts: server.starts,
    checks,
    observations,
    cleanup,
  };
}

function sceneCleanedUp(cleanup) {
  return (
    cleanup.serverStopped &&
    folderOutcome(cleanup.home).removed &&
    cleanup.providerRecordsLeft === 0 &&
    cleanup.problems === 0 &&
    cleanup.commandPidsLeft === 0
  );
}

/**
 * 장면의 실패를 판정·까닭(`code`, 기다린 것 `what`)·사람이 읽는 이유·실패 부분으로 나눈다. 실패 부분은 원인 코드와 구조만 남기고 메시지·출력 꼬리는 담지 않는다.
 * @param {unknown} error
 * @param {{ userStopped: boolean, sceneTimedOut: boolean, wholeRunCap: boolean }} state
 */
export function sceneFailure(
  error,
  { userStopped, sceneTimedOut, wholeRunCap }
) {
  if (error instanceof NotRun)
    return {
      outcome: "not_run",
      code: error.code,
      what: error.what,
      reason: error.message,
      failures: [],
    };
  if (error instanceof InvariantBroken)
    return {
      outcome: "failed",
      code: error.code,
      what: error.what,
      reason: error.message,
      failures: [],
    };
  const failures = combinedParts(error).map(failurePart);
  if (userStopped)
    return {
      outcome: "not_run",
      code: "USER_STOPPED",
      what: null,
      reason: "사용자 중단",
      failures,
    };
  if (sceneTimedOut)
    return {
      outcome: "failed",
      code: wholeRunCap ? "RUN_TIME_LIMIT" : "SCENE_TIME_LIMIT",
      what: null,
      reason: wholeRunCap ? "전체 시간 한도로 장면을 멈춤" : "장면 시간 초과",
      failures,
    };
  return {
    outcome: "failed",
    code: "SCENE_ERROR",
    what: null,
    reason:
      `오류: ${error instanceof Error ? error.message : String(error)}`.slice(
        0,
        300
      ),
    failures,
  };
}

/**
 * 장면 폴더(홈·harness)를 만든다. 보고(`reported`)는 만든 폴더나 원래 실패이고, 실패하면 그때까지 만든 폴더의 지우기를 상한에서 보고받는다.
 * 진짜 끝(`ended`)은 그 지우기들이 실제로 끝날 때 오고 상한 뒤에 난 실패를 모아 낸다(준비가 성공하면 바로 온다).
 */
export function prepareScene(ready, root = tmpdir()) {
  /** @type {Promise<void>[]} */
  const removals = [];
  const reported = (async () => {
    const made = [];
    try {
      const home = await mkdtemp(path.join(root, "babojubot-chaos-home-"));
      made.push(home);
      const harnessDir = await mkdtemp(
        path.join(root, "babojubot-chaos-scene-")
      );
      made.push(harnessDir);
      await chmod(home, 0o700);
      await chmod(harnessDir, 0o700);
      ready();
      return { home, harnessDir };
    } catch (error) {
      // 폴더마다 터미널에 알린다(`reportedStep`). 모은 실패의 코드는 하나라 폴더를 밝히지 못한다.
      await continueAfterFailure(
        () =>
          attemptAll(
            made.map((dir) =>
              reportedStep(
                (cleanupError) =>
                  `could not confirm the removal of scene folder ${dir} after a failed start (${failureCode(cleanupError)})`,
                () => {
                  const removal = folderRemoval(dir);
                  removals.push(removal.ended);
                  return removal.reported;
                }
              )
            )
          ),
        (cleanupError) =>
          console.error(
            `[chaos] the removal of scene folders after a failed start was not confirmed (${failureCode(cleanupError)})`
          )
      );
      throw error;
    }
  })();
  return {
    reported,
    ended: awaitedLater(
      settled(reported).then(() =>
        attemptAll(
          removals.map((end) => () => end),
          "[chaos] scene folders removed after a failed start failed after their limit"
        )
      )
    ),
  };
}

/**
 * 끝을 확인하지 못한 정리 단계의 실패 하나. 모은 실패는 원소마다 적는다: `code`는 그 실패의, `cause`는 그 원인의 code이고, `pid`는 프로세스
 * 확인 실패가 가진 번호다. 서버 정리(`dispose`) 안 원소의 대상과 폴더 경로는 증거에 넣지 않고 터미널 알림에만 남긴다.
 * @typedef {{ step: string } & import("./failure-parts.ts").FailurePart} SceneFailure
 */

export async function cleanupScene({ server, harnessDir, marker }) {
  /** @type {SceneFailure[]} */
  const failures = [];
  /** @type {(step: string, failure: unknown) => void} */
  const record = (step, failure) => {
    for (const part of combinedParts(failure))
      failures.push({ step, ...failurePart(part) });
  };
  let notEnded = 0;
  /** 끝을 확인하지 못한 것 하나(명령은 번호마다): 기록하고 센다. harness 폴더는 이 수가 0일 때만 지운다. */
  /** @type {(step: string, failure: unknown) => void} */
  const unconfirmed = (step, failure) => {
    notEnded += 1;
    record(step, failure);
  };
  /** 시도 하나: 실패하면 터미널에 알린다(`reportedStep`). */
  const attempt = async (step, describe, work) => {
    const failed = await attemptEach([reportedStep(describe, work)]);
    if (failed.length) unconfirmed(step, failed[0]);
  };
  /** @type {Awaited<ReturnType<typeof server.dispose>> | undefined} */
  let leftovers;
  /** @type {ReturnType<typeof busyPids> | undefined} */
  let left;
  await attempt(
    "server cleanup",
    (error) => `scene server cleanup failed (${failureCode(error)})`,
    async () => {
      leftovers = await server.dispose();
    }
  );
  // 이 장면 표시가 붙은 시험용 명령만 남아 있으면 끝낸다. 다른 작업의 프로세스는 표시가 달라 건드리지 않는다.
  // 조회가 실패하면 남은 명령을 모르므로 그 수를 비우고(null) 문제로 센 뒤 나머지 정리를 이어 간다.
  await attempt(
    "command list",
    (error) => `could not list test commands (${failureCode(error)})`,
    () => {
      left = busyPids(marker);
    }
  );
  // 목록을 만든 뒤 다른 정리를 기다렸으므로, 그 번호가 아직 이 장면의 명령인지 신호 바로 앞에서 한 번 다시 본다(신호는 동기라 그 사이에
  // I/O 기다림이 없다). 다시 보기는 한 번이라 `pgrep`은 명령 수와 상관없이 두 번이다(정리 상한이 명령 수로 늘지 않는다).
  /** @type {number[]} */
  let current = [];
  if (left?.length)
    await attempt(
      "command relist",
      (error) =>
        `could not list the test commands again before stopping them (${failureCode(error)})`,
      () => {
        current = busyPids(marker);
      }
    );
  // 신호는 다시 본 목록에도 있는 번호에만 보낸다: 없는 번호는 끝났거나 다른 프로세스가 다시 쓴 번호다. 끝은 신호를 실제로 보낸 번호만
  // 확인하고(`endCommands`), 신호·조회 실패와 끝나지 않은 명령은 번호마다 알리고 기록하며 하나씩 센다.
  const candidates = (left ?? []).filter((each) => current.includes(each));
  /** @type {Awaited<ReturnType<typeof endCommands>> | undefined} */
  let ends;
  await attempt(
    "command end",
    (error) =>
      `could not confirm the test commands ended (${failureCode(error)})`,
    async () => {
      ends = await endCommands(candidates, realClock);
    }
  );
  /** @type {(step: string, failure: unknown) => void} */
  const commandFailed = (step, failure) => {
    console.error(
      `[chaos] ${failure instanceof Error ? failure.message : String(failure)} (${failureCode(failure instanceof Error && failure.cause !== undefined ? failure.cause : failure)})`
    );
    unconfirmed(step, failure);
  };
  for (const failure of ends?.signalFailures ?? [])
    commandFailed("command signal", failure);
  for (const failure of ends?.checkFailures ?? [])
    commandFailed("command end", failure);
  for (const pid of ends?.left ?? [])
    commandFailed(
      "command end",
      new ProcessCheckFailure({ code: "NOT_ENDED", pid, signal: "SIGKILL" })
    );
  // 장면 서버와 시험용 명령은 harness 폴더를 쓴다. 그 끝을 모두 확인했을 때만 지운다: 지우면 아직 쓰는 프로세스가 남은 채로 정리된 것처럼
  // 보인다.
  /** @type {import("./chaos-server.mjs").FolderEnd} */
  let harness = "kept";
  /** @type {Promise<void>} */
  let harnessRemoval = Promise.resolve();
  if (notEnded)
    console.error(
      `[chaos] the scene harness folder ${harnessDir} is kept: the scene server or its commands were not confirmed ended`
    );
  else {
    const removing = removeEndedFolder(harnessDir);
    harnessRemoval = removing.ended;
    const removal = await removing.reported;
    harness = removal.end;
    if (removal.end === "unconfirmed") {
      console.error(
        `[chaos] could not confirm that the scene harness folder was removed (${failureCode(removal.failure)})`
      );
      record("harness removal", removal.failure);
    }
  }
  // 폴더 칸은 지우기를 실제로 한 결과다(뒤에 조회해 짐작하지 않는다: 조회 실패도 "없음"으로 나온다). 홈의 남김은 서버 정리(`dispose`)가
  // 지우기를 시작하기 전에 거절했거나 기록을 지키려 남긴 것이다.
  /** @type {import("./chaos-server.mjs").FolderEnd} */
  const home = leftovers === undefined ? "kept" : leftovers.home;
  if (home === "unconfirmed") record("home removal", leftovers?.homeFailure);
  // 결과는 증거로 적히므로 진짜 끝(promise)은 그 밖에 둔다.
  return {
    harnessRemoval,
    cleanup: {
      serverStopped: !server.running,
      home,
      // 서버 정리(`dispose`)가 결과를 주지 못했으면 남은 DB·기록을 모른다. "남은 것 없음"(false·0)으로 적지 않고 모름(null)으로 적는다.
      postgresLeft: leftovers?.postgres ?? null,
      providerRecordsFound: leftovers?.providerRecordsFound ?? null,
      providerRecordsLeft: leftovers?.providerRecordsLeft ?? null,
      // 정리에 들어갈 때 시험용 명령이 남아 있었다는 것 자체가 정리 실패의 신호다. 끈 뒤에 끝났는지와 상관없이 그 수를 센다.
      commandPidsLeft: left?.length ?? null,
      // 끝을 확인하지 못한 정리 단계의 실패(`SceneFailure`, 차례대로). 터미널 알림이 사라진 뒤에도 기록에서 원인을 읽는다.
      failures,
      harness,
      // 남긴 폴더는 여기서 다시 세지 않는다: 서버·명령의 끝 확인 실패는 `notEnded`로 세고, 기록을 지키려 남긴 홈은 `providerRecordsLeft`가
      // 장면을 정리되지 않은 것으로 만든다(`sceneCleanedUp`). 지우기를 확인하지 못한 폴더는 하나씩 센다.
      problems:
        notEnded + folderOutcome(home).problem + folderOutcome(harness).problem,
    },
  };
}

const forbiddenKeys =
  /^(body|bodies|text|content|token|tokens|secret|password|stdout|stderr|transcript|summary|session|sessionState|reply|replies|word|url|dbUrl)$/i;

export function sanitizeEvidence(summary, secrets) {
  const found = { forbiddenKeys: 0, secrets: 0 };
  const listed = [...secrets].filter(
    (s) => typeof s === "string" && s.length >= 6
  );
  const clean = (value) => {
    if (typeof value === "string") {
      let out = value;
      for (const secret of listed)
        if (out.includes(secret)) {
          found.secrets++;
          out = out.split(secret).join("[redacted]");
        }
      if (/bearer\s+\S/i.test(out)) {
        found.secrets++;
        out = out.replace(/bearer\s+\S+/gi, "[redacted]");
      }
      return out;
    }
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).flatMap(([key, v]) => {
          if (forbiddenKeys.test(key)) {
            found.forbiddenKeys++;
            return [];
          }
          return [[key, clean(v)]];
        })
      );
    return value;
  };
  const evidence = clean(summary);
  evidence.evidenceCheck = {
    ...found,
    clean: found.forbiddenKeys === 0 && found.secrets === 0,
  };
  if (!evidence.evidenceCheck.clean) evidence.outcome = "failed";
  return evidence;
}

export async function writeEvidence(dir, summary, secrets) {
  const evidence = sanitizeEvidence(summary, secrets);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const file = path.join(dir, "results.json");
  await writeFile(file, JSON.stringify(evidence, null, 2) + "\n", {
    mode: 0o600,
  });
  return { file, evidence };
}

export const exitCodeOf = (outcome) =>
  outcome === "passed" ? 0 : outcome === "failed" ? 1 : 3;
