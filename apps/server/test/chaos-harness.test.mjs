// 실모델 장애 검사(scripts/chaos-live.mjs)의 자동 검사. 실제 모델은 부르지 않는다.
// 실행 허용 차단, 예산 제한, 결과 판정, 증거 검사, 그리고 가짜 연결·임시 홈·임시 DB로 강제 종료·시간 초과·중단 뒤 정리를 본다.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  LaunchRefused,
  claimLiveRun,
  createLedger,
  gateConnection,
  maxOverlap,
  parseLaunch,
  writeBudget,
} from "../../../scripts/live/chaos-budget.mjs";
import {
  chaosTestRun,
  exitCodeOf,
  runChaos,
  sanitizeEvidence,
  writeEvidence,
} from "../../../scripts/live/chaos-run.mjs";
import {
  check,
  judgeConcurrency,
  judgeRestart,
  sceneOutcome,
  sceneTools,
  scenes,
  steerKillChecks,
} from "../../../scripts/live/chaos-scenes.mjs";
import {
  chaosEnvironment,
  chaosServer,
  folderOutcome,
  scrubEnvironment,
} from "../../../scripts/live/chaos-server.mjs";
import {
  matchingPids,
  pgrepLimitMs,
} from "../../../scripts/live/processes.mjs";
import { attemptAll, settled } from "@babojubot/contracts";
import {
  launchTree,
  prepareSupervisor,
  preparingProcessMs,
  realClock,
  treeStopMs,
} from "@babojubot/process";
import { acquireLifelines } from "@babojubot/process/lifelines";
import {
  drivenTestFolders,
  failureOf,
  testFolders,
} from "@babojubot/process/testing";
import {
  entryState,
  outerMarginMs,
  within,
} from "@babojubot/process/test-support";
import {
  awaitedLater,
  folderRemoveMs,
  lifelineHolder,
  removeFolderWithin,
} from "@babojubot/process/test-cleanup";
import { embeddedReleaseMs } from "@babojubot/db/admin";
import {
  embeddedStartWaitMs,
  ephemeralClusterWaitMs,
} from "@babojubot/db/testing";
import { testRunFolder } from "@babojubot/process/run-folder";
import { recordRecoveryMs } from "@babojubot/runtime/testing";
import {
  childServerReadyMs,
  migrationAllowanceMs,
  workspaceFolderMs,
} from "./support.ts";

const owner = testFolders();

const ids = scenes.map((s) => s.id);
const launchAll = { scenes: ids, maxLiveRuns: 24 };
const sceneById = (id) => scenes.find((s) => s.id === id);

/**
 * 홈을 지운 뒤에도 쓴다: `pg_ctl status`는 데이터 폴더가 없으면 "돌지 않음"으로 답해 지운 폴더를 쥔 채 도는 postmaster를 놓친다.
 * @param {string} home
 */
const confirmHomePostgresEnded = (home) => {
  const left = matchingPids(
    path.join(home, "postgres").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  );
  if (left.length)
    throw new Error(
      `Postgres of ${home} is still running (${left.join(", ")})`
    );
};

/**
 * harness가 들일 수 없는 시험 상한(이름 합). 장면 서버 하나의 준비는 자식 node 불러오기, 임시 cluster 얻기, 내장 Postgres 시작,
 * 마이그레이션, 서버 시작이고, 남은 DB 다시 열기는 영구 DB(시작·마이그레이션·닫기)와 임시 DB(cluster 얻기·시작·마이그레이션·닫기) 중 긴
 * 쪽이다. 기록 하나의 복구는 runtime 시험 도움(`recordRecoveryMs`)이다. 러너 시한의 바깥 여유는 `outerMarginMs`다.
 */
const chaosBounds = {
  prepareMs: preparingProcessMs,
  // 장면 서버는 임시 DB와 영구 DB를 모두 쓴다. 장면마다 가르지 않고 가장 긴 쪽(임시 DB)으로 센다.
  serverReadyMs: childServerReadyMs("ephemeral"),
  treeStopMs,
  databaseReopenMs: Math.max(
    embeddedStartWaitMs + migrationAllowanceMs + embeddedReleaseMs(true),
    ephemeralClusterWaitMs +
      embeddedStartWaitMs +
      migrationAllowanceMs +
      embeddedReleaseMs(false)
  ),
  recordRecoveryMs,
  marginMs: outerMarginMs,
};
const chaosRun = chaosTestRun(chaosBounds, { scenes: 1 });
/** 서버 시작 횟수가 늘기를 기다리는 상한: 시작은 실행기 준비(`prepareMs`)를 마친 뒤에야 띄우고 센다. */
const startedWithinMs = chaosBounds.prepareMs;

/**
 * 장면 서버 정리(`dispose`)의 놓기 기한. 대표를 이미 끝낸 중단된 시작 하나뿐이라 서버 정지는 바로 돌아오고, 프로바이더 기록은 가짜 연결이라 없어 세지 않는다.
 * 항은 차례로 남은 영구 DB 열기(남은 Postgres 멈추기와 `pg_ctl start`)·마이그레이션·영구 DB 닫기·띄운 트리 하나 끄기·홈 지우기·홈의 Postgres 확인이다.
 * 넘기면 끝을 확인하지 못한 것으로 실패하고 폴더를 남긴다(fail closed).
 */
const sceneServerReleaseMs =
  embeddedStartWaitMs +
  migrationAllowanceMs +
  embeddedReleaseMs(true) +
  treeStopMs +
  folderRemoveMs +
  pgrepLimitMs +
  outerMarginMs;

/**
 * @typedef {import("../../../scripts/live/chaos-server.mjs").FolderEnd} FolderEnd
 * @typedef {{ dispose: () => Promise<{ home: FolderEnd }> }} SceneServer
 * @typedef {Pick<import("@babojubot/process/test-cleanup").ResourceOwner, "acquire">} SceneOwner
 */

/** @typedef {{ code: "HOME_NOT_REMOVED", home: string, end: FolderEnd } | { code: "HOME_STILL_THERE", home: string }} SceneHomeDetail */

/** @param {SceneHomeDetail} detail */
function sceneHomeMessage(detail) {
  switch (detail.code) {
    case "HOME_NOT_REMOVED":
      return `the scene server did not remove its home ${detail.home} (${detail.end})`;
    case "HOME_STILL_THERE":
      return `the scene home ${detail.home} is still there although the scene server removed it`;
  }
}

/** 장면 서버의 놓기(`acquireSceneServer`)가 홈 지우기를 확인하지 못했다. */
class SceneHomeFailure extends Error {
  name = "SceneHomeFailure";
  /** @param {SceneHomeDetail} detail */
  constructor(detail) {
    super(sceneHomeMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * `create`는 서버를 만들기만 한다. 놓기는 dispose가 돌려준 홈의 끝과 그 홈의 Postgres를 함께 보고, 확인하지 못하면 소유자가 폴더를 하나도 지우지 않는다.
 * @type {<S extends SceneServer>(by: SceneOwner, home: string, create: () => S, releaseMs?: number) => import("@babojubot/process/test-cleanup").Acquiring<S>}
 */
function acquireSceneServer(
  by,
  home,
  create,
  releaseMs = sceneServerReleaseMs
) {
  return by.acquire(
    async () => create(),
    async (server, deadline) => {
      const { home: end } = await deadline.within(
        server.dispose(),
        "disposing the scene server"
      );
      await attemptAll([
        () => {
          if (!folderOutcome(end).removed)
            throw new SceneHomeFailure({ code: "HOME_NOT_REMOVED", home, end });
          if (entryState(home) === "present")
            throw new SceneHomeFailure({ code: "HOME_STILL_THERE", home });
        },
        () => confirmHomePostgresEnded(home),
      ]);
    },
    "the scene server",
    { releaseMs }
  );
}

describe("chaos harness launch", () => {
  it("refuses live calls without --allow-live, in CI, with --record, and with a bad budget or scene", () => {
    const refused = (argv, env = {}) => {
      expect(() => parseLaunch(argv, env, ids)).toThrow(LaunchRefused);
    };
    refused([]);
    refused(["--scenes=a"]);
    refused(["--allow-live"], { CI: "true" });
    refused(["--allow-live"], { GITHUB_ACTIONS: "true" });
    refused(["--allow-live", "--record"]);
    refused(["--allow-live", "--scenes=z"]);
    for (const value of ["0", "25", "-1", "1.5", "abc", "2e1"])
      refused(["--allow-live"], { BABOJUBOT_CHAOS_MAX_LIVE_RUNS: value });
    // 비용을 확인할 수 없는 모델은 고르지 못한다. 제품의 무료 모델 선택만 쓴다.
    refused(["--allow-live"], { BABOJUBOT_CHAOS_MODEL: "opencode/some-model" });
    refused(["--allow-live"], {
      BABOJUBOT_CHAOS_ALT_MODEL: "opencode/other-model",
    });
  });

  it("accepts an explicit permission with a budget up to 24 and keeps the scene order", () => {
    expect(parseLaunch(["--allow-live"], { CI: "false" }, ids)).toMatchObject({
      scenes: ids,
      maxLiveRuns: 24,
    });
    expect(
      parseLaunch(
        ["--allow-live", "--scenes=c,a"],
        { BABOJUBOT_CHAOS_MAX_LIVE_RUNS: "10" },
        ids
      )
    ).toMatchObject({ scenes: ["a", "c"], maxLiveRuns: 10 });
  });
});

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
   * @param {{ status: string, reason: string | null }} [readiness]
   */
  async function gated(budget, readiness = { status: "ready", reason: null }) {
    const dir = await owner.within(
      owner.make("chaos-gate-"),
      workspaceFolderMs,
      "the gate folder was not made"
    );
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
        adapter: {
          capabilities: {},
          checkReadiness: async () => readiness,
          async execute(request) {
            const file = path.join(dir, `${request.identity.runId}.token`);
            seen.push({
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
      { live: true, brief: "brief", ...files }
    );
    const run = (n, signal = new AbortController().signal) =>
      connection.adapter.execute(
        {
          identity: { runId: `run-${n}` },
          access: { token: `token-${n}` },
          instructions: [],
          context: {},
          previousSession: null,
          wakeReasons: [],
          model: null,
        },
        { signal, emit: async () => {} }
      );
    return { dir, run, seen, ledger: createLedger(files.ledgerFile) };
  }

  it("starts no live run beyond the total budget and keeps the token in a 0600 file only while it runs", async () => {
    const g = await gated({
      scene: "a",
      maxLiveRuns: 2,
      sceneMaxRuns: 4,
      deadlineAt: Date.now() + 60_000,
    });
    const results = [await run(g, 1), await run(g, 2), await run(g, 3)];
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
    await run(g, 1);
    await run(g, 2);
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
    expect((await run(g, 1)).stopReason).toBe("failed");
    expect(g.seen).toEqual([]);
    expect(g.ledger.read().map((e) => [e.kind, e.reason ?? null])).toEqual([
      ["refused", "no_free_model"],
    ]);
  });

  it("ends a run cancelled during the free-model check as cancelled, not as a refusal", async () => {
    // 서버 재시작 장면은 다시 대기한 깨우기를 받은 실행을 확인하자마자 중단한다. 그 중단이 준비 확인 중에 오면
    // 확인은 실패로 돌아오지만, 그것은 비용 경계의 거절이 아니라 시작 전 취소다.
    const dir = await owner.within(
      owner.make("chaos-gate-"),
      workspaceFolderMs,
      "the gate folder was not made"
    );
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
    let executed = false;
    const connection = gateConnection(
      {
        id: "live",
        adapter: {
          capabilities: {},
          async checkReadiness(signal) {
            controller.abort({ type: "cancel", reason: "owner_interrupt" });
            return signal.aborted
              ? { status: "not_ready", reason: "check_failed" }
              : { status: "ready", reason: null };
          },
          async execute() {
            executed = true;
            throw new Error("must not start");
          },
        },
      },
      { live: true, brief: "brief", ...files }
    );
    const result = await connection.adapter.execute(
      {
        identity: { runId: "run-1" },
        access: { token: "token-1" },
        instructions: [],
        context: {},
        previousSession: null,
        wakeReasons: [],
        model: null,
      },
      { signal: controller.signal, emit: async () => {} }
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
    expect((await run(g, 1)).stopReason).toBe("completed");
    const cancelled = new AbortController();
    cancelled.abort({ type: "cancel", reason: "owner_interrupt" });
    const result = await g.run(2, cancelled.signal);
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
    expect(good.checks.every((c) => c.outcome === "passed")).toBe(true);
    expect(good.newRunId).toBe(uuid(2));
    const twice = restart([
      started(1, [10]),
      finished(1, "server_restart", [10]),
      finished(1, "server_restart", [10]),
      started(2, [10]),
      started(3, [10]),
    ]);
    expect(twice.checks.map((c) => c.outcome)).toEqual([
      "failed",
      "passed",
      "failed",
    ]);
    const lost = restart([started(1, [10]), finished(1, "server_restart", [])]);
    expect(lost.checks.map((c) => c.outcome)).toEqual([
      "passed",
      "failed",
      "failed",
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
      inFlightSaved: true,
      inFlightSettledBeforeKill: false,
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
        inFlightSettledBeforeKill: true,
      })
    ).toEqual([
      ["accepted_then_killed_steer_reaches_run_after_restart", "not_run"],
      ["steer_in_flight_when_killed_is_not_lost", "not_run"],
    ]);
    expect(outcomes({ ...hit, inFlightSaved: false })[1]).toEqual([
      "steer_in_flight_when_killed_is_not_lost",
      "not_run",
    ]);
    expect(
      outcomes({ ...hit, acceptedRecovered: false, inFlightRecovered: false })
    ).toEqual([
      ["accepted_then_killed_steer_reaches_run_after_restart", "failed"],
      ["steer_in_flight_when_killed_is_not_lost", "failed"],
    ]);
    for (const c of steerKillChecks({
      source: "live",
      ...hit,
      acceptedBeforeKill: false,
    }))
      if (c.outcome === "not_run") expect(c.reason).toEqual(expect.any(String));
  });

  it("never reports a result with a skipped check as a full pass", () => {
    const passed = check("x", true);
    const failed = check("y", false);
    const skipped = check("z", null, { reason: "why" });
    expect(() => check("z", null)).toThrow();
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
      workspaceFolderMs,
      "the evidence folder was not made"
    );
    const dir = path.join(parent, "run");
    const { file } = await writeEvidence(dir, { outcome: "passed" }, new Set());
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

/** 남은 프로세스 시험에서 그룹 대표가 끝나기를 기다리는 상한. 셀 수 없음: 자식 하나를 띄우고 바로 끝나는 node. 덮는 것: 그 node의 시작과 끝. */
const leaderEndMs = 10_000;
/** 남은 프로세스 시험에서 그룹 구성원의 연결을 기다리는 상한. 셀 수 없음: 대표가 띄운 node의 시작과 연결. 덮는 것: 같은 컴퓨터의 루프백 연결. */
const memberConnectMs = 10_000;
/** 시간 초과 시험의 장면 시한: 시간 초과를 내려고 정상 길보다 짧게 둔 값이다(판정 값이 아님). */
const hangSceneMs = 30_000;
const hangRun = chaosTestRun(chaosBounds, { scenes: 1, sceneMs: hangSceneMs });
/** 장면 본문은 멈춤을 받으면 기다림을 그 이유로 거절하며 빠져나온다. */
const stopWait = (signal) =>
  new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
  });

// 시험마다 장면 하나를 시작한다(건너뛸 장면은 시작 전 검사가 정한다). 러너 시한은 그 장면의 정상 길로 센 시한 합이다(`chaosRun`).
describe("chaos harness on a fake connection", () => {
  // 가짜 연결은 프로그램을 띄우지 않으므로 b의 프로세스 정리 검사만 미실행이다.
  // 장면은 서버를 끝내거나 실행을 멈추기 전에 그 실행이 실행기에 닿기를 기다린다(준비 확인에 시간이 들어 기다리지 않으면 수가 준다). 그래서 실행 수는 b·c가 2(첫 실행·복구 뒤), g가 3(두 번째 재시작 뒤까지)이다.
  it.each([
    {
      id: "b",
      serverStarts: 2,
      liveRuns: 2,
      notPassed: [
        ["old_run_processes_cleaned_after_restart", "not_run", "fake"],
        [
          "old_provider_process_and_record_cleaned_after_restart",
          "not_run",
          "fake",
        ],
      ],
      passed: [],
      outcomes: ["partial"],
      summaryOutcomes: ["incomplete"],
      steerAcrossKill: [undefined],
    },
    {
      id: "c",
      serverStarts: 2,
      liveRuns: 2,
      notPassed: [],
      passed: [],
      outcomes: ["passed"],
      summaryOutcomes: ["passed"],
      steerAcrossKill: [undefined],
    },
    {
      id: "g",
      serverStarts: 3,
      liveRuns: 3,
      notPassed: [],
      // 수락 직후 강제 종료에도 메시지는 복구 뒤 실행이 받는다.
      passed: ["accepted_then_killed_steer_reaches_run_after_restart"],
      outcomes: ["passed", "partial"],
      summaryOutcomes: ["passed", "incomplete"],
      steerAcrossKill: ["answered", "cut", null],
    },
  ])(
    "kills the separate server with SIGKILL, restarts it on the same home and database, and checks scene $id",
    async ({
      id,
      serverStarts,
      liveRuns,
      notPassed,
      passed,
      outcomes,
      summaryOutcomes,
      steerAcrossKill,
    }) => {
      const { summary, secrets } = await runChaos({
        launch: { ...launchAll, scenes: [id] },
        connection: "fake-live",
        scenes: [sceneById(id)],
        limits: chaosRun.limits,
      });
      const [scene] = summary.scenes;
      expect(scene.serverStarts).toBe(serverStarts);
      // 전달 중 강제 종료는 요청 뒤 곧 끝내므로 서버가 메시지를 저장하기 전에 끝날 수 있다. 그때는 미실행이고 실패는 아니다.
      expect(
        scene.checks
          .filter((x) => x.outcome !== "passed")
          .filter(
            (x) =>
              !(
                x.name === "steer_in_flight_when_killed_is_not_lost" &&
                x.outcome === "not_run"
              )
          )
          .map((x) => [x.name, x.outcome, x.source])
      ).toEqual(notPassed);
      for (const name of passed)
        expect(scene.checks).toContainEqual(
          expect.objectContaining({ name, outcome: "passed" })
        );
      expect(scene.cleanup).toMatchObject({
        serverStopped: true,
        home: "removed",
        providerRecordsLeft: 0,
        commandPidsLeft: 0,
        problems: 0,
      });
      expect(steerAcrossKill).toContain(scene.observations.steerAcrossKill);
      expect(outcomes).toContain(scene.outcome);
      expect(summaryOutcomes).toContain(summary.outcome);
      expect(summary).toMatchObject({
        overrunSeconds: 0,
        timeLimitExceeded: false,
      });
      expect(scene.liveRuns).toBe(liveRuns);
      expect(summary.liveRuns).toBe(liveRuns);
      // 등록된 비밀값(토큰·메시지 본문·DB 주소)은 증거에 남지 않는다.
      expect(secrets.size).toBeGreaterThan(0);
      expect(sanitizeEvidence(summary, secrets).evidenceCheck.clean).toBe(true);
    },
    chaosRun.runnerMs
  );

  it(
    "stops a scene at its time limit after a forced kill and cleans the server, database, and home",
    async () => {
      /** @type {string | undefined} */
      let home;
      const hang = {
        id: "a",
        title: "시간 초과",
        minLiveRuns: 1,
        database: "persistent",
        async run(ctx) {
          home = ctx.home;
          const org = await sceneTools.setupOrg(ctx, "Chaos hang");
          await sceneTools.startLongRun(ctx, org);
          // 서버만 강제로 끝낸다. 내장 DB는 남는다.
          await ctx.server.kill();
          await stopWait(ctx.signal);
        },
      };
      const { summary } = await runChaos({
        launch: { ...launchAll, scenes: ["a"] },
        connection: "fake-live",
        scenes: [hang],
        // 장면 시한은 장면 전체(서버 시작·내장 DB 초기화·조직 생성·실행 시작 포함)에 걸리는 하네스의 계약이라 준비와 떼어 잴 수 없다. 이
        // 장면은 시한까지 끝나지 않으므로 시한이 곧 본문 시간이다(`hangSceneMs`). 러너 시한은 그 뒤의 넘침과 정리를 더한 합이다(`hangRun`).
        limits: hangRun.limits,
      });
      if (home === undefined) throw new Error("the scene did not run");
      const [scene] = summary.scenes;
      expect(scene).toMatchObject({
        outcome: "failed",
        code: "SCENE_TIME_LIMIT",
        liveRuns: 1,
      });
      expect(scene.cleanup).toMatchObject({
        serverStopped: true,
        home: "removed",
        postgresLeft: true,
        problems: 0,
      });
      confirmHomePostgresEnded(home);
      expect(entryState(home)).toBe("absent");
    },
    hangRun.runnerMs + pgrepLimitMs
  );

  it(
    "stops new live runs once the budget is used and leaves later scenes not run",
    async () => {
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
      const { summary } = await runChaos({
        launch: { ...launchAll, scenes: ["a", "b"], maxLiveRuns: 1 },
        connection: "fake-live",
        scenes: [twoRuns, sceneById("b")],
        limits: chaosRun.limits,
      });
      const [first, second] = summary.scenes;
      expect(first).toMatchObject({
        outcome: "not_run",
        liveRuns: 1,
        refusedRuns: 1,
      });
      expect(first.code).toBe("BUDGET_REFUSED");
      expect(second).toMatchObject({
        outcome: "not_run",
        code: "BUDGET_SHORT",
      });
      expect(summary.outcome).toBe("incomplete");
      expect(first.cleanup).toMatchObject({
        serverStopped: true,
        home: "removed",
      });
      // 두 번째 장면은 시작 전 검사(예산 부족)가 건너뛰므로 시작하는 장면은 하나다.
    },
    chaosRun.runnerMs
  );

  it(
    "cleans up and leaves every remaining scene not run when the owner interrupts",
    async () => {
      const stop = new AbortController();
      const interrupted = {
        id: "a",
        title: "중단",
        minLiveRuns: 1,
        database: "ephemeral",
        async run(ctx) {
          const org = await sceneTools.setupOrg(ctx, "Chaos interrupt");
          await sceneTools.startLongRun(ctx, org);
          stop.abort(new Error("user interrupt"));
          await stopWait(ctx.signal);
        },
      };
      const { summary } = await runChaos({
        launch: { ...launchAll, scenes: ["a", "b"] },
        connection: "fake-live",
        scenes: [interrupted, sceneById("b")],
        signal: stop.signal,
        limits: chaosRun.limits,
      });
      expect(summary.scenes.map((s) => [s.outcome, s.code])).toEqual([
        ["not_run", "USER_STOPPED"],
        ["not_run", "USER_STOPPED"],
      ]);
      expect(summary.scenes[0].cleanup).toMatchObject({
        serverStopped: true,
        home: "removed",
        problems: 0,
      });
      // 두 번째 장면은 시작 전 검사(사용자 중단)가 건너뛰므로 시작하는 장면은 하나다.
    },
    chaosRun.runnerMs
  );

  it(
    "waits for a stopped scene body to end before cleanup and records its late failure",
    async () => {
      const stop = new AbortController();
      const reason = Object.assign(new Error("user interrupt"), {
        code: "USER_STOPPED",
      });
      /** @type {PromiseWithResolvers<void>} */
      const bodyStarted = Promise.withResolvers();
      let bodyRunning;
      const late = {
        id: "a",
        title: "본문 끝",
        minLiveRuns: 0,
        database: "ephemeral",
        async run(ctx) {
          await sceneTools.setupOrg(ctx, "Chaos late");
          bodyStarted.resolve();
          await new Promise((resolve) => {
            const stopped = () => resolve(undefined);
            if (ctx.signal.aborted) stopped();
            else ctx.signal.addEventListener("abort", stopped, { once: true });
          });
          bodyRunning = ctx.server.running;
          throw Object.assign(new Error("late"), {
            code: "SCENE_LATE_FAILURE",
          });
        },
      };
      const running = awaitedLater(
        runChaos({
          launch: { ...launchAll, scenes: ["a"] },
          connection: "fake-live",
          scenes: [late],
          signal: stop.signal,
          limits: chaosRun.limits,
        })
      );
      await bodyStarted.promise;
      stop.abort(reason);
      const { summary } = await running;
      const [scene] = summary.scenes;
      expect(scene).toMatchObject({
        outcome: "not_run",
        code: "USER_STOPPED",
      });
      expect(scene.failures).toEqual([
        { code: "USER_STOPPED" },
        { code: "SCENE_LATE_FAILURE" },
      ]);
      expect(bodyRunning).toBe(true);
    },
    chaosRun.runnerMs
  );

  it(
    "waits for the steer sent across the kill when the scene stops and records its late failure",
    async () => {
      const stop = new AbortController();
      const reason = Object.assign(new Error("user interrupt"), {
        code: "USER_STOPPED",
      });
      let steerSeen = false;
      let steers = 0;
      const base = sceneById("g");
      if (base === undefined) throw new Error("scene g is missing");
      const wrapped = (ctx) =>
        Object.create(ctx, {
          api: {
            value: async (method, route, body) => {
              if (method === "POST" && body?.delivery === "steer") {
                steers += 1;
                if (steers === 2) {
                  steerSeen = true;
                  const answer = ctx.api(method, route, body);
                  stop.abort(reason);
                  await settled(answer);
                  throw Object.assign(new Error("late"), {
                    code: "STEER_LATE_FAILURE",
                  });
                }
              }
              return ctx.api(method, route, body);
            },
          },
        });
      const steerScene = { ...base, run: (ctx) => base.run(wrapped(ctx)) };
      const { summary } = await runChaos({
        launch: { ...launchAll, scenes: ["g"] },
        connection: "fake-live",
        scenes: [steerScene],
        signal: stop.signal,
        limits: chaosRun.limits,
      });
      const [scene] = summary.scenes;
      expect(steerSeen).toBe(true);
      expect(scene.failures).toEqual([
        { code: "USER_STOPPED" },
        { code: "STEER_LATE_FAILURE" },
      ]);
      expect(scene.outcome).toBe("not_run");
      expect(scene.cleanup).toMatchObject({
        serverStopped: true,
        problems: 0,
      });
    },
    chaosRun.runnerMs
  );

  it(
    "waits for the steer sent across the kill when the kill fails and records its late failure",
    async () => {
      let steerSeen = false;
      let steers = 0;
      const base = sceneById("g");
      if (base === undefined) throw new Error("scene g is missing");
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
                throw Object.assign(new Error("kill refused"), {
                  code: "KILL_REFUSED",
                });
              }
              return ctx.server.kill();
            },
          },
        });
        return Object.create(ctx, {
          api: {
            value: async (method, route, body) => {
              if (method === "POST" && body?.delivery === "steer") {
                steers += 1;
                if (steers === 2) {
                  steerSeen = true;
                  const answer = ctx.api(method, route, body);
                  await settled(answer);
                  await killRefused.promise;
                  throw Object.assign(new Error("late"), {
                    code: "STEER_LATE_FAILURE",
                  });
                }
              }
              return ctx.api(method, route, body);
            },
          },
          server: { value: server },
        });
      };
      const steerScene = { ...base, run: (ctx) => base.run(wrapped(ctx)) };
      const { summary } = await runChaos({
        launch: { ...launchAll, scenes: ["g"] },
        connection: "fake-live",
        scenes: [steerScene],
        limits: chaosRun.limits,
      });
      const [scene] = summary.scenes;
      expect(steerSeen).toBe(true);
      expect(scene.failures).toEqual([
        { code: "KILL_REFUSED" },
        { code: "STEER_LATE_FAILURE" },
      ]);
      expect(scene.outcome).toBe("failed");
      expect(scene.cleanup).toMatchObject({
        serverStopped: true,
        problems: 0,
      });
    },
    chaosRun.runnerMs
  );

  it(
    "starts no database query after the scene stops",
    async () => {
      const stop = new AbortController();
      const reason = Object.assign(new Error("user interrupt"), {
        code: "USER_STOPPED",
      });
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
      const { summary } = await runChaos({
        launch: { ...launchAll, scenes: ["a"] },
        connection: "fake-live",
        scenes: [stopped],
        signal: stop.signal,
        limits: chaosRun.limits,
      });
      const [scene] = summary.scenes;
      expect(scene.failures).toEqual([{ code: "USER_STOPPED" }]);
      expect(scene.outcome).toBe("not_run");
    },
    chaosRun.runnerMs
  );

  it(
    "keeps a failure of work handed alongside that ends while the scene body still runs",
    async () => {
      const alongsides = {
        id: "a",
        title: "함께 돌린 일의 이른 실패",
        minLiveRuns: 0,
        database: "ephemeral",
        async run(ctx) {
          ctx.alongside(async () => {
            throw Object.assign(new Error("early"), {
              code: "ALONGSIDE_EARLY_FAILURE",
            });
          });
          await sceneTools.setupOrg(ctx, "Chaos alongside");
          return { checks: [check("body_ran", true)], observations: {} };
        },
      };
      const { summary } = await runChaos({
        launch: { ...launchAll, scenes: ["a"] },
        connection: "fake-live",
        scenes: [alongsides],
        limits: chaosRun.limits,
      });
      const [scene] = summary.scenes;
      expect(scene.failures).toEqual([{ code: "ALONGSIDE_EARLY_FAILURE" }]);
      expect(scene.outcome).toBe("failed");
      expect(scene.cleanup).toMatchObject({
        serverStopped: true,
        problems: 0,
      });
    },
    chaosRun.runnerMs
  );

  it(
    "records work handed alongside after the scene body ended as a failure",
    async () => {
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
      const { summary } = await runChaos({
        launch: { ...launchAll, scenes: ["a"] },
        connection: "fake-live",
        scenes: [handedAfterBody],
        limits: chaosRun.limits,
      });
      const [scene] = summary.scenes;
      expect(scene.failures).toEqual([{ code: "HANDED_AFTER_BODY" }]);
      expect(scene.outcome).toBe("failed");
      expect(scene.cleanup).toMatchObject({
        serverStopped: true,
        problems: 0,
      });
    },
    chaosRun.runnerMs
  );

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

  // 판정 창(`ms`)이 지나면 제품이 지켜야 할 일은 실패, 전제는 미실행이다. 장면 둘을 한 시험에서 차례로 돌리면 러너가 두 장면 몫이라 나눈다.
  it(
    "reports a product invariant that times out as failed",
    async () => {
      const { summary } = await runChaos({
        launch: { ...launchAll, scenes: ["a"] },
        connection: "fake-live",
        scenes: [
          waiting("a", (ctx) =>
            sceneTools.expectWithin(
              ctx,
              "복구된 깨우기가 실행됨",
              async () => false,
              { ms: expiredWindowMs }
            )
          ),
        ],
        limits: chaosRun.limits,
      });
      expect(summary.scenes.map((s) => [s.outcome, s.code, s.what])).toEqual([
        ["failed", "INVARIANT_BROKEN", "복구된 깨우기가 실행됨"],
      ]);
    },
    chaosRun.runnerMs
  );

  it(
    "reports a missing precondition as not run",
    async () => {
      const { summary } = await runChaos({
        launch: { ...launchAll, scenes: ["b"] },
        connection: "fake-live",
        scenes: [
          waiting("b", (ctx) =>
            sceneTools.waitFor(ctx, "모델이 명령을 시작함", async () => false, {
              ms: expiredWindowMs,
            })
          ),
        ],
        limits: chaosRun.limits,
      });
      expect(summary.scenes.map((s) => [s.outcome, s.code, s.what])).toEqual([
        ["not_run", "WAIT_TIMEOUT", "모델이 명령을 시작함"],
      ]);
    },
    chaosRun.runnerMs
  );

  it(
    "keeps the home and fails the scene when a provider process record cannot be recovered",
    async () => {
      // 대표는 끝나고 그룹의 구성원 하나만 남았다. 제품 복구는 우리 것인지 확인할 수 없어 기록을 남긴다.
      // 정리는 구성원이 쥔 연결이 열려 있음을 본 직후에만 구성원 자신의 번호로 끄고 끝은 연결의 닫힘으로 본다.
      // 그룹 번호로는 신호하지 않는다: 대표가 거두어지고 구성원이 끝난 뒤에는 그 번호가 다른 그룹에 쓰였을 수 있다.
      const lifelines = await acquireLifelines(owner);
      const memberFolder = await owner.within(
        owner.make("chaos-member-"),
        workspaceFolderMs,
        "the member folder was not made"
      );
      const member = lifelineHolder(
        lifelines,
        "member",
        path.join(memberFolder, "pid")
      );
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
      await within(
        once(leader, "exit"),
        leaderEndMs,
        "the group leader did not end"
      );
      const group = leader.pid;
      if (group === undefined) throw new Error("the leader did not start");
      await lifelines.connected("member", memberConnectMs);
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
      const { summary } = await runChaos({
        launch: { ...launchAll, scenes: ["a"] },
        connection: "fake-live",
        scenes: [planted],
        limits: chaosRun.limits,
      });
      if (home === undefined) throw new Error("the scene did not run");
      const [scene] = summary.scenes;
      // harness는 장면 서버의 정리(`dispose`)가 거절해도 이행하고 그 결과를 장면의 정리 칸에 적는다. 그래서 홈은 그 칸이 장면 서버의 정지와
      // harness 폴더 지우기(서버·시험용 명령의 끝을 모두 확인했을 때만 지운다)를 보이고, 홈의 Postgres가 없음을 다른 길(프로세스 목록)로도
      // 확인한 뒤에만 넘겨받는다. 확인하지 못하면 홈을 남긴다.
      if (
        scene.cleanup.serverStopped !== true ||
        scene.cleanup.harness !== "removed"
      )
        throw new Error(
          `the scene server using ${home} was not confirmed ended (${JSON.stringify(scene.cleanup)}), so its home is kept`
        );
      confirmHomePostgresEnded(home);
      await owner.adopt(home);
      expect(scene.outcome).toBe("failed");
      expect(scene.cleanup).toMatchObject({
        home: "kept",
        providerRecordsLeft: 1,
      });
      // 사람이 정리할 수 있게 기록을 지우지 않는다.
      expect(
        entryState(
          path.join(home, "providers/opencode/processes", `${group}.json`)
        )
      ).toBe("present");
      // 러너 시한: 장면 하나의 몫에 본문 앞 단계(대표의 끝, 구성원의 연결)와 홈의 Postgres 확인을 더한다.
    },
    chaosRun.runnerMs + leaderEndMs + memberConnectMs + pgrepLimitMs
  );

  it(
    "stops waiting for a server start when the scene is aborted",
    async () => {
      const harnessDir = await owner.within(
        owner.make("chaos-abort-"),
        workspaceFolderMs,
        "the harness folder was not made"
      );
      const home = await owner.within(
        owner.make("chaos-abort-home-"),
        workspaceFolderMs,
        "the home folder was not made"
      );
      const server = await acquireSceneServer(owner, home, () =>
        chaosServer({
          home,
          harnessDir,
          connection: "fake-live",
          database: "persistent",
          readyMs: chaosBounds.serverReadyMs,
          timers: realClock,
          prepare: prepareSupervisor,
          launch: launchTree,
        })
      );
      // 서버 프로그램을 띄워 준비를 기다리기 시작한 뒤(시작 횟수가 는 뒤) 중단한다. 멈춘 이유는 시작 실패가 아니라 그 중단의
      // 이유 그대로다. 준비 대기(`readyMs`)까지 갔다면 시작 실패("not ready in time")로 끝나므로 이유가 다르다.
      const scene = new AbortController();
      const starting = awaitedLater(server.start(scene.signal));
      await vi.waitUntil(() => server.starts === 1, {
        timeout: startedWithinMs,
        interval: 10,
      });
      const reason = new Error("scene aborted");
      scene.abort(reason);
      await expect(starting).rejects.toBe(reason);
      expect(server.running).toBe(false);
    },
    // 시험 시한은 본문의 보고하는 시한 합이다: 시작 횟수가 늘기를 기다리는 상한(`startedWithinMs`) + 중단된 시작이 기한 뒤에 넘칠 수 있는
    // 상한(`startOverrunMs`: 준비, 강제 종료 대기) + 여유. 장면 서버 정리는 소유자의 놓기 기한(`sceneServerReleaseMs`)이
    // 따로 보고한다(정리 hook에는 러너 시한이 없다).
    startedWithinMs + chaosRun.startOverrunMs + outerMarginMs
  );
});

// dispose는 홈 지우기를 확인하지 못해도 거절하지 않고 `home: "unconfirmed"`를 돌려주므로 놓기(`acquireSceneServer`)가 그 끝을 보고 실패해야 한다.
// 실제 서버 없이 가짜 dispose로 보고, 정리를 시험이 부르는 소유자(`drivenTestFolders`)로 그 실패와 남긴 폴더를 본다.
/** 가짜 dispose의 놓기 기한: 홈 지우기(`folderRemoveMs`, 지우는 가짜만)와 남은 Postgres 확인(`pgrepLimitMs`)에 여유. */
const fakeDisposeReleaseMs = folderRemoveMs + pgrepLimitMs + outerMarginMs;
describe("scene server cleanup", () => {
  /**
   * 시험이 정리를 부르는 소유자와 그 harness 폴더·홈. 폴더는 실행 단위 폴더(`testRunFolder()`) 아래에 만든다: 정리가 남긴 폴더는 모든
   * worker가 끝난 뒤 시험 cluster의 정리가 지운다.
   */
  const drivenScene = async () => {
    const driven = drivenTestFolders();
    const harnessDir = await driven.within(
      driven.make("chaos-cleanup-harness-", testRunFolder()),
      workspaceFolderMs,
      "the harness folder was not made"
    );
    const home = await driven.within(
      driven.make("chaos-cleanup-home-", testRunFolder()),
      workspaceFolderMs,
      "the home folder was not made"
    );
    return { driven, harnessDir, home };
  };

  it("fails the cleanup and keeps the folders when the scene server did not confirm its home's removal", async () => {
    const { driven, harnessDir, home } = await drivenScene();
    await acquireSceneServer(
      driven,
      home,
      () => ({
        dispose: async () => ({
          home: /** @type {FolderEnd} */ ("unconfirmed"),
        }),
      }),
      fakeDisposeReleaseMs
    );
    await expect(driven.cleanup()).rejects.toEqual(
      failureOf(SceneHomeFailure, {
        detail: { code: "HOME_NOT_REMOVED", home, end: "unconfirmed" },
      })
    );
    expect(entryState(harnessDir)).toBe("present");
  });

  it("fails the cleanup with the dispose failure and keeps the folders when dispose itself fails", async () => {
    const { driven, harnessDir, home } = await drivenScene();
    const disposeFailure = new Error("the scene server did not stop");
    await acquireSceneServer(
      driven,
      home,
      () => ({
        dispose: () => Promise.reject(disposeFailure),
      }),
      fakeDisposeReleaseMs
    );
    await expect(driven.cleanup()).rejects.toBe(disposeFailure);
    expect(entryState(harnessDir)).toBe("present");
  });

  it("removes the folders once the scene server removed its home", async () => {
    const { driven, harnessDir, home } = await drivenScene();
    await acquireSceneServer(
      driven,
      home,
      () => ({
        dispose: async () => {
          await removeFolderWithin(home);
          return { home: /** @type {FolderEnd} */ ("removed") };
        },
      }),
      fakeDisposeReleaseMs
    );
    await driven.cleanup();
    expect(entryState(harnessDir)).toBe("absent");
  });
});
