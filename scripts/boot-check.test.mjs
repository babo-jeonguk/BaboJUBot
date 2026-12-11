// boot-check는 자기가 띄운 것을 스스로 정리하고, 이 파일은 그 위의 감독자다: 임시 폴더를 정해 넘기고, 시한 안에 끝나지 않으면 강제로 끝낸 뒤 직접 치운다.
// 실제 boot-check 시험은 Linux·macOS·Windows CI에서 돌아, Windows에서만 다른 정리 분기(taskkill·쓰는 중인 파일)와 대소문자를 가리지 않는 환경 변수를 그곳에서 확인한다.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { listenAttempt, psField } from "@babojubot/process";
import { acquireLifelines } from "@babojubot/process/lifelines";
import { runTimeoutMs, stopGraceMs } from "./boot-check-limits.mjs";
import {
  childCommandMs,
  defaultStopTimeoutMs,
  folderMakeMs,
  folderRemoveMs,
  killUnlessGone,
  lifelineHolder,
  listenerListenMs,
  processAlive as isAlive,
  removeFolderWithin,
  withOwner,
} from "@babojubot/process/test-cleanup";
import { outerMarginMs, treeStopMs } from "@babojubot/process/test-support";
import {
  attemptAll,
  attemptEach,
  combinedFailure,
  hasErrorCode,
} from "@babojubot/contracts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const oldDefaultPort = 38417;
const outputCloseMs = 5_000;
const killedExitMs = 10_000;
// Windows 트리 강제 종료 명령(taskkill)과 프로세스 명령줄 조회(ps) 한 번은 프로그램 한 번이라 그 상한은 `childCommandMs`다.
const postmasterSignalMs = 10_000;
const folderProcessesEndMs = 10_000;
/**
 * 폴더의 Postgres 하나를 멈추기까지의 상한(`stopPostmasters`): 신호 둘(SIGQUIT, SIGKILL)마다 명령줄 확인 + 끝 기다림. 끝 기다림은
 * 시한 직전에 시작한 마지막 확인 한 번만큼 넘칠 수 있어 그 몫을 더한다.
 */
const postmasterStopMs =
  2 * (childCommandMs + postmasterSignalMs + childCommandMs);
/**
 * 감독한 실행 하나(`supervise`)의 상한: 폴더 만들기 → 실행(넘침 시한, 넘치면 POSIX는 유예 뒤·Windows는 taskkill 뒤 강제 종료와 그 끝 기다림) →
 * 출력 닫힘 → 남은 것 보기 → 치우기(폴더에 남은 postmaster.pid `postmasters`개의 Postgres 멈춤, 폴더 프로세스의 끝 기다림과 그 마지막 확인, 폴더 지우기) → 치운 뒤 남은 것 보기.
 */
const superviseMs = ({ limit, graceMs, postmasters }) =>
  folderMakeMs +
  limit +
  (process.platform === "win32" ? childCommandMs : graceMs) +
  killedExitMs +
  outputCloseMs +
  childCommandMs +
  postmasters * postmasterStopMs +
  folderProcessesEndMs +
  childCommandMs +
  folderRemoveMs +
  childCommandMs;
// boot-check는 자기 시한 + 멈춤 시한 안에 스스로 끝난다. 멈춤 시한이 지나면 띄운 서버 트리를 모두 함께 끄고(`killServerAndExit`, 트리
// 하나의 끄기 상한 `treeStopMs`) 끝난다. 감독자는 그 위에 여유를 두고 기다린다.
const overrunMs = runTimeoutMs + stopGraceMs + treeStopMs + outerMarginMs;
/** boot-check가 폴더에 남기는 postmaster.pid 수: 내장 Postgres 데이터 폴더 하나(boot-check.mjs `dataDir`). */
const bootCheckPostmasters = 1;
/**
 * 기본 시한으로 감독한 실행 하나의 상한. 실제 boot-check의 Postgres 폴더 하나를 센다. 그보다 적게 남기는 작은 스크립트도 이 값으로
 * 기다린다.
 */
const supervisedRunMs = superviseMs({
  limit: overrunMs,
  graceMs: stopGraceMs,
  postmasters: bootCheckPostmasters,
});
/**
 * node:test에서는 정리가 본문 뒤 러너 시한 안에서 돈다. 본문이 감독한 실행을 그 상한까지 기다리다 실패하면 정리가 같은 실행의 끝을 한 번 더 기다리므로,
 * 러너 시한은 본문의 차례 기다림(`waits`) + 정리(그 끝 확인 `supervisedMs`, 놓기·폴더 지우기 `steps`개마다 `defaultStopTimeoutMs`) + 여유다.
 */
const ownedTestMs = ({ waits, supervisedMs, steps }) =>
  waits.reduce((sum, ms) => sum + ms, 0) +
  supervisedMs +
  steps * defaultStopTimeoutMs +
  outerMarginMs;
// 감독한 실행 하나만 하는 시험: 놓을 것도 지울 폴더도 없다.
const testTimeoutMs = ownedTestMs({
  waits: [supervisedRunMs],
  supervisedMs: supervisedRunMs,
  steps: 0,
});
// 옛 기본 port를 쥐는 시험: listener 듣기 + 감독한 실행, 정리는 listener 닫기 하나.
const portTestMs = ownedTestMs({
  waits: [listenerListenMs, supervisedRunMs],
  supervisedMs: supervisedRunMs,
  steps: 1,
});
const stuckOverrunMs = 1_000;
const stuckGraceMs = 500;
/** 멈춘 실행 대역이 남기는 postmaster.pid 수: 그룹을 벗어난 자식의 것과 무관한 프로세스를 가리키는 오래된 것(stuck-run.mjs). */
const stuckRunPostmasters = 2;
const stuckSupervisedMs = superviseMs({
  limit: stuckOverrunMs,
  graceMs: stuckGraceMs,
  postmasters: stuckRunPostmasters,
});
// 멈춘 실행을 끝내는 감독자 시험: 짧은 시한으로 감독한 실행, 정리는 무관한 프로세스 끝 하나.
const stuckRunTestMs = ownedTestMs({
  waits: [stuckSupervisedMs],
  supervisedMs: stuckSupervisedMs,
  steps: 1,
});
// 남긴 프로세스로 폴더를 남기는 감독자 시험: lifeline 서버 듣기 + 번호 폴더 만들기 + 감독한 실행. 정리는 놓기 둘(남긴 프로세스 끝,
// lifeline 서버 닫기)과 폴더 지우기 둘(번호 폴더, 감독 대상 폴더)을 차례로 한다.
const keptFolderTestMs = ownedTestMs({
  waits: [listenerListenMs, folderMakeMs, supervisedRunMs],
  supervisedMs: supervisedRunMs,
  steps: 4,
});

test(
  "boot check ignores inherited database, host, shutdown, and provider settings",
  { timeout: portTestMs },
  () =>
    withOwner(
      async (owner) => {
        const listener = await occupyOldDefaultPort(owner);

        const { run, ms } = supervise(
          owner,
          ["scripts/boot-check.mjs"],
          pollutedEnv()
        );
        const result = await owner.within(
          run,
          ms,
          "the supervised boot check did not end"
        );
        const output = describe(result);
        assert.equal(result.overrun, false, `boot check overran\n${output}`);
        assert.equal(result.code, 0, `boot check failed\n${output}`);
        assert.match(
          result.stdout,
          /start after a killed server: Postgres started from a normal stop/
        );
        assert.match(
          result.stdout,
          /open after another killed server: Postgres started from a normal stop/
        );
        assert.match(
          result.stdout,
          /embedded Postgres stopped normally on close/
        );
        assert.deepEqual(result.leftBehind, noLeftovers, output);
        if (listener) {
          assert.equal(
            listener.requests(),
            0,
            `boot check requested the unrelated listener on port ${oldDefaultPort}\n${output}`
          );
        }
      },
      { stopTimeoutMs: defaultStopTimeoutMs }
    )
);

// 시한이 이미 지난 채로 띄워도 서버 시작은 끊지 않으므로, 첫 서버와 그 Postgres가 뜬 뒤 다음 단계 경계에서 멈추고 그것들을 치운다.
test(
  "boot check stops at its own deadline and leaves nothing behind",
  { timeout: testTimeoutMs },
  () =>
    withOwner(
      async (owner) => {
        const { run, ms } = supervise(owner, ["scripts/boot-check.mjs"], {
          ...pollutedEnv(),
          BOOT_CHECK_TIMEOUT_MS: "1",
        });
        const result = await owner.within(
          run,
          ms,
          "the supervised boot check did not end"
        );
        const output = describe(result);
        assert.equal(result.overrun, false, `boot check overran\n${output}`);
        assert.equal(result.code, 1, `boot check did not fail\n${output}`);
        assert.match(
          result.stdout,
          /first start: boot check did not finish in 0\.001s/
        );
        assert.doesNotMatch(result.stdout, /cleanup failed|may remain/, output);
        assert.deepEqual(result.leftBehind, noLeftovers, output);
      },
      { stopTimeoutMs: defaultStopTimeoutMs }
    )
);

test(
  "the supervisor kills a stuck run, stops a Postgres outside its group, and removes the folder",
  {
    timeout: stuckRunTestMs,
    skip:
      process.platform === "win32" &&
      "POSIX process groups only; on Windows the supervisor reports a Postgres outside the tree instead of stopping it",
  },
  () =>
    withOwner(
      async (owner) => {
        // stuck-run.mjs가 폴더 안의 오래된 pid 파일로 가리키는 무관한 프로세스(pid 재사용). 감독자는 이것을 끝내면 안 된다.
        const unrelated = owner.ownChild(() =>
          spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
            stdio: "ignore",
          })
        );
        const unrelatedPid = unrelated.pid;
        assert.ok(
          unrelatedPid !== undefined,
          "the unrelated process did not start"
        );
        const { run, ms } = supervise(
          owner,
          ["scripts/test-fixtures/stuck-run.mjs"],
          { ...process.env, UNRELATED_PID: String(unrelatedPid) },
          {
            overrunMs: stuckOverrunMs,
            graceMs: stuckGraceMs,
            postmasters: stuckRunPostmasters,
          }
        );
        const result = await owner.within(
          run,
          ms,
          "the supervised stuck run did not end"
        );
        const output = describe(result);
        const [firstLine] = result.stdout.trim().split("\n");
        assert.ok(firstLine, output);
        const started = JSON.parse(firstLine);
        assert.equal(result.overrun, true, output);
        assert.equal(isAlive(started.inGroup), false, output);
        assert.equal(isAlive(started.escaped), false, output);
        assert.equal(isAlive(unrelatedPid), true, output);
        assert.notDeepEqual(result.leftBehind, noLeftovers, output);
        assert.deepEqual(result.leftAfterCleanup, noLeftovers, output);
      },
      { stopTimeoutMs: defaultStopTimeoutMs }
    )
);

test(
  "the supervisor keeps cleaning up after a cleanup step fails and reports it",
  {
    timeout: testTimeoutMs,
    skip:
      process.platform === "win32" &&
      "file modes cannot make a file unreadable on Windows",
  },
  () =>
    withOwner(
      async (owner) => {
        const script = `
      const fs = require("node:fs");
      const path = require("node:path");
      const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "unreadable-"));
      const file = path.join(dir, "postmaster.pid");
      fs.writeFileSync(file, "1\\n");
      fs.chmodSync(file, 0o000);
      console.log(dir);
    `;
        const { run, ms } = supervise(owner, ["-e", script], process.env);
        const error = await owner.rejection(
          run,
          ms,
          "the supervisor did not report the failed step"
        );
        const { scope, problems } = cleanupOf(error);
        const [problem, ...rest] = problems;
        assert.deepEqual(rest, []);
        assert.ok(problem instanceof SupervisedCleanupFailure, String(problem));
        assert.deepEqual(problem.detail, { code: "STOP_POSTGRES" });
        assert.ok(hasErrorCode("EACCES")(problem.cause), String(problem.cause));
        assert.equal(existsSync(scope), false, `${scope} was not removed`);
      },
      { stopTimeoutMs: defaultStopTimeoutMs }
    )
);

// 폴더를 지우면 남은 프로세스와 그 작업 파일의 관계가 끊겨 원인을 볼 수 없다.
// 감독자가 넘긴 임시 폴더(`tmpdir()`)를 인수로 들고 그룹을 벗어나 도는 프로세스로 만든다(Postgres가 아니라 감독자가 끝내지 않는다).
test(
  "the supervisor keeps the folder and reports it when a process using it does not end",
  {
    timeout: keptFolderTestMs,
    skip:
      process.platform === "win32" &&
      "Windows finds the folder's processes only through its postmaster.pid files",
  },
  () =>
    withOwner(
      async (owner) => {
        const lifelines = await acquireLifelines(owner);
        const pids = await owner.within(
          owner.make("boot-check-pids-"),
          folderMakeMs,
          "the pid folder was not made"
        );
        const escaped = lifelineHolder(
          lifelines,
          "escaped",
          path.join(pids, "escaped")
        );
        owner.own(escaped.end, "the escaped process");
        const script = `
      const { spawn } = require("node:child_process");
      spawn(process.execPath, ["-e", ${JSON.stringify(`${escaped.code} setInterval(() => {}, 1000);`)}, require("node:os").tmpdir()], {
        detached: true,
        stdio: "ignore",
      }).unref();
    `;
        const { run, ms } = supervise(owner, ["-e", script], process.env);
        const refused = await owner.rejection(
          run,
          ms,
          "the supervisor did not report the running process"
        );
        const { scope, problems } = cleanupOf(refused, owner);
        const [left, ...rest] = problems;
        assert.ok(left instanceof SupervisedCleanupFailure, String(left));
        const { detail } = left;
        assert.ok(detail.code === "PROCESSES_LEFT", JSON.stringify(detail));
        assert.notDeepEqual(detail.running, []);
        assert.deepEqual(details(rest), [
          { code: "FOLDER_KEPT", scope, reason: "processes_unconfirmed" },
        ]);
        assert.equal(existsSync(scope), true, `${scope} was removed`);
      },
      { stopTimeoutMs: defaultStopTimeoutMs }
    )
);

test(
  "the supervisor keeps the folder and reports it when a process still holds the run's output",
  {
    timeout: keptFolderTestMs,
    skip:
      process.platform === "win32" &&
      "POSIX process groups only; Windows ends the whole tree while the parent is alive",
  },
  () =>
    withOwner(
      async (owner) => {
        const lifelines = await acquireLifelines(owner);
        const pids = await owner.within(
          owner.make("boot-check-pids-"),
          folderMakeMs,
          "the pid folder was not made"
        );
        const held = lifelineHolder(lifelines, "held", path.join(pids, "held"));
        owner.own(held.end, "the process holding the output");
        const script = `
      const { spawn } = require("node:child_process");
      spawn(process.execPath, ["-e", ${JSON.stringify(`${held.code} setInterval(() => {}, 1000);`)}], {
        cwd: require("node:os").tmpdir(),
        detached: true,
        stdio: ["ignore", "inherit", "ignore"],
      }).unref();
    `;
        const { run, ms } = supervise(owner, ["-e", script], process.env);
        const refused = await owner.rejection(
          run,
          ms,
          "the supervisor did not report the held output"
        );
        const { scope, problems } = cleanupOf(refused, owner);
        assert.deepEqual(details(problems), [
          { code: "FOLDER_KEPT", scope, reason: "output_held" },
        ]);
        assert.equal(existsSync(scope), true, `${scope} was removed`);
      },
      { stopTimeoutMs: defaultStopTimeoutMs }
    )
);

/** @type {(failure: unknown, owner?: import("@babojubot/process/test-cleanup").ResourceOwner) => { scope: string, problems: unknown[] }} */
function cleanupOf(failure, owner) {
  assert.ok(failure instanceof SupervisedCleanupFailure, String(failure));
  const { detail } = failure;
  assert.equal(detail.code, "CLEANUP_FAILED", failure.message);
  owner?.adopt(detail.scope);
  return { scope: detail.scope, problems: detail.problems };
}

/** @type {(problems: unknown[]) => CleanupDetail[]} */
const details = (problems) =>
  problems.map((problem) => {
    assert.ok(problem instanceof SupervisedCleanupFailure, String(problem));
    return problem.detail;
  });

const noLeftovers = { folders: [], processes: [] };

function pollutedEnv() {
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    DATABASE_URL: "postgres://synthetic:synthetic@127.0.0.1:1/unused",
    BABOJUBOT_EPHEMERAL_DB: "1",
    HOST: "not a host",
    BABOJUBOT_SHUTDOWN_TIMEOUT_MS: "soon",
    BABOJUBOT_PROVIDERS: "unknown-provider",
    BABOJUBOT_MODEL_DESTINATIONS: "not json",
    // Windows는 환경 변수 이름의 대소문자를 가리지 않아 서버가 이 이름도 BABOJUBOT_FAKE_PROVIDER_SETTINGS로 읽는다.
    babojubot_fake_provider_settings: "not json",
  };
  delete env.BOOT_CHECK_PORT;
  delete env.BOOT_CHECK_DB_PORT;
  delete env.BOOT_CHECK_TIMEOUT_MS;
  return env;
}

/**
 * 이미 누가 옛 기본 port(38417)를 쓰고 있으면 그대로 두고(그 프로그램이 무관한 listener 몫을 한다) `undefined`를 돌려준다.
 * 공용 `acquireListener`는 듣기 오류를 획득의 거절로 넘겨 정리가 다시 알리므로, 남이 쓰는 port를 정상 길로 받는 이 자리는 `listenAttempt`를 직접 얻는다.
 */
async function occupyOldDefaultPort(owner) {
  let requests = 0;
  const server = await owner.within(
    owner.acquire(
      async () => {
        const created = http.createServer((_request, response) => {
          requests += 1;
          response.writeHead(200, { "content-type": "application/json" });
          response.end("{}");
        });
        try {
          await listenAttempt(created, () =>
            created.listen(oldDefaultPort, "127.0.0.1")
          );
          return created;
        } catch (error) {
          if (hasErrorCode("EADDRINUSE")(error)) return undefined;
          throw error;
        }
      },
      async (created, deadline) => {
        if (!created) return;
        // `close` 사건은 그 뒤 차례에 오므로 바로 이어 듣는다.
        created.close();
        created.closeAllConnections();
        await deadline.within(
          once(created, "close"),
          "the old default port listener to close"
        );
      },
      "the old default port listener",
      { startMs: listenerListenMs }
    ),
    listenerListenMs,
    "the old default port listener did not start listening"
  );
  return server && { requests: () => requests };
}

/** @typedef {{ overrunMs?: number, graceMs?: number, postmasters?: number }} SuperviseLimits */

/** @type {(owner: import("@babojubot/process/test-cleanup").ResourceOwner, args: string[], env: NodeJS.ProcessEnv, limits?: SuperviseLimits) => { run: import("@babojubot/process/test-cleanup").Acquiring<Supervised>, ms: number }} */
function supervise(
  owner,
  args,
  env,
  {
    overrunMs: limit = overrunMs,
    graceMs = stopGraceMs,
    postmasters = bootCheckPostmasters,
  } = {}
) {
  const ms = superviseMs({ limit, graceMs, postmasters });
  return {
    run: owner.acquire(
      () => runSupervised(args, env, { overrunMs: limit, graceMs }),
      "ends by itself",
      "the supervised run",
      { startMs: ms }
    ),
    ms,
  };
}

/** @typedef {{ code: "STOP_GROUP" | "STOP_POSTGRES" | "WAIT_FOR_PROCESSES" | "REMOVE_FOLDER" } | { code: "PROCESSES_LEFT", running: string[] }} StepDetail */

/** @typedef {{ code: "FOLDER_KEPT", scope: string, reason: "processes_unconfirmed" | "output_held" }} KeptDetail */

/** @typedef {{ code: "CLEANUP_FAILED", scope: string, problems: unknown[] } | StepDetail | KeptDetail} CleanupDetail */

/** 감독한 실행의 치우기 실패. 글은 사람에게 보이는 보고이고, 시험은 `detail`로 가린다. */
class SupervisedCleanupFailure extends Error {
  name = "SupervisedCleanupFailure";
  /** @param {CleanupDetail} detail @param {string} message @param {ErrorOptions} [options] */
  constructor(detail, message, options) {
    super(message, options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * @typedef {{ folders: string[], processes: string[] }} Leftovers
 * @typedef {{ code: number | null, signal: NodeJS.Signals | null, error?: Error, stdout: string, stderr: string,
 *   overrun: boolean, leftBehind: Leftovers, leftAfterCleanup?: Leftovers }} Supervised
 */

/** @type {(args: string[], env: NodeJS.ProcessEnv, limits?: { overrunMs?: number, graceMs?: number }) => Promise<Supervised>} */
async function runSupervised(
  args,
  env,
  { overrunMs: limit = overrunMs, graceMs = stopGraceMs } = {}
) {
  const scope = await within(
    mkdtemp(path.join(tmpdir(), "boot-check-supervised-")),
    folderMakeMs
  );
  if (!scope)
    throw new Error(
      `the supervised folder was not made within ${folderMakeMs} ms`
    );
  let child;
  /** @type {Supervised | undefined} */
  let result;
  // 띄우지 못했으면 확인할 출력이 없다.
  let outputClosed = true;
  const failures = await attemptEach([
    async () => {
      child = spawn(process.execPath, args, {
        cwd: root,
        env: { ...env, TMPDIR: scope, TMP: scope, TEMP: scope },
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
      outputClosed = false;
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      // 끝남은 exit로 본다. close는 출력을 끝까지 읽은 뒤 오지만, 끝난 프로세스가 남긴 자식이 출력 통로를 물려받아 잡고 있으면 오지 않는다.
      /** @type {Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>} */
      const exited = new Promise((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
        child.once("error", (error) =>
          resolve({ code: null, signal: null, error })
        );
      });
      const closed = new Promise((resolve) => {
        child.once("close", () => resolve(true));
      });
      let exit = await within(exited, limit);
      const overrun = !exit;
      if (!exit) exit = await forceStop(child, exited, graceMs);
      outputClosed = (await within(closed, outputCloseMs)) === true;
      if (!outputClosed) {
        child.stdout.destroy();
        child.stderr.destroy();
      }
      result = {
        ...(exit ?? { code: null, signal: null }),
        stdout,
        stderr,
        overrun,
        leftBehind: leftovers(scope, outputClosed),
      };
    },
    async () => {
      const problems = await cleanUpScope(scope, child, outputClosed);
      if (result) result.leftAfterCleanup = leftovers(scope);
      if (problems.length > 0)
        throw new SupervisedCleanupFailure(
          { code: "CLEANUP_FAILED", scope, problems },
          `the supervisor could not clean up ${scope}${result ? `\n${describe(result)}` : ""}`,
          { cause: combinedFailure(problems, "cleanup steps failed") }
        );
    },
  ]);
  if (failures.length > 0)
    throw combinedFailure(failures, "the supervised run failed", {
      cause: failures[0],
    });
  if (!result) throw new Error("the supervised run left no result");
  return result;
}

/**
 * 시한을 넘긴 실행을 끝낸다. POSIX: 그룹에 멈춤 요청(SIGTERM) → 여유 → 그룹 강제 종료.
 * Windows에는 협조적인 멈춤 신호가 없고(SIGTERM도 그 프로세스만 강제로 끝낸다) 트리는 부모가 살아 있을 때만 따라갈 수 있으므로,
 * 부모가 살아 있는 동안 트리 전체를 먼저 강제로 끝낸다.
 */
async function forceStop(child, exited, graceMs) {
  if (process.platform === "win32") {
    const failed = killTree(child);
    const exit = await within(exited, killedExitMs);
    // 끝났으면 taskkill의 실패는 이미 끝난 부모 때문이다. 끝나지 않았으면 그 실패가 원인이다.
    if (failed && !exit)
      throw new Error(`taskkill could not end process ${child.pid}`, {
        cause: failed,
      });
    return exit;
  }
  signalGroup(child, "SIGTERM");
  const exit = await within(exited, graceMs);
  if (exit) return exit;
  signalGroup(child, "SIGKILL");
  return within(exited, killedExitMs);
}

/**
 * 끝난 실행의 출력 통로를 아직 누가 쥐고 있으면(`outputClosed`가 거짓) 명령줄에 폴더가 없어도 그 폴더를 쓰는 중일 수 있어 남긴다.
 * Postgres 멈추기가 실패해도 남은 프로세스는 마지막 확인이 따로 보므로, 그 실패만으로 폴더를 남기지 않는다.
 */
async function cleanUpScope(scope, child, outputClosed) {
  /** @type {(detail: StepDetail, what: string, work: () => unknown) => () => Promise<void>} */
  const step = (detail, what, work) => async () => {
    try {
      await work();
    } catch (error) {
      throw new SupervisedCleanupFailure(
        detail,
        `${what}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  };
  // POSIX에서 그룹에 남은 자식. Windows는 트리를 부모가 살아 있을 때만 따라갈 수 있어 forceStop에서 끝냈다.
  let groupStopped = !child || process.platform === "win32";
  let ended = false;
  const problems = await attemptEach([
    ...(groupStopped
      ? []
      : [
          step({ code: "STOP_GROUP" }, "stop the process group", () => {
            signalGroup(child, "SIGKILL");
            groupStopped = true;
          }),
        ]),
    step(
      { code: "STOP_POSTGRES" },
      "stop the Postgres left in the folder",
      () => stopPostmasters(scope)
    ),
    async () => {
      /** @type {string[] | undefined} */
      let left;
      await step(
        { code: "WAIT_FOR_PROCESSES" },
        "wait for the folder's processes to end",
        async () => {
          if (
            !(await waitUntil(
              () => runningIn(scope).length === 0,
              folderProcessesEndMs
            ))
          )
            left = runningIn(scope);
        }
      )();
      if (left === undefined) {
        ended = true;
        return;
      }
      throw new SupervisedCleanupFailure(
        { code: "PROCESSES_LEFT", running: left },
        `wait for the folder's processes to end: still running: ${left.join("; ")}`
      );
    },
  ]);
  if (groupStopped && ended && outputClosed)
    problems.push(
      ...(await attemptEach([
        step({ code: "REMOVE_FOLDER" }, "remove the folder", () =>
          removeFolderWithin(scope)
        ),
      ]))
    );
  else
    problems.push(
      outputClosed
        ? new SupervisedCleanupFailure(
            { code: "FOLDER_KEPT", scope, reason: "processes_unconfirmed" },
            `kept ${scope}: its processes were not confirmed to have ended`
          )
        : new SupervisedCleanupFailure(
            { code: "FOLDER_KEPT", scope, reason: "output_held" },
            `kept ${scope}: a process still holds the run's output`
          )
    );
  return problems;
}

function leftovers(scope, outputClosed = true) {
  return {
    folders: existsSync(scope) ? readdirSync(scope) : [],
    processes: [
      ...runningIn(scope),
      ...(outputClosed ? [] : ["a process still holds the run's output"]),
    ],
  };
}

function signalGroup(child, signal) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (hasErrorCode("ESRCH")(error)) return;
    throw error;
  }
}

/**
 * Windows에서 살아 있는 부모부터 프로세스 트리 전체를 강제로 끝낸다. taskkill이 실패하면 그 오류를 돌려준다. 그 사이 부모가 끝나서도
 * 실패하므로, 이미 끝난 것인지는 부르는 쪽이 끝(exit)을 보고 가린다(오류 글이나 종료 코드로 짐작하지 않는다).
 */
function killTree(child) {
  if (child.pid === undefined) return undefined;
  try {
    execFileSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
      stdio: "ignore",
      timeout: childCommandMs,
      killSignal: "SIGKILL",
    });
    return undefined;
  } catch (error) {
    return error;
  }
}

/**
 * pg_ctl이 띄운 Postgres는 자기 세션을 만들어 그룹을 벗어난다. pid는 재사용될 수 있으므로 신호마다 바로 앞에서, 끝남도 번호가 아니라
 * 그 번호의 명령줄에 이 감독자의 폴더가 있는지로 본다. Windows는 명령줄을 싸게 확인할 수 없어 신호를 보내지 않고, 그 Postgres가 살아 있으면 남은 것으로 드러난다.
 */
async function stopPostmasters(scope) {
  if (process.platform === "win32") return;
  await attemptAll(
    postmasterPids(scope).map((pid) => async () => {
      const ours = () =>
        psField(pid, "args", childCommandMs)?.includes(scope) === true;
      /** @type {NodeJS.Signals[]} */
      const signals = ["SIGQUIT", "SIGKILL"];
      for (const signal of signals) {
        if (!ours() || !killUnlessGone(pid, signal)) return;
        if (await waitUntil(() => !ours(), postmasterSignalMs)) return;
      }
      throw new Error(
        `postmaster ${pid} of ${scope} did not end within ${postmasterSignalMs} ms after SIGKILL`
      );
    })
  );
}

function postmasterPids(scope) {
  const pids = [];
  for (const file of findFiles(scope, "postmaster.pid")) {
    let pid;
    try {
      pid = Number(readFileSync(file, "utf8").split("\n")[0]);
    } catch (error) {
      if (hasErrorCode("ENOENT")(error)) continue;
      throw error;
    }
    if (Number.isInteger(pid) && pid > 0) pids.push(pid);
  }
  return pids;
}

function findFiles(dir, name) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name === name)
    .map((entry) => path.join(entry.parentPath, entry.name));
}

/** Windows는 명령줄을 싸게 볼 수 없어 그 폴더의 postmaster.pid가 가리키는 살아 있는 프로세스로 본다(쓰는 중인 폴더는 지울 수도 없다). */
function runningIn(folder) {
  if (process.platform === "win32")
    return existsSync(folder)
      ? postmasterPids(folder)
          .filter(isAlive)
          .map((pid) => `postmaster ${pid}`)
      : [];
  return execFileSync("ps", ["-A", "-o", "pid=,args="], {
    encoding: "utf8",
    timeout: childCommandMs,
    killSignal: "SIGKILL",
  })
    .split("\n")
    .filter((line) => line.includes(folder))
    .map((line) => line.trim());
}

function describe(result) {
  return `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
}

async function within(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `check`가 `ms` 안에 참이 되면 true, 아니면 false. 남은 프로세스처럼 종료를 알릴 수단이 없는 상태를 다시 확인한다.
 * 첫 확인은 바로 하고, 거짓일 때만 50ms 뒤 다시 확인한다. 무엇이 남았는지는 부른 쪽이 알린다. node:test에는 조건 대기가 없어 직접 둔다.
 */
function waitUntil(check, ms) {
  const deadline = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const poll = () => {
      try {
        if (check()) resolve(true);
        else if (Date.now() >= deadline) resolve(false);
        else setTimeout(poll, 50);
      } catch (error) {
        reject(error);
      }
    };
    poll();
  });
}
