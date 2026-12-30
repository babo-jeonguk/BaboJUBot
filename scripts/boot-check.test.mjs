// 실제 boot-check를 감독 실행기 트리로 띄운다. 끝난 뒤 끄기 전에 남은 것을 한 번 보고, 끄기와 폴더 정리는 소유자가 맡는다.
// Linux·macOS·Windows CI에서 돌아, Windows에서만 다른 정리 분기와 대소문자를 가리지 않는 환경 변수를 그곳에서 확인한다.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readdirSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import "@babojubot/process/launcher-setup-node";
import { launchTree, listenAttempt, realClock } from "@babojubot/process";
import { needs, ownedTest } from "@babojubot/process/owned-test";
import { entryState, StageTimeout } from "@babojubot/process/test-support";
import { stageTierMs } from "@babojubot/process/test-tiers";
import {
  combinedFailure,
  hasErrorCode,
  overviewSchema,
} from "@babojubot/contracts";
import { openClusterUse } from "@babojubot/db/cluster-use";
import { render } from "./boot-check-output.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bootCheck = fileURLToPath(new URL("./boot-check.mjs", import.meta.url));
const oldDefaultPort = 38417;
const overviewFieldCount = Object.keys(overviewSchema.shape).length;
const platform = process.platform;
// Windows는 서버를 강제로 끝내면 Postgres도 함께 끝나, 다음 시작이 복구를 거친다.
const startedAgain =
  platform === "win32" ? "STARTED_AFTER_KILL" : "CLEAN_START";

ownedTest(
  "boot check ignores inherited database, host, shutdown, and provider settings",
  "process",
  async (owner) => {
    const listener = await occupyOldDefaultPort(owner);
    const run = await runBootCheck(owner, pollutedEnv());
    assert.deepEqual(
      {
        start: run.start.kind,
        exit: run.exit,
        stdout: run.stdout,
        left: run.left,
      },
      {
        start: "running",
        exit: { code: 0, signal: null },
        stdout: render([
          {
            code: "SERVER_READY",
            step: "first start",
            platform,
            fields: overviewFieldCount,
          },
          {
            code: "SERVER_READY",
            step: "start after a killed server",
            platform,
            fields: overviewFieldCount,
          },
          { code: startedAgain, step: "start after a killed server" },
          { code: startedAgain, step: "open after another killed server" },
          { code: "CLOSED_NORMALLY" },
        ]),
        left: nothingLeft,
      },
      run.stderr
    );
    if (listener) assert.equal(listener.requests(), 0, run.stderr);
  }
);

// 시한이 이미 지난 채로 띄우면 서버를 띄우기 전에 멈추고 아무것도 남기지 않는다.
ownedTest(
  "boot check stops at its own deadline and leaves nothing behind",
  "process",
  async (owner) => {
    const deadlineMs = 1;
    const run = await runBootCheck(owner, {
      ...pollutedEnv(),
      BOOT_CHECK_TIMEOUT_MS: String(deadlineMs),
    });
    assert.deepEqual(
      {
        start: run.start.kind,
        exit: run.exit,
        stdout: run.stdout,
        left: run.left,
      },
      {
        start: "running",
        exit: { code: 1, signal: null },
        stdout: render([
          {
            code: "STEP_STOPPED",
            step: "first start",
            stop: { code: "DEADLINE", ms: deadlineMs },
          },
        ]),
        left: { folders: [], postgres: [] },
      },
      run.stderr
    );
  }
);

ownedTest(
  "boot check stops on an interrupt after its server is up and leaves nothing behind",
  "process",
  async (owner) => {
    const ready = render([
      {
        code: "SERVER_READY",
        step: "first start",
        platform,
        fields: overviewFieldCount,
      },
    ]);
    let interrupted = false;
    const run = await runBootCheck(owner, pollutedEnv(), {
      onStdout: (stdout, tree) => {
        if (interrupted || !stdout.includes(ready)) return;
        interrupted = true;
        tree.interrupt();
      },
    });
    assert.deepEqual(
      { start: run.start.kind, exit: run.exit, left: run.left },
      {
        start: "running",
        exit: { code: 1, signal: null },
        left: nothingLeft,
      },
      run.stderr
    );
    const stoppedLines = ["first start", "start after a killed server"].map(
      (step) =>
        render([
          {
            code: "STEP_STOPPED",
            step,
            stop: { code: "SIGNAL", signal: "SIGINT" },
          },
        ]).trimEnd()
    );
    const lines = run.stdout.split("\n");
    assert.equal(lines.length, 3, run.stderr);
    assert.equal(lines[2], "");
    assert.equal(lines[0], ready.trimEnd());
    assert.ok(stoppedLines.some((line) => line === lines[1]));
  },
  needs("signal-handling")
);

/** 서버가 띄운 Postgres 하나의 폴더가 놓였고, 만든 폴더가 남지 않았다. */
const nothingLeft = { folders: [], postgres: [{ state: "released" }] };

/** `postgres`는 서버가 띄운 Postgres마다 그 폴더를 본 답이다. 서버가 뜬 적이 없으면 비어 있고, 이것은 놓인 것을 본 것과 다르다. */
/** @typedef {{ folders: string[], postgres: import("@babojubot/db/admin").ClusterUse[] }} Leftovers */

/** @typedef {{ code: number | null, signal: import("@babojubot/process").TreeExit["signal"] }} Exit */

/** @typedef {{ start: import("@babojubot/process").TreeStart, exit: Exit, stdout: string, stderr: string, left: Leftovers }} BootCheckRun */

/** @typedef {import("@babojubot/process/test-cleanup").TieredOwner} TieredOwner */

/** @typedef {{ onStdout?: (stdout: string, tree: import("@babojubot/process").LaunchedTree) => void }} BootCheckHooks */

/** @typedef {(owner: TieredOwner, env: NodeJS.ProcessEnv, hooks?: BootCheckHooks) => Promise<BootCheckRun>} RunBootCheck */

/**
 * 트리 끄기는 남은 것을 조용히 끄므로, 끄기 전에 남은 것을 한 번 봐야 boot-check가 스스로 치우지 못한 것이 드러난다.
 * stderr는 판정하지 않는 진단이라 실패 글에만 싣는다.
 * @type {RunBootCheck}
 */
async function runBootCheck(owner, env, { onStdout } = {}) {
  const scope = await owner.within(
    owner.make("boot-check-supervised-"),
    "SCRIPT_TEST_FOLDER"
  );
  const tree = owner.acquire(
    () =>
      launchTree({
        command: [process.execPath],
        args: [bootCheck],
        cwd: root,
        env: { ...env, TMPDIR: scope, TMP: scope, TEMP: scope },
        stdio: ["ignore", "pipe", "pipe"],
        clock: realClock,
      }),
    async (launched, deadline) => {
      await deadline.within(launched.stop(), "BOOT_CHECK_TREE_STOP");
      // 끈 뒤에도 누가 출력을 쥐고 있으면 폴더를 쓰는 중일 수 있다: 놓기가 실패해 소유자가 폴더를 남긴다.
      const { stdout: out, stderr: err } = launched;
      assert.ok(out && err, "the boot check tree has no output pipes");
      const closes = await Promise.allSettled([
        deadline.within(finished(out), "BOOT_CHECK_STDOUT_CLOSED"),
        deadline.within(finished(err), "BOOT_CHECK_STDERR_CLOSED"),
      ]);
      const failures = closes.flatMap((close) =>
        close.status === "rejected" ? [close.reason] : []
      );
      if (failures.length > 0)
        throw combinedFailure(
          failures,
          "the boot check tree's output did not close"
        );
    },
    "the boot check tree",
    { releaseCap: stageTierMs.boot }
  );
  const { stdout, stderr } = tree;
  assert.ok(stdout && stderr, "the boot check tree has no output pipes");
  const outputs = { stdout: "", stderr: "" };
  /** @type {import("@babojubot/db/cluster-use").OpenClusterUse[]} */
  const postgres = [];
  stdout.setEncoding("utf8");
  stderr.setEncoding("utf8");
  stdout.on("data", (chunk) => {
    outputs.stdout += chunk;
    if (postgres.length === 0 && outputs.stdout.includes("\n"))
      postgres.push(...bootedClusterUses(owner, scope));
    onStdout?.(outputs.stdout, tree);
  });
  stderr.on("data", (chunk) => {
    outputs.stderr += chunk;
  });
  const start = await owner.wait(
    owner.observe(tree.started, "the boot check's start"),
    "BOOT_CHECK_START"
  );

  const exit = await exitOf(owner, tree, outputs);
  const left = await owner.step("BOOT_CHECK_LEFTOVERS", async () => ({
    // 소유자가 만든 폴더라 늘 있다. 없으면 읽기가 실패해 시험이 실패한다.
    folders: readdirSync(scope),
    postgres: postgres.map((use) => use.look()),
  }));
  await owner.end(tree);
  return { start, exit, ...outputs, left };
}

class BootCheckNotEnded extends Error {
  name = "BootCheckNotEnded";
  code = "BOOT_CHECK_NOT_ENDED";
  /** @param {{ stdout: string, stderr: string }} outputs @param {ErrorOptions} options */
  constructor({ stdout, stderr }, options) {
    super(
      `the boot check did not end within its stage; its stdout so far:\n${stdout}\nits stderr so far:\n${stderr}`,
      options
    );
    this.outputs = { stdout, stderr };
  }
}

/**
 * boot-check가 단계 상한 안에 끝나지 않으면 그 까닭은 그때까지의 출력에만 있다. 그 실패에만 출력을 실어 다시 던진다.
 * @type {(owner: TieredOwner, tree: import("@babojubot/process").LaunchedTree, outputs: { stdout: string, stderr: string }) => Promise<Exit>}
 */
async function exitOf(owner, tree, outputs) {
  try {
    return await owner.wait(
      owner.observe(tree.exited, "the boot check's exit"),
      "BOOT_CHECK_EXIT",
      { cap: stageTierMs.boot }
    );
  } catch (error) {
    if (!(error instanceof StageTimeout && error.stage === "BOOT_CHECK_EXIT"))
      throw error;
    throw new BootCheckNotEnded(outputs, { cause: error });
  }
}

/**
 * boot-check가 만든 홈마다 그 Postgres의 폴더가 놓였는지 볼 것을 연다. 첫 출력 줄(서버가 떴거나, 뜨기 전에 멈춤) 때 부른다: 그 뒤에는 boot-check가
 * 폴더를 지운다.
 * @type {(owner: TieredOwner, scope: string) => import("@babojubot/db/cluster-use").OpenClusterUse[]}
 */
function bootedClusterUses(owner, scope) {
  return readdirSync(scope).flatMap((home) => {
    const dataDir = path.join(scope, home, "postgres");
    if (entryState(dataDir) === "absent") return [];
    return [
      owner.acquire(
        () => openClusterUse(dataDir),
        async (use) => use.close(),
        "the opened use of the boot check's Postgres folder"
      ),
    ];
  });
}

/** @type {() => NodeJS.ProcessEnv} */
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
 * 남이 쓰는 port는 정상 길이라 듣기 오류를 획득의 거절로 넘기지 않으려고 `listenAttempt`를 직접 얻는다.
 * @type {(owner: TieredOwner) => Promise<{ requests: () => number } | undefined>}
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
          "BOOT_CHECK_LISTENER_CLOSE"
        );
      },
      "the old default port listener"
    ),
    "BOOT_CHECK_LISTENER"
  );
  return server && { requests: () => requests };
}
