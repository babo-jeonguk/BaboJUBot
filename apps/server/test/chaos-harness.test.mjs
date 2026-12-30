// 실모델 장애 검사(scripts/chaos-live.mjs)의 자동 검사. 실제 모델은 부르지 않는다.
// 예산 제한, 결과 판정, 증거 검사, 그리고 가짜 연결·임시 홈·임시 DB로 강제 종료·시간 초과·중단 뒤 정리를 본다.
import { spawn } from "node:child_process";
import http from "node:http";
import { closeSync, openSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  claimLiveRun,
  createLedger,
  gateConnection,
  limits,
  maxOverlap,
  writeBudget,
} from "../../../scripts/live/chaos-budget.mjs";
import {
  exitCodeOf,
  runChaos,
  sanitizeEvidence,
  writeEvidence,
} from "../../../scripts/live/chaos-run.mjs";
import {
  check,
  CheckWithoutReason,
  judgeConcurrency,
  judgeRestart,
  sceneOutcome,
  sceneTools,
  scenes,
  injectedSteerChecks,
  steerChecks,
  steerKillChecks,
} from "../../../scripts/live/chaos-scenes.mjs";
import {
  chaosEnvironment,
  chaosServer,
  ChaosServerFailure,
  folderOutcome,
  scrubEnvironment,
} from "../../../scripts/live/chaos-server.mjs";
import { StoppedBySignal } from "../../../scripts/stopped-by-signal.ts";
import {
  attemptAll,
  hasErrorCode,
  orIfMissing,
  settled,
} from "@babojubot/contracts";
import { present } from "@babojubot/contracts/testing";
import {
  awaitClusterUse,
  clusterReleaseMs,
  notReleased,
} from "@babojubot/db/admin";
import {
  launchTree,
  listeningAddress,
  prepareSupervisor,
  realClock,
} from "@babojubot/process";
import { ownTemporaryClusters, watchClusterUse } from "@babojubot/db/testing";
import { acquireLifelines } from "@babojubot/process/lifelines";
import { failureOf, needs, testFolders } from "@babojubot/process/testing";
import { entryState, manualClock } from "@babojubot/process/test-support";
import {
  acquireListener,
  lifelineHolder,
  removeFolderWithin,
} from "@babojubot/process/test-cleanup";
import { bodyTierMs, stageTierMs } from "@babojubot/process/test-tiers";
import { testedRound } from "./support.ts";
import { testRunFolder } from "@babojubot/process/run-folder";
import { openClusterUse } from "@babojubot/db/cluster-use";
import { fakeDeclarations } from "@babojubot/runtime/testing";
import { gatedRun } from "../../../scripts/live/test-fixtures/gated-run.ts";

const owner = testFolders({ tier: "system" });

/** 폴더가 놓이기를 기다리기 시작할 때마다 부른다. 한 번만 보는 것(상한 0)은 알리지 않는다. */
const looks = vi.hoisted(() => ({
  onWait: /** @type {((dataDir: string) => void) | undefined} */ (undefined),
  /** 있으면 다음 기다림 한 번은 도구가 준 시계 대신 이 시계로 폴더가 놓이기를 기다린다. */
  waitClock: /** @type {import("@babojubot/process").Clock | undefined} */ (
    undefined
  ),
}));
vi.mock("@babojubot/db/admin", async (original) => {
  /** @type {typeof import("@babojubot/db/admin")} */
  const real = await original();
  return {
    ...real,
    /** @type {typeof real.awaitClusterUse} */
    awaitClusterUse: (dataDir, limitMs, clock) => {
      if (limitMs <= 0) return real.awaitClusterUse(dataDir, limitMs, clock);
      const { waitClock = clock } = looks;
      looks.waitClock = undefined;
      looks.onWait?.(dataDir);
      return real.awaitClusterUse(dataDir, limitMs, waitClock);
    },
  };
});

const ids = scenes.map((s) => s.id);
const launchAll = { scenes: ids, maxLiveRuns: 24 };
const sceneById = (id) => scenes.find((s) => s.id === id);

/**
 * 실행 하나를 취소를 받는 획득 하나로 얻는다: 도구의 장면 시한이 본문 티어보다 먼저 끝내고, 멈춘 뒤의 끝은 도구가 마지막 정리에 남기는
 * 몫(`limits.cleanupMs`) 안이다. 시험이 주는 중단 신호는 소유자의 신호와 합친다.
 */
const chaosRun = (options) =>
  owner.acquire(
    (stop) =>
      runChaos({
        timers: realClock,
        ...options,
        signal:
          options.signal === undefined
            ? stop
            : AbortSignal.any([stop, options.signal]),
      }),
    "ends by itself",
    "the chaos run",
    { cap: bodyTierMs.system, cancel: { endMs: limits.cleanupMs } }
  );
const ranChaos = (options) => owner.within(chaosRun(options), "CHAOS_RUN");

/**
 * @typedef {import("../../../scripts/live/chaos-server.mjs").FolderEnd} FolderEnd
 * @typedef {{ dispose: () => Promise<{ home: FolderEnd }> }} SceneServer
 * @typedef {Pick<import("@babojubot/process/test-cleanup").TieredOwner, "acquire">} SceneOwner
 */

/** @typedef {{ code: "HOME_NOT_REMOVED", home: string, end: FolderEnd } | { code: "HOME_STILL_THERE", home: string } | { code: "HOME_POSTGRES_REMAINS", home: string, why: string }} SceneHomeDetail */

/** @param {SceneHomeDetail} detail */
function sceneHomeMessage(detail) {
  switch (detail.code) {
    case "HOME_NOT_REMOVED":
      return `the scene server did not remove its home ${detail.home} (${detail.end})`;
    case "HOME_STILL_THERE":
      return `the scene home ${detail.home} is still there although the scene server removed it`;
    case "HOME_POSTGRES_REMAINS":
      return `Postgres of ${detail.home} was not seen to let go (${detail.why})`;
  }
}

/** 장면 서버의 놓기(`acquireSceneServer`)가 홈 지우기를 확인하지 못했다. */
class SceneHomeFailure extends Error {
  name = "SceneHomeFailure";
  /** @param {SceneHomeDetail} detail @param {ErrorOptions} [options] */
  constructor(detail, options) {
    super(sceneHomeMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

const homePostgres = (/** @type {string} */ home) =>
  path.join(home, "postgres");

/** @param {string} home @param {import("@babojubot/db/admin").ClusterUse} use */
const requireHomePostgresReleased = (home, use) => {
  const seen = notReleased(use);
  if (seen)
    throw new SceneHomeFailure(
      { code: "HOME_POSTGRES_REMAINS", home, why: seen.state },
      "cause" in seen ? { cause: seen.cause } : undefined
    );
};

/**
 * 지워질 홈을 Postgres가 놓았는지 보도록 그 통로를 미리 연다. 제품은 cluster를 만들기 전에 통로를 만들므로, 서버가 끝난 뒤에 통로가 없으면 그
 * 홈에서 Postgres를 띄운 적이 없다.
 * @param {string} home
 */
const openHomePostgresUse = (home) =>
  orIfMissing(
    () => openClusterUse(homePostgres(home)),
    hasErrorCode("ENOENT"),
    undefined
  );

/**
 * `create`는 서버를 만들기만 한다. 놓기는 dispose가 돌려준 홈의 끝과 그 홈의 Postgres를 함께 보고, 확인하지 못하면 소유자가 폴더를 하나도 지우지 않는다.
 * @type {<S extends SceneServer>(by: SceneOwner, home: string, create: () => S, releaseCap?: number) => import("@babojubot/process/test-cleanup").Acquiring<S>}
 */
function acquireSceneServer(by, home, create, releaseCap = limits.cleanupMs) {
  return by.acquire(
    async () => create(),
    async (server, deadline) => {
      /** @type {ReturnType<typeof openHomePostgresUse>} */
      let postgres;
      await attemptAll([
        () => {
          postgres = openHomePostgresUse(home);
        },
        async () => {
          const { home: end } = await deadline.within(
            server.dispose(),
            "CHAOS_SCENE_DISPOSE"
          );
          if (!folderOutcome(end).removed)
            throw new SceneHomeFailure({ code: "HOME_NOT_REMOVED", home, end });
          if (entryState(home) === "present")
            throw new SceneHomeFailure({ code: "HOME_STILL_THERE", home });
        },
        () => {
          if (postgres) requireHomePostgresReleased(home, postgres.look());
        },
        () => postgres?.close(),
      ]);
    },
    "the scene server",
    { releaseCap }
  );
}

describe("chaos harness environment", () => {
  const env = {
    PATH: "/bin",
    HOME: "/home/owner",
    LANG: "C.UTF-8",
    HTTPS_PROXY: "http://proxy",
    NODE_EXTRA_CA_CERTS: "/ca.pem",
    TMPDIR: "/tmp",
    OPENAI_API_KEY: "sk-owner",
    BABOJUBOT_OPENCODE_PASS_ENV: "OPENAI_API_KEY",
    BABOJUBOT_OPENCODE_COMMAND: "/other/opencode",
    BABOJUBOT_PROVIDERS: "claude",
    DATABASE_URL: "postgres://owner",
    GH_TOKEN: "ghp-owner",
  };
  const kept = {
    PATH: "/bin",
    LANG: "C.UTF-8",
    HTTPS_PROXY: "http://proxy",
    NODE_EXTRA_CA_CERTS: "/ca.pem",
    TMPDIR: "/tmp",
  };

  it("gives the server only network, certificate, locale and temp settings, never product settings or credentials", () => {
    expect(chaosEnvironment(env, "/tmp/home")).toEqual({
      ...kept,
      HOME: "/tmp/home",
      BABOJUBOT_HOME: "/tmp/home",
    });
  });

  it("scrubs the harness's own environment the same way before the preflight", () => {
    const own = { ...env };
    expect(scrubEnvironment(own)).toBe(own);
    expect(own).toEqual({ ...kept, HOME: "/home/owner" });
  });
});

describe("chaos harness budget gate", () => {
  /**
   * @param {object} budget
   * @param {Awaited<ReturnType<import("@babojubot/contracts").RuntimeAdapter["checkReadiness"]>>} [readiness]
   */
  async function gated(budget, readiness = { status: "ready", reason: null }) {
    const dir = await owner.within(owner.make("chaos-gate-"), "CHAOS_FOLDER");
    const files = {
      ledgerFile: path.join(dir, "ledger.jsonl"),
      budgetFile: path.join(dir, "budget.json"),
      tokenDir: dir,
      controlFile: path.join(dir, "control.json"),
    };
    writeBudget(files.budgetFile, budget);
    const seen = [];
    const connection = gateConnection(
      {
        id: "live",
        label: "live",
        models: [],
        adapter: {
          ...fakeDeclarations(),
          checkReadiness: async () => readiness,
          async execute(request) {
            const file = path.join(dir, `${request.identity.runId}.token`);
            seen.push({
              // 시한은 이 실행을 부른 바깥 단계(CHAOS_GATE_RUN_ONE) 하나다: 대역 안에서는 그대로 읽는다.
              token: await readFile(file, "utf8"),
              mode: statSync(file).mode & 0o777,
            });
            return {
              stopReason: "completed",
              error: null,
              summary: null,
              usage: null,
              nextSession: null,
            };
          },
        },
      },
      { live: true, brief: "brief", wrote: () => {}, ...files }
    );
    const runNth = (n, signal = new AbortController().signal) =>
      connection.adapter.execute(gatedRun(n), { signal, emit: async () => {} });
    return { dir, run: runNth, seen, ledger: createLedger(files.ledgerFile) };
  }

  it("starts no live run beyond the total budget and keeps the token in a 0600 file only while it runs", async () => {
    const g = await gated({
      scene: "a",
      maxLiveRuns: 2,
      sceneMaxRuns: 4,
      deadlineAt: Date.now() + 60_000,
    });
    const results = [
      await owner.step("CHAOS_GATE_RUN_ONE", () => run(g, 1)),
      await owner.step("CHAOS_GATE_RUN_ONE", () => run(g, 2)),
      await owner.step("CHAOS_GATE_RUN_ONE", () => run(g, 3)),
    ];
    expect(g.seen).toEqual([
      { token: "token-1", mode: 0o600 },
      { token: "token-2", mode: 0o600 },
    ]);
    expect(results.map((r) => r.stopReason)).toEqual([
      "completed",
      "completed",
      "failed",
    ]);
    expect(entryState(path.join(g.dir, "run-1.token"))).toBe("absent");
    expect(g.ledger.read().map((e) => [e.kind, e.reason ?? null])).toEqual([
      ["claim", null],
      ["end", null],
      ["claim", null],
      ["end", null],
      ["refused", "run_limit"],
    ]);
  });

  it("refuses by the scene budget and after the deadline before starting", async () => {
    const g = await gated({
      scene: "a",
      maxLiveRuns: 24,
      sceneMaxRuns: 1,
      deadlineAt: Date.now() + 60_000,
    });
    await owner.step("CHAOS_GATE_RUN_ONE", () => run(g, 1));
    await owner.step("CHAOS_GATE_RUN_ONE", () => run(g, 2));
    expect(g.seen).toHaveLength(1);
    const ledger = g.ledger;
    expect(
      claimLiveRun(
        ledger,
        {
          scene: "b",
          maxLiveRuns: 24,
          sceneMaxRuns: 4,
          deadlineAt: Date.now() - 1,
        },
        { runId: "x", connection: "live", now: Date.now() }
      )
    ).toEqual({ ok: false, reason: "time_limit" });
    expect(
      claimLiveRun(ledger, null, {
        runId: "y",
        connection: "live",
        now: Date.now(),
      })
    ).toEqual({ ok: false, reason: "no_budget" });
    expect(
      ledger
        .read()
        .filter((e) => e.kind === "refused")
        .map((e) => e.reason)
    ).toEqual(["scene_run_limit", "time_limit", "no_budget"]);
  });

  it("starts no live run while no free model is confirmed", async () => {
    const g = await gated(
      {
        scene: "a",
        maxLiveRuns: 24,
        sceneMaxRuns: 4,
        deadlineAt: Date.now() + 60_000,
      },
      { status: "unknown", reason: "credentials_unverified" }
    );
    expect(
      (await owner.step("CHAOS_GATE_RUN_ONE", () => run(g, 1))).stopReason
    ).toBe("failed");
    expect(g.seen).toEqual([]);
    expect(g.ledger.read().map((e) => [e.kind, e.reason ?? null])).toEqual([
      ["refused", "no_free_model"],
    ]);
  });

  it("ends a run cancelled during the free-model check as cancelled, not as a refusal", async () => {
    // 서버 재시작 장면은 다시 대기한 깨우기를 받은 실행을 확인하자마자 중단한다. 그 중단이 준비 확인 중에 오면
    // 확인은 실패로 돌아오지만, 그것은 비용 경계의 거절이 아니라 시작 전 취소다.
    const dir = await owner.within(owner.make("chaos-gate-"), "CHAOS_FOLDER");
    const files = {
      ledgerFile: path.join(dir, "ledger.jsonl"),
      budgetFile: path.join(dir, "budget.json"),
      tokenDir: dir,
      controlFile: path.join(dir, "control.json"),
    };
    writeBudget(files.budgetFile, {
      scene: "b",
      maxLiveRuns: 24,
      sceneMaxRuns: 4,
      deadlineAt: Date.now() + 60_000,
    });
    const controller = new AbortController();
    const notStarted = new Error("must not start");
    let executed = false;
    const connection = gateConnection(
      {
        id: "live",
        label: "live",
        models: [],
        adapter: {
          ...fakeDeclarations(),
          async checkReadiness(signal) {
            controller.abort({ type: "cancel", reason: "owner_interrupt" });
            return signal.aborted
              ? { status: "not_ready", reason: "check_failed" }
              : { status: "ready", reason: null };
          },
          async execute() {
            executed = true;
            throw notStarted;
          },
        },
      },
      { live: true, brief: "brief", wrote: () => {}, ...files }
    );
    const result = await owner.step("CHAOS_GATE_RUN_ONE", () =>
      connection.adapter.execute(gatedRun(1), {
        signal: controller.signal,
        emit: async () => {},
      })
    );
    expect(result.stopReason).toBe("cancelled");
    expect(executed).toBe(false);
    expect(
      createLedger(files.ledgerFile)
        .read()
        .map((e) => e.kind)
    ).toEqual(["cancelled_before_start"]);
  });

  it("ends a run cancelled before it reaches the gate as cancelled even while a ready result is reused", async () => {
    // 준비됨 결과를 60초 다시 쓰는 동안에도 이미 취소된 실행은 예산을 쓰지 않고 시작 전 취소로 끝난다.
    const g = await gated({
      scene: "a",
      maxLiveRuns: 24,
      sceneMaxRuns: 4,
      deadlineAt: Date.now() + 60_000,
    });
    expect(
      (await owner.step("CHAOS_GATE_RUN_ONE", () => run(g, 1))).stopReason
    ).toBe("completed");
    const cancelled = new AbortController();
    cancelled.abort({ type: "cancel", reason: "owner_interrupt" });
    const result = await owner.step("CHAOS_GATE_RUN_ONE", () =>
      g.run(2, cancelled.signal)
    );
    expect(result.stopReason).toBe("cancelled");
    expect(g.seen).toHaveLength(1);
    expect(g.ledger.read().map((e) => e.kind)).toEqual([
      "claim",
      "end",
      "cancelled_before_start",
    ]);
  });

  const run = (g, n) => g.run(n);
});

describe("chaos harness verdicts", () => {
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const started = (run, wakes) => ({
    type: "run.started",
    payload: { runId: uuid(run), wakeIds: wakes.map(uuid) },
  });
  const finished = (run, stopReason, requeued) => ({
    type: "run.finished",
    payload: {
      runId: uuid(run),
      stopReason,
      ...(requeued ? { requeuedWakeIds: requeued.map(uuid) } : {}),
    },
  });
  const restart = (events) =>
    judgeRestart({
      events,
      oldRunId: uuid(1),
      oldWakeIds: [uuid(10)],
      source: "fake",
    });

  it("passes a restart only when the old run ends once and its wake reaches exactly one new run", () => {
    const good = restart([
      started(1, [10]),
      finished(1, "server_restart", [10]),
      started(2, [10]),
    ]);
    /** @type {(judged: { checks: { name: string, outcome: string }[] }) => string[][]} */
    const outcomes = ({ checks }) => checks.map((c) => [c.name, c.outcome]);
    expect(outcomes(good)).toEqual([
      ["old_run_ended_once_by_server_restart", "passed"],
      ["wakes_requeued_once", "passed"],
      ["one_new_run_received_requeued_wakes", "passed"],
    ]);
    expect(good.newRunId).toBe(uuid(2));
    const twice = restart([
      started(1, [10]),
      finished(1, "server_restart", [10]),
      finished(1, "server_restart", [10]),
      started(2, [10]),
      started(3, [10]),
    ]);
    expect(outcomes(twice)).toEqual([
      ["old_run_ended_once_by_server_restart", "failed"],
      ["wakes_requeued_once", "passed"],
      ["one_new_run_received_requeued_wakes", "failed"],
    ]);
    const lost = restart([started(1, [10]), finished(1, "server_restart", [])]);
    expect(outcomes(lost)).toEqual([
      ["old_run_ended_once_by_server_restart", "passed"],
      ["wakes_requeued_once", "failed"],
      ["one_new_run_received_requeued_wakes", "failed"],
    ]);
  });

  it("passes the connection limit only after the limit was reached and a request waited for a slot", () => {
    const at = (requestedAt, start, end) => ({ requestedAt, start, end });
    const outcomes = (intervals) =>
      judgeConcurrency({ intervals, limit: 2, source: "live" }).checks.map(
        (c) => [c.name, c.outcome]
      );
    expect(maxOverlap([at(0, 0, 10), at(10, 10, 20)])).toBe(1);
    // 셋째 요청은 둘이 도는 동안 왔고 첫째가 끝난 뒤에 시작했다.
    expect(outcomes([at(0, 0, 10), at(0, 1, 12), at(2, 10, 20)])).toEqual([
      ["never_more_than_limit_running", "passed"],
      ["limit_saturated", "passed"],
      ["waiting_request_started_after_a_slot_freed", "passed"],
    ]);
    // 세 요청이 한꺼번에 오면 셋째는 앞의 둘이 자리를 차지한 동안 기다렸다가 첫째가 끝난 뒤 시작한다.
    expect(outcomes([at(0, 1, 10), at(0, 2, 12), at(0, 10, 20)])).toEqual([
      ["never_more_than_limit_running", "passed"],
      ["limit_saturated", "passed"],
      ["waiting_request_started_after_a_slot_freed", "passed"],
    ]);
    // 하나씩 돌면 상한에 닿지 않았고 기다린 요청도 없다. 통과로 치지 않는다.
    expect(outcomes([at(0, 0, 10), at(10, 10, 20), at(20, 20, 30)])).toEqual([
      ["never_more_than_limit_running", "passed"],
      ["limit_saturated", "not_run"],
      ["waiting_request_started_after_a_slot_freed", "not_run"],
    ]);
    // 둘이 도는 동안 온 요청이 자리가 나기 전에 시작했다.
    expect(outcomes([at(0, 0, 10), at(0, 1, 12), at(2, 5, 20)])).toEqual([
      ["never_more_than_limit_running", "failed"],
      ["limit_saturated", "passed"],
      ["waiting_request_started_after_a_slot_freed", "failed"],
    ]);
  });

  it("passes the server-kill steer checks only when the kill hit the intended moment", () => {
    const outcomes = (facts) =>
      steerKillChecks({ source: "live", ...facts }).map((c) => [
        c.name,
        c.outcome,
      ]);
    const hit = {
      acceptedBeforeKill: true,
      acceptedRecovered: true,
      inFlightHeld: true,
      inFlightRecovered: true,
    };
    expect(outcomes(hit)).toEqual([
      ["accepted_then_killed_steer_reaches_run_after_restart", "passed"],
      ["steer_in_flight_when_killed_is_not_lost", "passed"],
    ]);
    expect(
      outcomes({
        ...hit,
        acceptedBeforeKill: false,
        inFlightHeld: false,
      })
    ).toEqual([
      ["accepted_then_killed_steer_reaches_run_after_restart", "not_run"],
      ["steer_in_flight_when_killed_is_not_lost", "not_run"],
    ]);
    expect(
      outcomes({ ...hit, acceptedRecovered: false, inFlightRecovered: false })
    ).toEqual([
      ["accepted_then_killed_steer_reaches_run_after_restart", "failed"],
      ["steer_in_flight_when_killed_is_not_lost", "failed"],
    ]);
    expect(
      steerKillChecks({
        source: "live",
        ...hit,
        acceptedBeforeKill: false,
      }).map((c) => [c.outcome, c.reason])
    ).toEqual([
      ["not_run", "강제 종료 전에 끼워 넣기가 수락되지 않음"],
      ["passed", null],
    ]);
  });

  it("judges a steer only by what the provider was asked", () => {
    const outcomes = (facts) =>
      steerChecks({ fake: false, extraRuns: 0, ...facts }).map(
        (c) => c.outcome
      );
    const current = { toCurrentRun: true, toLaterRun: false };
    const later = { toCurrentRun: false, toLaterRun: true };
    expect(
      outcomes({ asked: "accepted", outcome: "accepted", ...current })
    ).toEqual(["passed", "passed", "not_run"]);
    expect(
      outcomes({ asked: "rejected", outcome: "queued", ...later })
    ).toEqual(["not_run", "not_run", "passed"]);
    // 서버가 끝난 실행의 끼워 넣기를 줄 세운 것은 실행기의 거절이 아니다.
    expect(outcomes({ asked: undefined, outcome: "queued", ...later })).toEqual(
      ["not_run", "not_run", "not_run"]
    );
    expect(outcomes({ asked: "thrown", outcome: "queued", ...later })).toEqual([
      "failed",
      "passed",
      "not_run",
    ]);
    const injected = (facts) =>
      injectedSteerChecks({
        outcome: "queued",
        toLaterRun: true,
        ...facts,
      }).map((c) => c.outcome);
    expect(injected({ injected: true })).toEqual(["passed", "passed"]);
    expect(injected({ injected: false })).toEqual(["not_run", "not_run"]);
  });

  it("never reports a result with a skipped check as a full pass", () => {
    const passed = check("x", true);
    const failed = check("y", false);
    const skipped = check("z", null, { reason: "why" });
    expect(() => check("z", null)).toThrow(
      failureOf(CheckWithoutReason, { check: "z" })
    );
    expect(sceneOutcome([passed, passed])).toBe("passed");
    expect(sceneOutcome([passed, skipped])).toBe("partial");
    expect(sceneOutcome([skipped])).toBe("not_run");
    expect(sceneOutcome([passed, skipped, failed])).toBe("failed");
    expect([
      exitCodeOf("passed"),
      exitCodeOf("failed"),
      exitCodeOf("incomplete"),
    ]).toEqual([0, 1, 3]);
  });
});

describe("chaos harness evidence", () => {
  it("drops raw text fields, redacts registered secrets and bearer values, and fails the run when any was present", () => {
    const summary = {
      outcome: "passed",
      scenes: [
        {
          id: "a",
          reason: "오류: sent token-abcdef by mistake",
          observations: {
            body: "message body",
            replies: ["x"],
            count: 2,
            note: "Bearer abc.def",
          },
        },
      ],
    };
    const evidence = sanitizeEvidence(
      summary,
      new Set(["token-abcdef", "short"])
    );
    const text = JSON.stringify(evidence);
    expect(text).not.toContain("token-abcdef");
    expect(text).not.toContain("message body");
    expect(text).not.toContain("abc.def");
    expect(evidence.scenes[0].observations).toEqual({
      count: 2,
      note: "[redacted]",
    });
    expect(evidence.evidenceCheck).toEqual({
      forbiddenKeys: 2,
      secrets: 2,
      clean: false,
    });
    expect(evidence.outcome).toBe("failed");
    expect(
      sanitizeEvidence({ outcome: "passed", n: 1 }, new Set()).evidenceCheck
        .clean
    ).toBe(true);
  });

  it("writes the evidence file readable by the owner only", async () => {
    const parent = await owner.within(
      owner.make("chaos-evidence-"),
      "CHAOS_FOLDER"
    );
    const dir = path.join(parent, "run");
    const { file } = await owner.step("CHAOS_EVIDENCE_WRITE", () =>
      writeEvidence(dir, { outcome: "passed" }, new Set())
    );
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

/** 장면 본문은 멈춤을 받으면 기다림을 그 이유로 거절하며 빠져나온다. */
const stopWait = (signal) =>
  new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
  });

// 시험마다 장면 하나를 시작한다(건너뛸 장면은 시작 전 검사가 정한다). 실행은 운영 기본 한도로 돈다.
describe("chaos harness on a fake connection", () => {
  // 가짜 연결은 프로그램을 띄우지 않으므로 b의 프로세스 정리 검사만 미실행이다.
  // 장면은 서버를 끝내거나 실행을 멈추기 전에 그 실행이 실행기에 닿기를 기다린다(준비 확인에 시간이 들어 기다리지 않으면 수가 준다). 그래서 실행 수는 b·c가 2(첫 실행·복구 뒤), g가 3(두 번째 재시작 뒤까지)이다.
  it.each([
    {
      id: "b",
      serverStarts: 2,
      liveRuns: 2,
      notPassed: [
        ["command_started_once", "not_run", "fake"],
        ["old_run_commands_ended_after_restart", "not_run", "fake"],
        ["old_provider_record_cleared_after_restart", "not_run", "fake"],
      ],
      passed: [],
      outcome: "partial",
      summaryOutcome: "incomplete",
      steerAcrossKill: undefined,
    },
    {
      id: "c",
      serverStarts: 2,
      liveRuns: 2,
      notPassed: [],
      passed: [],
      outcome: "passed",
      summaryOutcome: "passed",
      steerAcrossKill: undefined,
    },
    {
      id: "g",
      serverStarts: 3,
      liveRuns: 3,
      notPassed: [],
      // 수락 직후 강제 종료에도 메시지는 복구 뒤 실행이 받는다.
      passed: [
        "accepted_then_killed_steer_reaches_run_after_restart",
        "steer_in_flight_when_killed_is_not_lost",
      ],
      outcome: "passed",
      summaryOutcome: "passed",
      steerAcrossKill: "cut",
    },
  ])(
    "kills the separate server with SIGKILL, restarts it on the same home and database, and checks scene $id",
    async ({
      id,
      serverStarts,
      liveRuns,
      notPassed,
      passed,
      outcome,
      summaryOutcome,
      steerAcrossKill,
    }) => {
      const { summary, secrets } = await ranChaos({
        launch: { ...launchAll, scenes: [id] },
        connection: "fake-live",
        scenes: [sceneById(id)],
      });
      const [scene] = summary.scenes;
      expect(scene.serverStarts).toBe(serverStarts);
      expect(
        scene.checks
          .filter((x) => x.outcome !== "passed")
          .map((x) => [x.name, x.outcome, x.source])
      ).toEqual(notPassed);
      for (const name of passed)
        expect(scene.checks.find((c) => c.name === name)).toEqual({
          name,
          outcome: "passed",
          reason: null,
          source: "fake",
        });
      expect(scene.cleanup).toEqual({
        serverStopped: true,
        home: "removed",
        harness: "removed",
        postgresLeft: false,
        providerRecordsFound: 0,
        providerRecordsLeft: 0,
        commandsSeen: 0,
        commandsLeft: 0,
        problems: 0,
        failures: [],
      });
      expect(scene.observations.steerAcrossKill).toBe(steerAcrossKill);
      expect(scene.outcome).toBe(outcome);
      expect(summary.outcome).toBe(summaryOutcome);
      expect({
        overrunSeconds: summary.overrunSeconds,
        timeLimitExceeded: summary.timeLimitExceeded,
      }).toEqual({ overrunSeconds: 0, timeLimitExceeded: false });
      expect(scene.liveRuns).toBe(liveRuns);
      expect(summary.liveRuns).toBe(liveRuns);
      // 등록된 비밀값(토큰·메시지 본문·DB 주소)은 증거에 남지 않는다.
      expect(secrets.size).toBeGreaterThan(0);
      expect(sanitizeEvidence(summary, secrets).evidenceCheck.clean).toBe(true);
    }
  );

  it("stops a scene at its time limit after a forced kill and cleans the server, database, and home", async () => {
    /** @type {string | undefined} */
    let home;
    /** @type {ReturnType<typeof watchClusterUse> | undefined} */
    let postgresUse;
    // 실행의 시한은 시험 시계로 잰다: 본문이 멈춤을 기다리기 시작한 뒤 장면 시한만큼 민다.
    const clock = manualClock();
    const held = owner.signal();
    const hang = {
      id: "a",
      title: "시간 초과",
      minLiveRuns: 1,
      database: "persistent",
      async run(ctx) {
        home = ctx.home;
        const org = await sceneTools.setupOrg(ctx, "Chaos hang");
        await sceneTools.startLongRun(ctx, org);
        // 서버만 강제로 끝낸다. 내장 DB는 감독 실행기가 끈다.
        await ctx.server.kill();
        postgresUse = watchClusterUse(owner, {
          dataDir: homePostgres(ctx.home),
        });
        held.fire();
        await stopWait(ctx.signal);
      },
    };
    const run = chaosRun({
      launch: { ...launchAll, scenes: ["a"] },
      connection: "fake-live",
      scenes: [hang],
      timers: clock,
    });
    await owner.wait(held.arrived, "CHAOS_SCENE_HELD", {
      cap: stageTierMs.boot,
      unless: run,
    });
    const sceneHome = present(home, "the home of the scene");
    const seenPostgresUse = present(
      postgresUse,
      "the watch of the scene's Postgres"
    );
    clock.advance(limits.sceneMs);
    const { summary } = await owner.within(run, "CHAOS_RUN");
    const [scene] = summary.scenes;
    expect({
      outcome: scene.outcome,
      code: scene.code,
      what: scene.what,
      liveRuns: scene.liveRuns,
      refusedRuns: scene.refusedRuns,
    }).toEqual({
      outcome: "failed",
      code: "SCENE_TIME_LIMIT",
      what: null,
      liveRuns: 1,
      refusedRuns: 0,
    });
    expect(scene.failures).toEqual([{ code: "SCENE_DEADLINE" }]);
    expect(scene.cleanup).toEqual({
      serverStopped: true,
      home: "removed",
      harness: "removed",
      // 실행기가 정리보다 먼저 껐으면 거짓이다. 남은 것을 본 정리는 아래 `waits until the folder of a killed server`가 본다.
      postgresLeft: expect.any(Boolean),
      providerRecordsFound: 0,
      providerRecordsLeft: 0,
      commandsSeen: 0,
      commandsLeft: 0,
      problems: 0,
      failures: [],
    });
    expect(seenPostgresUse()).toEqual({ state: "released" });
    expect(entryState(sceneHome)).toBe("absent");
  });

  it("stops new live runs once the budget is used and leaves later scenes not run", async () => {
    const twoRuns = {
      id: "a",
      title: "예산",
      minLiveRuns: 1,
      database: "ephemeral",
      async run(ctx) {
        const org = await sceneTools.setupOrg(ctx, "Chaos budget");
        for (const n of [1, 2]) {
          const known = (await sceneTools.runsOf(ctx, org)).map((r) => r.id);
          await sceneTools.say(ctx, org, `Reply ${n}.`);
          await sceneTools.newRun(ctx, org, known);
          await sceneTools.settled(ctx, org);
        }
        return { checks: [check("unreachable", true)], observations: {} };
      },
    };
    const { summary } = await ranChaos({
      launch: { ...launchAll, scenes: ["a", "b"], maxLiveRuns: 1 },
      connection: "fake-live",
      scenes: [twoRuns, sceneById("b")],
    });
    const [first, second] = summary.scenes;
    expect({
      outcome: first.outcome,
      code: first.code,
      what: first.what,
      liveRuns: first.liveRuns,
      refusedRuns: first.refusedRuns,
    }).toEqual({
      outcome: "not_run",
      code: "BUDGET_REFUSED",
      what: null,
      liveRuns: 1,
      refusedRuns: 1,
    });
    expect({
      outcome: second.outcome,
      code: second.code,
      what: second.what,
    }).toEqual({
      outcome: "not_run",
      code: "BUDGET_SHORT",
      what: null,
    });
    expect(summary.outcome).toBe("incomplete");
    expect(first.cleanup).toEqual({
      serverStopped: true,
      home: "removed",
      harness: "removed",
      postgresLeft: false,
      providerRecordsFound: 0,
      providerRecordsLeft: 0,
      commandsSeen: 0,
      commandsLeft: 0,
      problems: 0,
      failures: [],
    });
    // 두 번째 장면은 시작 전 검사(예산 부족)가 건너뛰므로 시작하는 장면은 하나다.
  });

  it("cleans up and leaves every remaining scene not run when the owner interrupts", async () => {
    const stop = new AbortController();
    const interrupted = {
      id: "a",
      title: "중단",
      minLiveRuns: 1,
      database: "ephemeral",
      async run(ctx) {
        const org = await sceneTools.setupOrg(ctx, "Chaos interrupt");
        await sceneTools.startLongRun(ctx, org);
        stop.abort(new StoppedBySignal("SIGINT"));
        await stopWait(ctx.signal);
      },
    };
    const { summary } = await ranChaos({
      launch: { ...launchAll, scenes: ["a", "b"] },
      connection: "fake-live",
      scenes: [interrupted, sceneById("b")],
      signal: stop.signal,
    });
    expect(summary.scenes.map((s) => [s.outcome, s.code])).toEqual([
      ["not_run", "USER_STOPPED"],
      ["not_run", "USER_STOPPED"],
    ]);
    expect(summary.scenes[0].cleanup).toEqual({
      serverStopped: true,
      home: "removed",
      harness: "removed",
      postgresLeft: false,
      providerRecordsFound: 0,
      providerRecordsLeft: 0,
      commandsSeen: 0,
      commandsLeft: 0,
      problems: 0,
      failures: [],
    });
    // 두 번째 장면은 시작 전 검사(사용자 중단)가 건너뛰므로 시작하는 장면은 하나다.
  });

  it("waits for a stopped scene body to end before cleanup and records its late failure", async () => {
    const stop = new AbortController();
    const reason = new StoppedBySignal("SIGINT");
    const bodyStarted = owner.signal();
    let bodyRunning;
    const failure = Object.assign(new Error("late"), {
      code: "SCENE_LATE_FAILURE",
    });
    const late = {
      id: "a",
      title: "본문 끝",
      minLiveRuns: 0,
      database: "ephemeral",
      async run(ctx) {
        await sceneTools.setupOrg(ctx, "Chaos late");
        bodyStarted.fire();
        await new Promise((resolve) => {
          const stopped = () => resolve(undefined);
          if (ctx.signal.aborted) stopped();
          else ctx.signal.addEventListener("abort", stopped, { once: true });
        });
        bodyRunning = ctx.server.running;
        throw failure;
      },
    };
    const running = chaosRun({
      launch: { ...launchAll, scenes: ["a"] },
      connection: "fake-live",
      scenes: [late],
      signal: stop.signal,
    });
    await owner.wait(bodyStarted.arrived, "CHAOS_SCENE_STARTED", {
      cap: stageTierMs.boot,
      unless: running,
    });
    stop.abort(reason);
    const { summary } = await owner.within(running, "CHAOS_RUN");
    const [scene] = summary.scenes;
    expect({
      outcome: scene.outcome,
      code: scene.code,
      what: scene.what,
      liveRuns: scene.liveRuns,
      refusedRuns: scene.refusedRuns,
    }).toEqual({
      outcome: "not_run",
      code: "USER_STOPPED",
      what: null,
      liveRuns: 0,
      refusedRuns: 0,
    });
    expect(scene.failures).toEqual([
      { code: "STOPPED_BY_SIGNAL" },
      { code: "SCENE_LATE_FAILURE" },
    ]);
    expect(bodyRunning).toBe(true);
  });

  it("waits for the steer sent across the kill when the scene stops and records its late failure", async () => {
    const stop = new AbortController();
    const reason = new StoppedBySignal("SIGINT");
    let steerSeen = false;
    let steers = 0;
    const base = present(sceneById("g"), "scene g");
    const late = Object.assign(new Error("late"), {
      code: "STEER_LATE_FAILURE",
    });
    const wrapped = (ctx) =>
      Object.create(ctx, {
        api: {
          value: async (...request) => {
            const [method, , body] = request;
            if (method === "POST" && body?.delivery === "steer") {
              steers += 1;
              if (steers === 2) {
                steerSeen = true;
                const answer = ctx.api(...request);
                stop.abort(reason);
                await settled(answer);
                throw late;
              }
            }
            return ctx.api(...request);
          },
        },
      });
    const steerScene = { ...base, run: (ctx) => base.run(wrapped(ctx)) };
    const { summary } = await ranChaos({
      launch: { ...launchAll, scenes: ["g"] },
      connection: "fake-live",
      scenes: [steerScene],
      signal: stop.signal,
    });
    const [scene] = summary.scenes;
    expect(steerSeen).toBe(true);
    expect(scene.failures).toEqual([
      { code: "STOPPED_BY_SIGNAL" },
      { code: "STEER_LATE_FAILURE" },
    ]);
    expect(scene.outcome).toBe("not_run");
    expect(scene.cleanup).toEqual({
      serverStopped: true,
      home: "removed",
      harness: "removed",
      postgresLeft: false,
      providerRecordsFound: 0,
      providerRecordsLeft: 0,
      commandsSeen: 0,
      commandsLeft: 0,
      problems: 0,
      failures: [],
    });
  });

  it("waits for the steer sent across the kill when the kill fails and records its late failure", async () => {
    let steerSeen = false;
    let steers = 0;
    const base = present(sceneById("g"), "scene g");
    const late = Object.assign(new Error("late"), {
      code: "STEER_LATE_FAILURE",
    });
    const refusedKill = Object.assign(new Error("kill refused"), {
      code: "KILL_REFUSED",
    });
    const wrapped = (ctx) => {
      let kills = 0;
      /** @type {PromiseWithResolvers<void>} */
      const killRefused = Promise.withResolvers();
      const server = Object.create(ctx.server, {
        kill: {
          value: async () => {
            kills += 1;
            if (kills === 2) {
              killRefused.resolve();
              throw refusedKill;
            }
            return ctx.server.kill();
          },
        },
      });
      return Object.create(ctx, {
        api: {
          value: async (...request) => {
            const [method, , body] = request;
            if (method === "POST" && body?.delivery === "steer") {
              steers += 1;
              if (steers === 2) {
                steerSeen = true;
                const answer = ctx.api(...request);
                await settled(answer);
                // 두 번째 kill 전에 장면이 멈추면 kill은 오지 않는다: 그 멈춤으로 끝낸다. 둘 다 정해졌으면 먼저 적은 kill이 이긴다.
                await Promise.race([killRefused.promise, stopWait(ctx.signal)]);
                throw late;
              }
            }
            return ctx.api(...request);
          },
        },
        server: { value: server },
      });
    };
    const steerScene = { ...base, run: (ctx) => base.run(wrapped(ctx)) };
    const { summary } = await ranChaos({
      launch: { ...launchAll, scenes: ["g"] },
      connection: "fake-live",
      scenes: [steerScene],
    });
    const [scene] = summary.scenes;
    expect(steerSeen).toBe(true);
    expect(scene.failures).toEqual([
      { code: "KILL_REFUSED" },
      { code: "STEER_LATE_FAILURE" },
    ]);
    expect(scene.outcome).toBe("failed");
    expect(scene.cleanup).toEqual({
      serverStopped: true,
      home: "removed",
      harness: "removed",
      postgresLeft: false,
      providerRecordsFound: 0,
      providerRecordsLeft: 0,
      commandsSeen: 0,
      commandsLeft: 0,
      problems: 0,
      failures: [],
    });
  });

  /** 두 번째 끼워 넣기를 기다리는 `readOnWrite`에 `around`를 두른 장면 g의 결과. `cut`은 그 요청의 끝을 기다린다. */
  async function steerKillWith({ beforeSteer, around }) {
    const base = present(sceneById("g"), "scene g");
    let steers = 0;
    const cut = owner.gate();
    const wrapped = (ctx) =>
      Object.create(ctx, {
        api: {
          value: async (...request) => {
            const [method, , body] = request;
            if (method !== "POST" || body?.delivery !== "steer")
              return ctx.api(...request);
            steers += 1;
            if (steers !== 2) return ctx.api(...request);
            await beforeSteer(ctx, request);
            const answer = ctx.api(...request);
            await settled(answer);
            cut.open();
            return answer;
          },
        },
        server: {
          value: Object.create(ctx.server, {
            readOnWrite: {
              value: (read, signal) => {
                const wait = () => ctx.server.readOnWrite(read, signal);
                return steers === 2
                  ? around(wait, ctx.server, () => cut.wait(ctx.signal))
                  : wait();
              },
            },
          }),
        },
      });
    const { summary } = await ranChaos({
      launch: { ...launchAll, scenes: ["g"] },
      connection: "fake-live",
      scenes: [{ ...base, run: (ctx) => base.run(wrapped(ctx)) }],
    });
    return summary.scenes[0];
  }

  it("fails the scene when the server ends by itself while the gate is awaited to hold the steer", async () => {
    const scene = await steerKillWith({
      beforeSteer: (ctx) => ctx.server.kill(),
      // 끊긴 요청이 서버의 끝보다 먼저 장면에 보이게 한다.
      around: async (wait, _server, cut) => {
        await cut();
        await readFile(new URL(import.meta.url));
        return wait();
      },
    });
    expect(scene.failures).toEqual([
      { code: "ENDED_BEFORE_WRITE", detail: { pid: expect.any(Number) } },
    ]);
    expect(scene.outcome).toBe("failed");
  });

  it("fails the scene when the server ends by itself after the gate holds the steer", async () => {
    const scene = await steerKillWith({
      beforeSteer: async () => {},
      around: async (wait, server) => {
        const held = await wait();
        await server.kill();
        return held;
      },
    });
    expect(scene.failures).toEqual([
      { code: "ENDED_BEFORE_KILL", detail: { pid: expect.any(Number) } },
    ]);
    expect(scene.outcome).toBe("failed");
  });

  it("does not judge the steer in flight when the request is answered before the gate holds it", async () => {
    const scene = await steerKillWith({
      // 그 실행이 이미 끝났으면 서버는 끼워 넣지 않고 줄 세워 답하고, 메시지는 다음 실행이 받는다.
      beforeSteer: async (ctx, [, route]) => {
        const id = route.split("/")[3];
        const { body } = await ctx.api("GET", `/api/organizations/${id}`);
        const { id: leadId } = body.agents.find((a) => a.role === "lead");
        await ctx.api(
          "POST",
          `/api/organizations/${id}/agents/${leadId}/interrupt`,
          {}
        );
        await sceneTools.settled(ctx, { id });
      },
      around: (wait) => wait(),
    });
    expect(scene.failures).toEqual([]);
    expect(scene.observations.steerAcrossKill).toBe("answered");
    expect(scene.checks.map((c) => [c.name, c.outcome])).toEqual([
      ["accepted_then_killed_steer_reaches_run_after_restart", "passed"],
      ["steer_in_flight_when_killed_is_not_lost", "not_run"],
    ]);
    expect(scene.outcome).toBe("partial");
  });

  it("fails the scene when the server refuses the steer to be held", async () => {
    const scene = await steerKillWith({
      beforeSteer: async (_ctx, [, , message]) => {
        message.body = "";
      },
      around: (wait) => wait(),
    });
    expect(scene.failures).toEqual([
      {
        code: "UNEXPECTED_STATUS",
        detail: {
          request: "message (steer)",
          status: 422,
          error: "invalid_input",
        },
      },
    ]);
    expect(scene.observations?.steerAcrossKill ?? null).toBe(null);
    expect(scene.outcome).toBe("failed");
  });

  it("starts no database query after the scene stops", async () => {
    const stop = new AbortController();
    const reason = new StoppedBySignal("SIGINT");
    const stopped = {
      id: "a",
      title: "멈춘 뒤 조회",
      minLiveRuns: 0,
      database: "ephemeral",
      async run(ctx) {
        await sceneTools.setupOrg(ctx, "Chaos query");
        stop.abort(reason);
        await ctx.query("select 1/0");
      },
    };
    const { summary } = await ranChaos({
      launch: { ...launchAll, scenes: ["a"] },
      connection: "fake-live",
      scenes: [stopped],
      signal: stop.signal,
    });
    const [scene] = summary.scenes;
    expect(scene.failures).toEqual([{ code: "STOPPED_BY_SIGNAL" }]);
    expect(scene.outcome).toBe("not_run");
  });

  it("keeps a failure of work handed alongside that ends while the scene body still runs", async () => {
    const early = Object.assign(new Error("early"), {
      code: "ALONGSIDE_EARLY_FAILURE",
    });
    const alongsides = {
      id: "a",
      title: "함께 돌린 일의 이른 실패",
      minLiveRuns: 0,
      database: "ephemeral",
      async run(ctx) {
        ctx.alongside(async () => {
          throw early;
        });
        await sceneTools.setupOrg(ctx, "Chaos alongside");
        return { checks: [check("body_ran", true)], observations: {} };
      },
    };
    const { summary } = await ranChaos({
      launch: { ...launchAll, scenes: ["a"] },
      connection: "fake-live",
      scenes: [alongsides],
    });
    const [scene] = summary.scenes;
    expect(scene.failures).toEqual([{ code: "ALONGSIDE_EARLY_FAILURE" }]);
    expect(scene.outcome).toBe("failed");
    expect(scene.cleanup).toEqual({
      serverStopped: true,
      home: "removed",
      harness: "removed",
      postgresLeft: false,
      providerRecordsFound: 0,
      providerRecordsLeft: 0,
      commandsSeen: 0,
      commandsLeft: 0,
      problems: 0,
      failures: [],
    });
  });

  it("records work handed alongside after the scene body ended as a failure", async () => {
    const handedAfterBody = {
      id: "a",
      title: "본문 뒤 맡김",
      minLiveRuns: 0,
      database: "ephemeral",
      run(ctx) {
        ctx.alongside(async () => {
          await ctx.api("GET", "/api/organizations");
          ctx.alongside(async () => {});
        });
        return Promise.resolve({
          checks: [check("body_ran", true)],
          observations: {},
        });
      },
    };
    const { summary } = await ranChaos({
      launch: { ...launchAll, scenes: ["a"] },
      connection: "fake-live",
      scenes: [handedAfterBody],
    });
    const [scene] = summary.scenes;
    expect(scene.failures).toEqual([{ code: "HANDED_AFTER_BODY" }]);
    expect(scene.outcome).toBe("failed");
    expect(scene.cleanup).toEqual({
      serverStopped: true,
      home: "removed",
      harness: "removed",
      postgresLeft: false,
      providerRecordsFound: 0,
      providerRecordsLeft: 0,
      commandsSeen: 0,
      commandsLeft: 0,
      problems: 0,
      failures: [],
    });
  });

  /** 판정 창이 지나게 하려고 짧게 둔 창(판정 값이 아님). 조건은 늘 거짓이라 창이 곧 지난다. */
  const expiredWindowMs = 300;
  /** 본문에서 `wait`만 하는 장면. 기다림이 결과를 내지 않으면 장면은 그 기다림의 결과로 끝난다. */
  const waiting = (id, wait) => ({
    id,
    title: id,
    minLiveRuns: 0,
    database: "ephemeral",
    async run(ctx) {
      await wait(ctx);
      return { checks: [check("unreachable", true)], observations: {} };
    },
  });

  it("keeps the status and none of the text of an answer that is not JSON", async () => {
    const listener = await acquireListener(
      owner,
      () =>
        http.createServer((request, response) => {
          response.writeHead(Number(request.url?.split("/")[1]));
          response.end("PRIVATE");
        }),
      { port: 0, host: "127.0.0.1" },
      "the server answering text"
    );
    const { port } = listeningAddress(listener);
    const answered = (id, status, ask) => ({
      id,
      title: "글로 온 답",
      minLiveRuns: 0,
      database: "ephemeral",
      async run(ctx) {
        ctx.server.info.url = `http://127.0.0.1:${port}/${status}`;
        await ask(ctx);
      },
    });
    const { summary } = await ranChaos({
      launch: { ...launchAll, scenes: ["a", "b", "c"] },
      connection: "fake-live",
      scenes: [
        answered("a", 500, (ctx) => sceneTools.setupOrg(ctx, "Chaos text")),
        answered("b", 201, (ctx) => sceneTools.setupOrg(ctx, "Chaos text")),
        answered("c", 500, (ctx) => sceneTools.runsOf(ctx, { id: "org" })),
      ],
    });
    expect(summary.scenes.map((s) => [s.code, s.failures])).toEqual([
      [
        "SCENE_ERROR",
        [
          {
            code: "UNEXPECTED_STATUS",
            detail: { request: "organization", status: 500, error: null },
          },
        ],
      ],
      [
        "SCENE_ERROR",
        [
          {
            code: "ANSWER_UNREADABLE",
            cause: "SyntaxError",
            detail: { request: "POST /api/organizations", status: 201 },
          },
        ],
      ],
      [
        "SCENE_ERROR",
        [
          {
            code: "UNEXPECTED_STATUS",
            detail: { request: "runs", status: 500, error: null },
          },
        ],
      ],
    ]);
    expect(JSON.stringify(summary)).not.toContain("PRIVATE");
  });

  // 판정 창(`ms`)이 지나면 제품이 지켜야 할 일은 실패, 전제는 미실행이다. 장면 둘을 한 시험에서 차례로 돌리면 러너가 두 장면 몫이라 나눈다.
  it("reports a product invariant that times out as failed", async () => {
    const { summary } = await ranChaos({
      launch: { ...launchAll, scenes: ["a"] },
      connection: "fake-live",
      scenes: [
        waiting("a", async (ctx) =>
          sceneTools.expectState(
            ctx,
            await sceneTools.setupOrg(ctx, "Chaos invariant"),
            "복구된 깨우기가 실행됨",
            async () => false,
            { ms: expiredWindowMs }
          )
        ),
      ],
    });
    expect(summary.scenes.map((s) => [s.outcome, s.code, s.what])).toEqual([
      ["failed", "PRODUCT_INVARIANT_BROKEN", "복구된 깨우기가 실행됨"],
    ]);
  });

  it("reports a missing precondition as not run", async () => {
    const { summary } = await ranChaos({
      launch: { ...launchAll, scenes: ["b"] },
      connection: "fake-live",
      scenes: [
        waiting("b", async (ctx) =>
          sceneTools.waitForState(
            ctx,
            await sceneTools.setupOrg(ctx, "Chaos precondition"),
            "모델이 명령을 시작함",
            async () => false,
            { ms: expiredWindowMs }
          )
        ),
      ],
    });
    expect(summary.scenes.map((s) => [s.outcome, s.code, s.what])).toEqual([
      ["not_run", "WAIT_TIMEOUT", "모델이 명령을 시작함"],
    ]);
  });

  it("does not call an organization settled while a wake has no run yet", async () => {
    const { summary } = await ranChaos({
      launch: { ...launchAll, scenes: ["c"] },
      connection: "fake-live",
      scenes: [
        waiting("c", async (ctx) => {
          const org = await sceneTools.setupOrg(ctx, "Chaos settled");
          await sceneTools.settled(ctx, org);
          const paused = await ctx.api(
            "POST",
            `/api/organizations/${org.id}/pause`,
            {}
          );
          expect(paused.status).toBe(200);
          await sceneTools.say(ctx, org, "wait for the resume");
          await sceneTools.settled(ctx, org, { ms: expiredWindowMs });
        }),
      ],
    });
    expect(summary.scenes.map((s) => [s.outcome, s.code, s.what])).toEqual([
      ["not_run", "WAIT_TIMEOUT", "실행이 모두 끝남"],
    ]);
  });

  it("keeps the home and fails the scene when a provider process record cannot be recovered", async () => {
    // 대표는 끝나고 그룹의 구성원 하나만 남았다. 제품 복구는 우리 것인지 확인할 수 없어 기록을 남긴다.
    // 정리는 구성원이 쥔 연결로 끝내라고 말하고 끝도 그 연결의 닫힘으로 본다.
    const lifelines = await acquireLifelines(owner);
    const member = lifelineHolder(lifelines, "member");
    owner.own(member.end, "the group member");
    const leader = owner.ownChild(() =>
      spawn(
        process.execPath,
        [
          "-e",
          `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`${member.code} setInterval(() => {}, 1000);`)}], { stdio: "ignore" }); process.exit(0);`,
        ],
        { detached: true, stdio: "ignore" }
      )
    );
    await owner.wait(owner.observe(leader, "exit"), "CHAOS_LEADER_EXIT");
    const group = present(leader.pid, "the process id of the leader");
    await lifelines.connected("member");
    let home;
    // 남은 구성원은 시험의 작업 폴더에서 돌고 출력도 받지 않아 홈의 파일을 쥐지 않는다. 홈은 장면 서버를 쓰던 harness의 결과를 받은 뒤에만
    // 소유자가 넘겨받아, 구성원을 끈 뒤 지운다.
    const planted = {
      id: "a",
      title: "남은 프로세스",
      minLiveRuns: 0,
      database: "ephemeral",
      async run(ctx) {
        const sceneHome = ctx.home;
        home = sceneHome;
        const dir = path.join(sceneHome, "providers/opencode/processes");
        await mkdir(dir, { recursive: true });
        await writeFile(
          path.join(dir, `${group}.json`),
          JSON.stringify({
            pid: group,
            start: "0",
            group,
            boot: readFileSync(
              "/proc/sys/kernel/random/boot_id",
              "utf8"
            ).trim(),
          })
        );
        return { checks: [check("ran", true)], observations: {} };
      },
    };
    const { summary } = await ranChaos({
      launch: { ...launchAll, scenes: ["a"] },
      connection: "fake-live",
      scenes: [planted],
    });
    const madeHome = present(home, "the home of the scene");
    const [scene] = summary.scenes;
    // harness는 장면 서버의 정리(`dispose`)가 거절해도 이행하고 그 결과를 장면의 정리 칸에 적는다. 그래서 홈은 그 칸이 장면 서버의 정지와
    // harness 폴더 지우기(서버·시험용 명령의 끝을 모두 확인했을 때만 지운다)를 보이고, 홈에서 Postgres가 돌지 않음을 그 끝의 증거로도
    // 확인한 뒤에만 넘겨받는다. 확인하지 못하면 홈을 남긴다.
    expect(
      scene.cleanup,
      `the scene server using ${madeHome} was not confirmed ended, so its home is kept`
    ).toMatchObject({ serverStopped: true, harness: "removed" });
    requireHomePostgresReleased(
      madeHome,
      await owner.step("CHAOS_HOME_POSTGRES", () =>
        awaitClusterUse(homePostgres(madeHome), 0, realClock)
      )
    );
    owner.adopt(madeHome);
    expect(scene.outcome).toBe("failed");
    expect(scene.cleanup).toEqual({
      serverStopped: true,
      home: "kept",
      harness: "removed",
      postgresLeft: false,
      providerRecordsFound: 1,
      providerRecordsLeft: 1,
      commandsSeen: 0,
      commandsLeft: 0,
      problems: 0,
      failures: [],
    });
    // 사람이 정리할 수 있게 기록을 지우지 않는다.
    expect(
      entryState(
        path.join(madeHome, "providers/opencode/processes", `${group}.json`)
      )
    ).toBe("present");
  });

  it("stops waiting for a server start when the scene is aborted", async () => {
    const harnessDir = await owner.within(
      owner.make("chaos-abort-"),
      "CHAOS_FOLDER"
    );
    const home = await owner.within(
      owner.make("chaos-abort-home-"),
      "CHAOS_FOLDER"
    );
    const launched = owner.signal();
    const server = await owner.within(
      acquireSceneServer(owner, home, () =>
        chaosServer({
          home,
          harnessDir,
          connection: "fake-live",
          database: "persistent",
          readyMs: limits.serverReadyMs,
          timers: realClock,
          prepare: () => prepareSupervisor({ clock: realClock }),
          launch: (options) => {
            const tree = launchTree(options);
            launched.fire();
            return tree;
          },
        })
      ),
      "CHAOS_SCENE_SERVER"
    );
    // 서버 프로그램을 띄운 뒤 중단한다. 멈춘 이유는 시작 실패가 아니라 그 중단의 이유 그대로다. 준비 대기(`readyMs`)까지 갔다면
    // 시작 실패("not ready in time")로 끝나므로 이유가 다르다. 준비를 취소할 수 없어 시작은 취소 없는 `boot` 단계다.
    const scene = new AbortController();
    const starting = owner.acquire(
      () => server.start(scene.signal),
      "ends by itself",
      "the server start",
      { cap: stageTierMs.boot }
    );
    await owner.wait(launched.arrived, "CHAOS_SERVER_LAUNCHED", {
      unless: starting,
    });
    const reason = new Error("scene aborted");
    scene.abort(reason);
    expect(await owner.rejection(starting, "CHAOS_SERVER_START")).toBe(reason);
    expect(server.running).toBe(false);
  });
});

// dispose는 홈 지우기를 확인하지 못해도 거절하지 않고 `home: "unconfirmed"`를 돌려주므로 놓기(`acquireSceneServer`)가 그 끝을 보고 실패해야 한다.
// 실제 서버 없이 가짜 dispose로 보고, 정리를 시험이 닫는 시험 대상 회차로 그 실패와 남긴 폴더를 본다.
describe("scene server cleanup", () => {
  /**
   * 시험이 닫는 회차와 그 harness 폴더·홈. 폴더는 실행 단위 폴더(`testRunFolder()`) 아래에 만든다: 정리가 남긴 폴더는 모든
   * worker가 끝난 뒤 시험 cluster의 정리가 지운다. 가짜 서버라 놓기는 기본 단계 상한이다.
   */
  const testedScene = async (dispose) => {
    const { owner: tested, cleanup } = testedRound(owner, realClock, "quick");
    const harnessDir = await tested.within(
      tested.make("chaos-cleanup-harness-", testRunFolder()),
      "CHAOS_FOLDER"
    );
    const home = await tested.within(
      tested.make("chaos-cleanup-home-", testRunFolder()),
      "CHAOS_FOLDER"
    );
    await tested.within(
      acquireSceneServer(tested, home, () => ({ dispose }), stageTierMs.step),
      "CHAOS_SCENE_SERVER"
    );
    return { cleanup, harnessDir, home };
  };

  it("fails the cleanup and keeps the folders when the scene server did not confirm its home's removal", async () => {
    const { cleanup, harnessDir, home } = await testedScene(async () => ({
      home: /** @type {FolderEnd} */ ("unconfirmed"),
    }));
    await expect(cleanup("passed")()).rejects.toEqual(
      failureOf(SceneHomeFailure, {
        detail: { code: "HOME_NOT_REMOVED", home, end: "unconfirmed" },
      })
    );
    expect(entryState(harnessDir)).toBe("present");
  });

  it("fails the cleanup with the dispose failure and keeps the folders when dispose itself fails", async () => {
    const disposeFailure = new Error("the scene server did not stop");
    const { cleanup, harnessDir } = await testedScene(() =>
      Promise.reject(disposeFailure)
    );
    await expect(cleanup("passed")()).rejects.toBe(disposeFailure);
    expect(entryState(harnessDir)).toBe("present");
  });

  it(
    "still disposes of the scene server when it cannot open what tells the end of its Postgres",
    needs("fifo"),
    async () => {
      let disposed = 0;
      const { cleanup, harnessDir, home } = await testedScene(async () => {
        disposed += 1;
        return { home: /** @type {FolderEnd} */ ("kept") };
      });
      // 통로가 있을 폴더의 자리에 파일이 있어 "없음"이 아닌 오류로 열리지 않는다.
      await owner.step("CHAOS_FOLDER", () =>
        writeFile(path.join(home, "postgres.owner"), "")
      );
      await expect(cleanup("passed")()).rejects.toEqual(
        failureOf(AggregateError, {
          errors: [
            expect.objectContaining({ code: "ENOTDIR" }),
            failureOf(SceneHomeFailure, {
              detail: { code: "HOME_NOT_REMOVED", home, end: "kept" },
            }),
          ],
        })
      );
      expect(disposed).toBe(1);
      expect(entryState(harnessDir)).toBe("present");
    }
  );

  /**
   * 실제 장면 서버를 띄운다. 임시 DB는 이 시험의 임시 폴더에 생긴다.
   * @param {"persistent" | "ephemeral"} database
   */
  const startedScene = async (database) => {
    const temp = await owner.within(owner.make("bbjb-ct-"), "CHAOS_FOLDER");
    owner.restore(() => {
      vi.unstubAllEnvs();
    }, "restoring the environment");
    vi.stubEnv("TMPDIR", temp);
    const clusters = ownTemporaryClusters(owner, temp);
    const harnessDir = await owner.within(
      owner.make("chaos-temporary-"),
      "CHAOS_FOLDER"
    );
    const home = path.join(harnessDir, "home");
    await owner.step("CHAOS_FOLDER", () => mkdir(home));
    const server = await owner.within(
      acquireSceneServer(owner, home, () =>
        chaosServer({
          home,
          harnessDir,
          connection: "fake-live",
          database,
          readyMs: limits.serverReadyMs,
          timers: realClock,
          prepare: () => prepareSupervisor({ clock: realClock }),
          launch: launchTree,
        })
      ),
      "CHAOS_SCENE_SERVER"
    );
    await owner.step("CHAOS_SERVER_START", (signal) => server.start(signal), {
      cap: stageTierMs.boot,
      cancel: { endMs: limits.cleanupMs },
    });
    const [made, ...others] =
      database === "persistent" ? [homePostgres(home)] : clusters.dataDirs();
    expect(others).toEqual([]);
    const dataDir = present(made, "the Postgres of the scene");
    const seen = watchClusterUse(owner, { dataDir });
    return { server, clusters, dataDir, seen };
  };
  const killed = (/** @type {{ kill: () => Promise<unknown> }} */ server) =>
    owner.step("CHAOS_SERVER_KILLED", () => server.kill());
  const disposal = { cap: limits.cleanupMs };

  it(
    "removes the temporary Postgres of a killed server",
    needs("fifo"),
    async () => {
      const { server, clusters, seen } = await startedScene("ephemeral");
      await killed(server);
      await owner.step("CHAOS_SCENE_DISPOSE", () => server.dispose(), disposal);
      expect(seen()).toEqual({ state: "released" });
      expect(clusters.dataDirs()).toEqual([]);
    }
  );

  // 감독 실행기가 놓는 때는 정할 수 없다. 이 시험이 같은 통로를 함께 쥐고, 정리가 기다리기 시작한 뒤에 놓는다.
  // 놓이기를 기다리는 시한은 시험이 움직인다: 쥐고 있는 동안에는 지나지 않는다.
  it.each(/** @type {const} */ (["persistent", "ephemeral"]))(
    "waits until the folder of a killed server's %s Postgres is let go, and removes it",
    needs("fifo"),
    async (database) => {
      const { server, dataDir, seen } = await startedScene(database);
      const held = owner.acquire(
        () => ({ fd: openSync(`${dataDir}.owner/alive`, "r+") }),
        async ({ fd }) => closeSync(fd),
        "the pipe held with Postgres"
      );
      await killed(server);
      const waits = owner.signal();
      const clock = manualClock();
      looks.waitClock = clock;
      looks.onWait = (looked) => {
        if (looked === dataDir) waits.fire();
      };
      owner.atClose(() => {
        looks.onWait = undefined;
        looks.waitClock = undefined;
      });
      const disposing = owner.acquire(
        () => server.dispose(),
        "ends by itself",
        "the disposal of the scene server",
        disposal
      );
      await owner.wait(waits.arrived, "CHAOS_RELEASE_AWAITED", {
        unless: disposing,
      });
      await owner.step("CHAOS_RELEASE_AWAITED", () =>
        clock.whenOnlyScheduled(10)
      );
      expect(seen()).toEqual({ state: "held" });
      expect(entryState(dataDir)).toBe("present");
      await owner.end(held);
      expect(
        await owner.step("CHAOS_SUPERVISOR_LET_GO", () =>
          awaitClusterUse(dataDir, clusterReleaseMs, realClock)
        )
      ).toEqual({ state: "released" });
      clock.advance(10);
      expect(
        await owner.within(disposing, "CHAOS_SCENE_DISPOSE")
      ).toMatchObject({
        postgres: database === "persistent",
        home: "removed",
      });
      expect(entryState(dataDir)).toBe("absent");
    }
  );

  it(
    "fails the cleanup when the product left the temporary Postgres of a killed server",
    needs("fifo"),
    async () => {
      const { server, clusters, dataDir } = await startedScene("ephemeral");
      await killed(server);
      // 증거가 없으면 놓였는지 볼 수 없어, 제품은 폴더를 남기고 알리기만 한다. 되돌려 두면 이 시험의 정리가 다시 치운다.
      const evidence = `${dataDir}.owner/alive`;
      const aside = `${dataDir}.aside`;
      const moved = await owner.within(
        owner.acquire(
          async () => {
            await rename(evidence, aside);
            return { back: () => rename(aside, evidence) };
          },
          ({ back }) => back(),
          "the moved evidence"
        ),
        "CHAOS_FOLDER"
      );
      const disposing = owner.acquire(
        () => server.dispose(),
        "ends by itself",
        "the disposal of the scene server",
        disposal
      );
      const failure = await owner.rejection(disposing, "CHAOS_SCENE_DISPOSE");
      await owner.end(moved);
      expect(failure).toEqual(
        failureOf(ChaosServerFailure, {
          detail: { code: "TEMPORARY_POSTGRES_KEPT", dataDirs: [dataDir] },
        })
      );
      expect(clusters.dataDirs()).toEqual([dataDir]);
    }
  );

  it("removes the folders once the scene server removed its home", async () => {
    /** @type {string | undefined} */
    let removed;
    const { cleanup, harnessDir, home } = await testedScene(async () => {
      await removeFolderWithin(present(removed, "the home of the scene"));
      return { home: /** @type {FolderEnd} */ ("removed") };
    });
    removed = home;
    await cleanup("passed")();
    expect(entryState(harnessDir)).toBe("absent");
  });
});
