// 실모델 장애 검사(scripts/chaos-live.mjs)의 자동 검사. 실제 모델은 부르지 않는다.
// 실행 허용 차단, 예산 제한, 결과 판정, 증거 검사, 그리고 가짜 연결·임시 홈·임시 DB로 강제 종료·시간 초과·중단 뒤 정리를 본다.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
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
import { attemptAll } from "@babojubot/contracts";
import { removeFolder } from "@babojubot/process/remove-folder";
import { runCommand } from "@babojubot/process";
import { openLifelines } from "@babojubot/process/lifelines";
import { testFolders } from "@babojubot/process/testing";
import { within } from "@babojubot/process/test-support";
import {
  awaitedLater,
  folderCleanup,
  lifelineHolder,
  withCleanup,
  removeFolderWithin,
} from "@babojubot/process/test-cleanup";

const ids = scenes.map((s) => s.id);
const launchAll = { scenes: ids, maxLiveRuns: 24 };
const sceneById = (id) => scenes.find((s) => s.id === id);

/**
 * 이 홈의 내장 Postgres 프로세스가 남았는지. pgrep은 찾았으면 0, 찾은 것이 없으면 1로 끝난다. 그 밖의 끝남(다른 종료 코드, 시한에
 * 끊김)과 띄우지 못함은 남았는지 모르는 것이므로 그 이유로 실패한다. 모든 실패를 "없음"으로 세면 확인하지 못한 홈을 깨끗하다고
 * 보았다(#286). 명령은 공용 실행(`runCommand`)으로 돌려 시한에 끝을 보장한다.
 */
const postgresAlive = async (home) => {
  const result = await runCommand("pgrep", ["-f", `${home}/postgres`], {
    limitMs: 10_000,
    maxOutputBytes: 64 * 1024,
  });
  if (!result.killed && result.code === 0) return true;
  if (!result.killed && result.code === 1) return false;
  throw new Error(
    `pgrep could not tell whether Postgres of ${home} is left (code ${result.code}, signal ${result.signal}, killed ${result.killed}): ${result.stderr.trim()}`
  );
};

/**
 * 장면 서버의 정리를 `defer`에 독립인 두 단계로 맡기고, 서버의 정리(`dispose`)를 맡기는 함수를 돌려준다. 등록 역순으로 1 → 2가 돈다.
 * 1. 폴더 정리(`folderCleanup`): 맡긴 dispose의 끝(서버의 끝, dispose가 확인)만 기다린 뒤 harness 폴더를 지운다. 홈의 결과로 막지
 *    않는다: dispose는 홈 지우기를 확인하지 못해도 거절하지 않고 그 끝(`home`)을 돌려주므로, 그것을 이 단계의 실패로 하면 서버가
 *    끝났는데도 harness 폴더를 남긴다.
 * 2. 홈 결과 확인(`sceneHomeEnded`): dispose가 돌려준 홈의 끝과 남은 Postgres를 본다. 본문이나 1이 실패한 길에서도 돈다(그 확인을
 *    `withCleanup` 뒤 본문에 두면 그 길에서 돌지 않았다, #286 PR #300 외부 리뷰 2회차 STD-3).
 * @param {(step: () => unknown) => void} defer
 * @param {() => Promise<unknown>} removeHarness
 * @returns {(home: string, dispose: () => Promise<{ home: FolderEnd }>) => void}
 */
function sceneServerCleanup(defer, removeHarness) {
  /** @type {SceneDisposal} */
  let disposal = { state: "unowned" };
  defer(() => sceneHomeEnded(disposal));
  const folder = folderCleanup(removeHarness);
  defer(folder.cleanUp);
  return (home, dispose) =>
    folder.own(async () => {
      disposal = { state: "disposing" };
      try {
        const { home: end } = await dispose();
        disposal = { state: "ended", home, end };
      } catch (error) {
        disposal = { state: "rejected" };
        throw error;
      }
    });
}

/**
 * @typedef {import("../../../scripts/live/chaos-server.mjs").FolderEnd} FolderEnd
 * @typedef {{ state: "unowned" } | { state: "disposing" } | { state: "rejected" } | { state: "ended", home: string, end: FolderEnd }} SceneDisposal
 */

/**
 * 장면 서버 정리가 끝난 뒤의 홈 확인. dispose가 이행했으면 서로 기대지 않는 두 확인을 모두 한다(`attemptAll`): 홈의 끝이 지움이고
 * 실제로 없는가, 그 홈의 Postgres가 남지 않았는가. dispose를 맡기지 않았으면(서버를 만들기 전에 본문이 실패) 볼 것이 없고, dispose
 * 자체가 거절했으면 그 실패는 폴더 정리가 이미 알렸으므로 새 실패를 만들지 않는다. dispose가 끝나지 않은 채 여기 닿으면(폴더 정리가
 * dispose를 상한 안에서 기다리므로 닿을 길이 없다) 끝을 모르는 것으로 실패한다.
 * @param {SceneDisposal} disposal
 */
async function sceneHomeEnded(disposal) {
  switch (disposal.state) {
    case "unowned":
    case "rejected":
      return;
    case "disposing":
      throw new Error(
        "the scene server's dispose had not ended when its home was checked"
      );
    case "ended": {
      const { home, end } = disposal;
      await attemptAll([
        () => {
          if (!folderOutcome(end).removed)
            throw new Error(
              `the scene server did not remove its home ${home} (${end})`
            );
          if (existsSync(home))
            throw new Error(
              `the scene home ${home} is still there although the scene server removed it`
            );
        },
        async () => {
          if (await postgresAlive(home))
            throw new Error(
              `Postgres of ${home} is left after the scene server was disposed`
            );
        },
      ]);
      return;
    }
    default: {
      /** @type {never} */
      const unknown = disposal;
      throw new Error(`unknown scene disposal ${JSON.stringify(unknown)}`);
    }
  }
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
    const dir = await mkdtemp(path.join(tmpdir(), "chaos-gate-"));
    // 시험이 중간에 실패해도 지운다.
    onTestFinished(() => removeFolder(dir));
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
    expect(existsSync(path.join(g.dir, "run-1.token"))).toBe(false);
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
    const dir = await mkdtemp(path.join(tmpdir(), "chaos-gate-"));
    // 시험이 중간에 실패해도 지운다.
    onTestFinished(() => removeFolder(dir));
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
    const parent = await mkdtemp(path.join(tmpdir(), "chaos-evidence-"));
    onTestFinished(() => removeFolder(parent));
    const dir = path.join(parent, "run");
    const { file } = await writeEvidence(dir, { outcome: "passed" }, new Set());
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe("chaos harness on a fake connection", () => {
  it("kills the separate server with SIGKILL, restarts it on the same home and database, and checks recovery, the same key, and steered messages", async () => {
    const { summary, secrets } = await runChaos({
      launch: { ...launchAll, scenes: ["b", "c", "g"] },
      connection: "fake-live",
      scenes: [sceneById("b"), sceneById("c"), sceneById("g")],
    });
    const [b, c, g] = summary.scenes;
    // 가짜 연결은 프로그램을 띄우지 않으므로 프로세스 정리 검사만 미실행이다.
    for (const scene of [b, c, g]) {
      expect(scene.serverStarts).toBe(scene.id === "g" ? 3 : 2);
      // 전달 중 강제 종료는 30ms 뒤에 끝내므로 서버가 메시지를 저장하기 전에 끝날 수 있다. 그때는 미실행이고 실패는 아니다.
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
      ).toEqual(
        scene.id === "b"
          ? [
              ["old_run_processes_cleaned_after_restart", "not_run", "fake"],
              [
                "old_provider_process_and_record_cleaned_after_restart",
                "not_run",
                "fake",
              ],
            ]
          : []
      );
      expect(scene.cleanup).toMatchObject({
        serverStopped: true,
        home: "removed",
        providerRecordsLeft: 0,
        commandPidsLeft: 0,
        problems: 0,
      });
    }
    expect(b.outcome).toBe("partial");
    expect(c.outcome).toBe("passed");
    // 수락 직후 강제 종료에도 메시지는 복구 뒤 실행이 받는다(수락된 메시지가 줄로 돌아오지 않던 결함의 회귀 검사).
    expect(g.checks).toContainEqual(
      expect.objectContaining({
        name: "accepted_then_killed_steer_reaches_run_after_restart",
        outcome: "passed",
      })
    );
    expect(["passed", "partial"]).toContain(g.outcome);
    expect(summary.outcome).toBe("incomplete");
    expect(summary).toMatchObject({
      overrunSeconds: 0,
      timeLimitExceeded: false,
    });
    // 장면은 서버를 끝내거나 실행을 멈추기 전에 그 실행이 실행기에 닿을 때까지 기다린다. 그래서 실제 실행 수는
    // 장면 구성으로 정해진다: b는 첫 실행과 복구 뒤 실행(2), c도 2, g는 첫 실행·복구 뒤 실행·두 번째 재시작 뒤 실행(3).
    // 가짜 연결의 준비 확인에 시간이 들어, 기다리지 않으면 그 실행은 세지 않아 수가 줄어든다.
    expect(summary.scenes.map((scene) => [scene.id, scene.liveRuns])).toEqual([
      ["b", 2],
      ["c", 2],
      ["g", 3],
    ]);
    expect(summary.liveRuns).toBe(7);
    // 등록된 비밀값(토큰·메시지 본문·DB 주소)은 증거에 남지 않는다.
    expect(secrets.size).toBeGreaterThan(0);
    expect(sanitizeEvidence(summary, secrets).evidenceCheck.clean).toBe(true);
  }, 180_000);

  it("stops a scene at its time limit after a forced kill and cleans the server, database, and home", async () => {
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
        await new Promise(() => {});
      },
    };
    const { summary } = await runChaos({
      launch: { ...launchAll, scenes: ["a"] },
      connection: "fake-live",
      scenes: [hang],
      // 장면 시한은 장면 전체(서버 시작·내장 DB 초기화·조직 생성·실행 시작 포함)에 걸리는 하네스의 계약이라 준비와
      // 떼어 잴 수 없다. 이 장면은 시한까지 끝나지 않으므로 시한이 곧 시험 시간이다. 느린 실행기에서도 준비(실행 1회)가
      // 시한 안에 들게 준비 시간의 여러 배를 두고, 나머지는 시험 시한(120s) 안에 정리할 몫으로 남긴다(#215).
      sceneMs: 30_000,
    });
    if (home === undefined) throw new Error("the scene did not run");
    const [scene] = summary.scenes;
    expect(scene).toMatchObject({
      outcome: "failed",
      reason: "장면 시간 초과",
      liveRuns: 1,
    });
    expect(scene.cleanup).toMatchObject({
      serverStopped: true,
      home: "removed",
      postgresLeft: true,
      problems: 0,
    });
    expect(await postgresAlive(home)).toBe(false);
    expect(existsSync(home)).toBe(false);
  }, 120_000);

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
    const { summary } = await runChaos({
      launch: { ...launchAll, scenes: ["a", "b"], maxLiveRuns: 1 },
      connection: "fake-live",
      scenes: [twoRuns, sceneById("b")],
    });
    const [first, second] = summary.scenes;
    expect(first).toMatchObject({
      outcome: "not_run",
      liveRuns: 1,
      refusedRuns: 1,
    });
    expect(first.reason).toMatch(/예산/);
    expect(second).toMatchObject({ outcome: "not_run" });
    expect(second.reason).toMatch(/예산 부족/);
    expect(summary.outcome).toBe("incomplete");
    expect(first.cleanup).toMatchObject({
      serverStopped: true,
      home: "removed",
    });
  }, 120_000);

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
        stop.abort(new Error("user interrupt"));
        await new Promise(() => {});
      },
    };
    const { summary } = await runChaos({
      launch: { ...launchAll, scenes: ["a", "b"] },
      connection: "fake-live",
      scenes: [interrupted, sceneById("b")],
      signal: stop.signal,
    });
    expect(summary.scenes.map((s) => [s.outcome, s.reason])).toEqual([
      ["not_run", "사용자 중단"],
      ["not_run", "사용자 중단"],
    ]);
    expect(summary.scenes[0].cleanup).toMatchObject({
      serverStopped: true,
      home: "removed",
      problems: 0,
    });
  }, 120_000);

  it("reports a product invariant that times out as failed and a missing precondition as not run", async () => {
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
    const { summary } = await runChaos({
      launch: { ...launchAll, scenes: ["a", "b"] },
      connection: "fake-live",
      scenes: [
        waiting("a", (ctx) =>
          sceneTools.expectWithin(
            ctx,
            "복구된 깨우기가 실행됨",
            async () => false,
            {
              ms: 300,
            }
          )
        ),
        waiting("b", (ctx) =>
          sceneTools.waitFor(ctx, "모델이 명령을 시작함", async () => false, {
            ms: 300,
          })
        ),
      ],
    });
    expect(summary.scenes.map((s) => [s.outcome, s.reason])).toEqual([
      ["failed", "불변 조건 위반: 복구된 깨우기가 실행됨"],
      ["not_run", "모델이 명령을 시작함: 제한 시간 안에 관찰하지 못함"],
    ]);
  }, 120_000);

  it("keeps the home and fails the scene when a provider process record cannot be recovered", async () => {
    // 대표는 끝나고 그룹의 구성원 하나만 남았다. 제품 복구는 우리 것인지 확인할 수 없어 기록을 남긴다.
    // 구성원은 연결을 쥐고 돈다. 정리는 그 연결이 열려 있음을 본 직후에만 그 번호로 끄고, 끝은 연결의 닫힘으로 본다(`lifelineHolder`).
    // 대표가 거두어진 뒤의 그룹 번호로는 신호하지 않는다. 구성원이 끝난 뒤에는 그 번호가 다른 그룹에 쓰였을 수 있다(#286).
    // 대표와 구성원은 띄우기 전에 정리에 맡긴다: 대표는 아직 돌면 끄고 닫힘을 기다리며(`ownChild`가 띄우는 함수를 받음), 구성원은 `lifelineHolder`로 끈다.
    // 둘이 끝난 뒤에만 구성원의 번호 파일 폴더를 지우고, 연결 서버는 그 뒤에 닫는다(정리는 등록 역순).
    const lifelines = await openLifelines();
    onTestFinished(() => lifelines.close());
    const folders = testFolders((cleanup) => onTestFinished(cleanup));
    const memberFolder = await folders.make("chaos-member-");
    const member = lifelineHolder(
      lifelines,
      "member",
      path.join(memberFolder, "pid")
    );
    folders.own(member.end, "the group member");
    const leader = folders.ownChild(() =>
      spawn(
        process.execPath,
        [
          "-e",
          `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`${member.code} setInterval(() => {}, 1000);`)}], { stdio: "ignore" }); process.exit(0);`,
        ],
        { detached: true, stdio: "ignore" }
      )
    );
    await within(once(leader, "exit"), 10_000, "the group leader did not end");
    const group = leader.pid;
    if (group === undefined) throw new Error("the leader did not start");
    await lifelines.connected("member");
    /** @type {string | undefined} */
    let home;
    // 남은 구성원은 시험의 작업 폴더에서 돌고 출력도 받지 않아 홈의 파일을 쥐지 않는다. 그래서 그 끝과 따로 홈을 지운다.
    onTestFinished(async () => {
      if (home) await removeFolderWithin(home);
    });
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
    });
    if (home === undefined) throw new Error("the scene did not run");
    const [scene] = summary.scenes;
    expect(scene.outcome).toBe("failed");
    expect(scene.cleanup).toMatchObject({
      home: "kept",
      providerRecordsLeft: 1,
    });
    // 사람이 정리할 수 있게 기록을 지우지 않는다.
    expect(
      existsSync(
        path.join(home, "providers/opencode/processes", `${group}.json`)
      )
    ).toBe(true);
  }, 120_000);

  /**
   * 장면 서버 정리(`dispose`)를 기다리는 시한. 이 시험에서는 중단된 시작이 대표를 이미 끝냈으므로 서버 정지는 바로 돌아오고, 정리는 남은
   * DB를 제품 경로로 다시 열고 닫은 뒤 서버 트리를 끈다(`scripts/live/chaos-server.mjs` `dispose`). 시한은 그 길의 큰 단계 상한을 더한 값이다
   * (`packages/db/src/embedded.ts`, `packages/process/src/supervised.ts`): 남은 Postgres 멈추기 10초 + 시작 60초 + 닫기 30초에 `pg_ctl`마다
   * 여유 15초씩(`leftoverStopSeconds`·`startSeconds`·`stopSeconds`·`pgCtlMarginMs`), 그리고 트리 정지(유예 2초 + 감독 실행기 정지 20초
   * `supervisorStopLimitMs` + 끝 확인 10초 `endLimitMs`). 모든 단계의 보장은 아니다: 여러 번 도는 상태 확인(`pg_ctl status` 15초씩),
   * 남은 프로바이더 기록 정리, 상한이 없는 단계(마이그레이션)와 홈 지우기(`removeFolderWithin` 10초)는 더하지 않았다. 넘기면 끝을 확인하지 못한 것으로 실패하고
   * 폴더를 남긴다(fail closed).
   */
  const disposeMs =
    10_000 +
    15_000 +
    (60_000 + 15_000) +
    (30_000 + 15_000) +
    2_000 +
    20_000 +
    10_000;
  it(
    "stops waiting for a server start when the scene is aborted",
    async () => {
      // 실패해도 띄운 서버·DB·홈을 남기지 않는다. 폴더는 만든 직후 정리에 맡기고, 서버를 끈 뒤에 지운다. 홈은 서버 정리(`dispose`)가
      // 서버를 끈 뒤 지운다(확인하지 못한 기록이 남으면 사람이 보도록 남긴다). 그래서 홈을 만든 직후 서버를 만들어 그 정리를 맡긴다.
      await withCleanup(async (defer) => {
        const harnessDir = await mkdtemp(path.join(tmpdir(), "chaos-abort-"));
        const ownServer = sceneServerCleanup(defer, () =>
          removeFolderWithin(harnessDir)
        );
        const home = await mkdtemp(path.join(tmpdir(), "chaos-abort-home-"));
        const server = chaosServer({
          home,
          harnessDir,
          connection: "fake-live",
          database: "persistent",
        });
        // 홈의 끝과 남은 Postgres는 정리 단계(`sceneServerCleanup`)가 본다. 본문이나 harness 정리가 실패해도 돈다.
        ownServer(home, () =>
          within(server.dispose(), disposeMs, "disposing the scene server")
        );
        // 서버 프로그램을 띄워 준비를 기다리기 시작한 뒤(시작 횟수가 는 뒤) 중단한다. 멈춘 이유는 시작 실패가 아니라 그 중단의
        // 이유 그대로다. 시작 대기(180s)까지 갔다면 시작 실패("not ready in time")로 끝나므로 이유가 다르다.
        const scene = new AbortController();
        const starting = awaitedLater(server.start(scene.signal));
        await vi.waitUntil(() => server.starts === 1, {
          timeout: 30_000,
          interval: 10,
        });
        const reason = new Error("scene aborted");
        scene.abort(reason);
        await expect(starting).rejects.toBe(reason);
        expect(server.running).toBe(false);
      });
      // 시험 시한은 본문과 정리의 상한을 더한 값이다: 시작 대기 확인 30초(위 `waitUntil`) + 중단된 시작의 끝 확인 30초(`chaos-server.mjs`
      // `kill`) + 정리 `disposeMs` + Postgres 확인 10초(`postgresAlive`의 `limitMs`).
    },
    30_000 + 30_000 + disposeMs + 10_000
  );
});

// 장면 서버 정리가 돌려준 홈의 끝은 정리 단계가 확인한다(#286 PR #300 외부 리뷰 2회차 STD-3). dispose는 홈 지우기를 확인하지 못해도
// 거절하지 않고 `home: "unconfirmed"`를 돌려주므로, 그 확인을 `withCleanup` 뒤 본문에 두면 본문이나 다른 정리가 실패한 길에서 돌지
// 않았다. 실제 서버 없이 가짜 dispose·harness 지우기로 본다. 홈은 이 시험이 소유한 임시 폴더다(이 시험은 `withCleanup`의 거절을
// 단언하므로 그 정리는 바깥 `onTestFinished`에 둔다).
describe("scene server cleanup", () => {
  const ownedHome = async () => {
    const home = await mkdtemp(path.join(tmpdir(), "chaos-cleanup-home-"));
    onTestFinished(() => removeFolderWithin(home));
    return home;
  };
  /** 정리가 홈을 지우지 않았다고 알리는 실패. */
  const homeNotRemoved = (home, end) =>
    new Error(`the scene server did not remove its home ${home} (${end})`);
  /** `withCleanup`의 거절(이행하면 `undefined`). */
  const failureOf = (cleaning) =>
    cleaning.then(
      () => undefined,
      (error) => error
    );

  it("reports both the body's failure and a home whose removal was not confirmed", async () => {
    const home = await ownedHome();
    const removeHarness = vi.fn(async () => {});
    const bodyFailure = new Error("the scene failed");
    const failure = await failureOf(
      withCleanup(async (defer) => {
        const ownServer = sceneServerCleanup(defer, removeHarness);
        ownServer(home, async () => ({ home: "unconfirmed" }));
        throw bodyFailure;
      })
    );
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors).toEqual([
      bodyFailure,
      homeNotRemoved(home, "unconfirmed"),
    ]);
    expect(failure.errors[0]).toBe(bodyFailure);
    expect(removeHarness).toHaveBeenCalledTimes(1);
  });

  it("reports both a failed harness removal and a home whose removal was not confirmed", async () => {
    const home = await ownedHome();
    const harnessFailure = new Error("the harness folder was not removed");
    const removeHarness = vi.fn(async () => {
      throw harnessFailure;
    });
    const failure = await failureOf(
      withCleanup(async (defer) => {
        const ownServer = sceneServerCleanup(defer, removeHarness);
        ownServer(home, async () => ({ home: "unconfirmed" }));
      })
    );
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors).toEqual([
      harnessFailure,
      homeNotRemoved(home, "unconfirmed"),
    ]);
    expect(failure.errors[0]).toBe(harnessFailure);
  });

  it("removes the harness folder once the server's end is confirmed, even when the home's removal was not", async () => {
    const home = await ownedHome();
    const removeHarness = vi.fn(async () => {});
    const failure = await failureOf(
      withCleanup(async (defer) => {
        const ownServer = sceneServerCleanup(defer, removeHarness);
        ownServer(home, async () => ({ home: "unconfirmed" }));
      })
    );
    expect(failure).toEqual(homeNotRemoved(home, "unconfirmed"));
    expect(removeHarness).toHaveBeenCalledTimes(1);
  });

  it("keeps the harness folder and adds no failure of its own when dispose itself fails", async () => {
    const home = await ownedHome();
    const removeHarness = vi.fn(async () => {});
    const disposeFailure = new Error("the scene server did not stop");
    const failure = await failureOf(
      withCleanup(async (defer) => {
        const ownServer = sceneServerCleanup(defer, removeHarness);
        ownServer(home, async () => {
          throw disposeFailure;
        });
      })
    );
    expect(failure).toBe(disposeFailure);
    expect(removeHarness).not.toHaveBeenCalled();
  });
});
