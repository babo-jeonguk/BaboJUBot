import {
  defaultApprovalPolicy,
  type RunRequest,
  type RuntimeAdapter,
} from "@babojubot/contracts";
import { invariantBroken } from "@babojubot/contracts/failure";
import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import type { claimCompaction, ClaimedRun, Database } from "@babojubot/db";
import { unusedDatabase } from "@babojubot/db/testing";
import { manualClock, watchDiagnostics } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { createScriptedRuntime } from "@babojubot/runtime";
import { describe, expect, it, vi } from "vitest";
import {
  CompactionScheduler,
  compactionTimeLimitMs,
} from "../src/compaction.ts";
import { RunDispatcher } from "../src/dispatcher.ts";
import { EventHub } from "../src/event-hub.ts";
import { createServerWork } from "../src/server-work.ts";
import { fakeClock, neverAborted, outcomeAfterDrain } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 대역 DB의 조회나 저장이 시험의 붙잡기(gate)에 닿기까지. */
    CLOSING_CALL_HELD: Record<string, never>;
    /** 압축이 멈춤 신호를 받기까지. */
    CLOSING_COMPACTION_STOPPED: Record<string, never>;
    /** 압축의 자격 확인이 걸리기까지. */
    CLOSING_LEASE_CHECK_ARMED: Record<string, never>;
    /** 닫는 대상을 시작하기까지. */
    CLOSING_STARTED: Record<string, never>;
    /** 붙잡은 일을 놓은 뒤 닫기가 끝나기까지. */
    CLOSING_CLOSED: Record<string, never>;
  }
}

// 닫기가 "닫혔다"고 답하기 전에 자기가 벌인 DB 일의 끝을 기다리는지 본다. DB 호출은 모두 대역이라 microtask로만 이어지므로,
// 붙잡은 일을 기다리지 않는 닫기는 `outcomeAfterDrain`에서 이미 끝나 있다.
const owner = testFolders({ tier: "quick" });

type Gate = ReturnType<typeof owner.gate>;
type ManualClock = ReturnType<typeof manualClock>;
/** 한 시험의 대역 DB 상태. 다른 db로 온 호출은 다루지 않는다. */
type Script = {
  db: Database;
  /** 멈춘 에이전트를 찾는 조회(`kickOrganization`)의 몇째 호출인가. */
  lookups: number;
  held: Gate;
  /** 실행의 끝을 저장하려 한 횟수와, 그 저장이 늘 실패하는가. */
  saves: number;
  savesFail: boolean;
  heldCall: "wake_lookup" | "run_activity" | "lease_check" | "run_end";
  claimed: ClaimedRun | undefined;
  /** 정기 확인에 한 번만 내준다. */
  lease: Lease | undefined;
  /** 압축의 자격을 물은 횟수와, 그때의 답. */
  leaseChecks: number;
  leaseActive: boolean;
};
type Lease = NonNullable<Awaited<ReturnType<typeof claimCompaction>>>;
const doubles = vi.hoisted(() => ({ script: undefined as Script | undefined }));

vi.mock("@babojubot/db", async (original) => {
  const real = await original<typeof import("@babojubot/db")>();
  const own = (script: Script | undefined, db: unknown) => {
    if (!script || script.db !== db)
      return invariantBroken("the scripted db is the running test's");
    return script;
  };
  const passing = async (script: Script, call: Script["heldCall"]) => {
    if (script.heldCall === call) await script.held.wait(neverAborted);
  };
  const databaseDown = () => new Error("the database is down");
  const lookupFailed = () => new Error("the lookup failed once");
  const ended = async (db: unknown) => {
    const { script: current } = doubles;
    const script = own(current, db);
    script.saves++;
    await passing(script, "run_end");
    if (script.savesFail) throw databaseDown();
    return real.stored("ended" as const, { events: [] });
  };
  return {
    ...real,
    recoverInterruptedRuns: async () => ({ events: [] }),
    listAgentsWithPendingWakes: async (
      ...[db, filter]: Parameters<typeof real.listAgentsWithPendingWakes>
    ) => {
      const { script: current } = doubles;
      const script = own(current, db);
      if (!filter) return script.claimed ? [script.claimed.run.agentId] : [];
      if (++script.lookups === 1) throw lookupFailed();
      await passing(script, "wake_lookup");
      return [];
    },
    claimNextRun: async (db: unknown) => {
      const { script: current } = doubles;
      const script = own(current, db);
      const { claimed } = script;
      script.claimed = undefined;
      return claimed;
    },
    findRunCancelReason: async () => null,
    findActiveRun: async () => undefined,
    listIntentsToSettle: async () => ({
      kind: "ok",
      intents: [
        {
          id: "00000000-0000-4000-8000-000000000002",
          organizationId: "org",
          agentId: "agent",
          key: null,
          tool: "get_context",
          digest: "digest",
          request: null,
          source: null,
          status: "accepted",
          result: null,
          refusal: null,
          runId: "interrupted-run",
        },
      ],
      recovered: [],
    }),
    countSettleAttempt: async () => true,
    finishRun: ended,
    interruptRun: ended,
    endRunBeforeModel: ended,
    appendRunActivity: async (db: unknown) => {
      const { script } = doubles;
      await passing(own(script, db), "run_activity");
      return undefined;
    },
    listCompactionCandidates: async () => [
      { id: "session", organizationId: "org", agentId: "agent" },
    ],
    claimCompaction: async (db: unknown) => {
      const { script: current } = doubles;
      const script = own(current, db);
      const { lease: claimed } = script;
      script.lease = undefined;
      return claimed;
    },
    compactionLeaseActive: async (db: unknown) => {
      const { script: current } = doubles;
      const script = own(current, db);
      script.leaseChecks++;
      await passing(script, "lease_check");
      return script.leaseActive;
    },
    finishCompaction: async () => undefined,
  } satisfies Partial<typeof real>;
});

const lease: Lease = {
  id: "00000000-0000-4000-8000-000000000001",
  sessionId: "session",
  organizationId: "org",
  agentId: "agent",
  taskId: null,
  provider: "compacting",
  generation: 0,
  status: "running",
  session: { execution: "host", state: { id: "saved-session" } },
  tools: [],
};

const claimedRun = (wakeReasons: ClaimedRun["wakeReasons"]): ClaimedRun => ({
  run: {
    id: "run",
    organizationId: "org",
    agentId: "agent",
    provider: "missing",
    model: null,
    instructionsBundleVersion: null,
    sessionBefore: null,
    sessionTaskId: null,
    sessionGeneration: 0,
    startedAt: "2026-01-01T00:00:00.000Z",
  },
  wakeReasons,
  instructions: [],
  event: {
    id: 1,
    organizationId: "org",
    createdAt: "2026-01-01T00:00:00.000Z",
    type: "run.started",
    payload: {
      runId: "run",
      agentId: "agent",
      wakeIds: wakeReasons.map((reason) => reason.wakeId),
    },
  },
});

const runRequest = (): RunRequest => ({
  identity: { organizationId: "org", agentId: "agent", runId: "run" },
  access: { toolsBaseUrl: "http://127.0.0.1:1", token: "token" },
  wakeReasons: [],
  context: {
    organization: {
      id: "org",
      name: "조직",
      stage: "goal_setting",
      goal: null,
      completionCriteria: null,
      approvalPolicy: defaultApprovalPolicy,
    },
    agent: { id: "agent", role: "lead", name: "Research Lead" },
    team: [],
    conversations: [],
    conversation: [],
    researchFlow: null,
  },
  instructionsBundleVersion: null,
  instructions: [],
  workspace: null,
  model: null,
  previousSession: null,
  execution: "host",
});

/** 이 시험이 부르지 않는 의존성의 함수. 불리면 그 이름으로 실패한다. */
const uncalled = (what: string) => (): never => {
  throw new TestEvidenceFailure({ code: "UNEXPECTED_CALL", what });
};

function scripted(heldCall: Script["heldCall"], claimed?: ClaimedRun): Script {
  const script: Script = {
    db: unusedDatabase(),
    lookups: 0,
    saves: 0,
    savesFail: false,
    held: owner.gate(),
    heldCall,
    claimed,
    lease,
    leaseChecks: 0,
    leaseActive: true,
  };
  owner.restore(() => {
    if (doubles.script === script) doubles.script = undefined;
  }, "restoring the scripted database");
  doubles.script = script;
  return script;
}

const now = () => new Date("2026-01-01T00:00:00Z");

/** 본문이 닫기 전에 실패해도 정리가 닫는다. 붙잡은 일은 정리의 첫 단계에서 열리므로 그 닫기를 막지 않는다. */
const acquireClosing = <T extends { close(): Promise<void> }>(make: () => T) =>
  owner.acquire(
    make,
    (closing, deadline) => deadline.within(closing.close(), "CLOSING_CLOSED"),
    "the scheduler being closed"
  );

const acquireDispatcher = (script: Script, clock: ManualClock) =>
  acquireClosing(
    () =>
      new RunDispatcher({
        db: script.db,
        hub: new EventHub(),
        providers: new Map<string, RuntimeAdapter>(),
        now,
        work: createServerWork({ clock }),
        assemble: async (_claimed, _token, progress) => {
          progress?.("요청을 준비하고 있습니다.");
          return runRequest();
        },
        settleIntent: async () => ({ kind: "run_finished" }),
        clock,
      })
  );

/** 붙잡은 일이 있는 동안 닫기가 끝나지 않고, 놓으면 끝나는지 본다. */
async function expectCloseWaits(
  script: Script,
  closing: { close(): Promise<void> },
  clock: ManualClock
) {
  await owner.wait(script.held.arrived, "CLOSING_CALL_HELD");
  const closed = closing.close();
  const observed = owner.observe(closed, "the close");
  expect(await outcomeAfterDrain(closed, clock)).toBe("pending");
  script.held.open();
  await owner.wait(observed, "CLOSING_CLOSED");
}

describe("closing the dispatcher", () => {
  it("waits for the lookup of waiting agents it is trying again", async () => {
    fakeClock(owner);
    const clock = manualClock();
    const script = scripted("wake_lookup");
    const dispatcher = acquireDispatcher(script, clock);
    await owner.step("CLOSING_STARTED", () => dispatcher.start());
    await owner.step("CLOSING_STARTED", () =>
      dispatcher.kickOrganization("org")
    );
    await expectCloseWaits(script, dispatcher, clock);
    expect(script.lookups).toBe(2);
  });

  it.each([
    [
      "preparing the request reports",
      claimedRun([{ kind: "heartbeat", wakeId: "wake" }]),
    ],
    [
      "settling the intents of a restart reports",
      claimedRun([
        {
          kind: "intent_recovery",
          wakeId: "wake",
          interruptedRunId: "interrupted",
          taskId: null,
          intents: [],
        },
      ]),
    ],
  ])("waits for the progress text %s", async (_name, claimed) => {
    fakeClock(owner);
    const clock = manualClock();
    const script = scripted("run_activity", claimed);
    const dispatcher = acquireDispatcher(script, clock);
    await owner.step("CLOSING_STARTED", () => dispatcher.start());
    await expectCloseWaits(script, dispatcher, clock);
  });
});

describe("a run whose end cannot be saved while closing", () => {
  // 시계를 움직이지 않는다: 닫기는 시도 사이의 쉼만 깨우고 시도 횟수는 줄이지 않는다.
  it("tries to save it as often as ever, without the pauses between", async () => {
    const clock = manualClock();
    const errors = watchDiagnostics(owner, "error");
    const script = scripted(
      "run_end",
      claimedRun([{ kind: "heartbeat", wakeId: "wake" }])
    );
    script.savesFail = true;
    const dispatcher = acquireDispatcher(script, clock);
    await owner.step("CLOSING_STARTED", () => dispatcher.start());
    await owner.wait(script.held.arrived, "CLOSING_CALL_HELD");
    const closed = owner.observe(dispatcher.close(), "the close");
    script.held.open();
    await owner.wait(closed, "CLOSING_CLOSED");
    expect(script.saves).toBe(3);
    expect(
      errors
        .seen()
        .filter(({ event }) => event === "runs.finish-failed")
        .map(({ fields }) => fields)
    ).toEqual([
      { runId: "run", attempt: 1 },
      { runId: "run", attempt: 2 },
    ]);
  });
});

const acquireCompactions = (
  script: Script,
  clock: ManualClock,
  precompact: NonNullable<RuntimeAdapter["precompact"]>
) =>
  acquireClosing(
    () =>
      new CompactionScheduler({
        db: script.db,
        hub: {
          publish: uncalled("hub.publish"),
          publishSettingsChanged: uncalled("hub.publishSettingsChanged"),
        },
        dispatcher: {
          cancel: uncalled("dispatcher.cancel"),
          kick: uncalled("dispatcher.kick"),
          kickOrganization: uncalled("dispatcher.kickOrganization"),
          kickProvider: uncalled("dispatcher.kickProvider"),
        },
        now,
        work: createServerWork({ clock }),
        place: async () => ({
          execution: "host",
          toolsBaseUrl: "http://127.0.0.1:1",
        }),
        providers: new Map<string, RuntimeAdapter>([
          [
            "compacting",
            {
              ...createScriptedRuntime({
                settings: { capabilities: { precompact: true } },
              }),
              precompact,
            } satisfies RuntimeAdapter,
          ],
        ]),
        clock,
      })
  );

// 멈춘 뒤에도 끝나지 않는 연결이 있다. 답을 쓸 곳이 없는 물음을 그동안 DB에 이어 보내지 않는다.
describe("a compaction that goes on after it was stopped", () => {
  it.each(["its time limit", "the loss of its lease", "the close"] as const)(
    "is not checked again after %s",
    async (stoppedBy) => {
      fakeClock(owner);
      const clock = manualClock();
      // 자격 확인은 붙잡지 않는다.
      const script = scripted("run_end");
      const going = owner.gate();
      const stopped = owner.signal();
      const compactions = acquireCompactions(
        script,
        clock,
        async (_input, signal) => {
          signal.addEventListener("abort", stopped.fire, { once: true });
          await going.wait(neverAborted);
          return { ok: false, nextSession: null };
        }
      );
      compactions.start();
      clock.advance(1_000);
      await owner.wait(going.arrived, "CLOSING_CALL_HELD");
      clock.advance(250);
      expect(script.leaseChecks).toBe(1);
      switch (stoppedBy) {
        case "its time limit":
          clock.advance(compactionTimeLimitMs);
          break;
        case "the loss of its lease":
          script.leaseActive = false;
          clock.advance(250);
          break;
        case "the close":
          owner.observe(compactions.close(), "the close");
          break;
      }
      await owner.wait(stopped.arrived, "CLOSING_COMPACTION_STOPPED");
      const asked = script.leaseChecks;
      clock.advance(1_000);
      expect(script.leaseChecks).toBe(asked);
      going.open();
    }
  );
});

describe("closing the compactions", () => {
  it("waits for the lease check of a compaction it stopped", async () => {
    fakeClock(owner);
    const clock = manualClock();
    const script = scripted("lease_check");
    const compactions = acquireCompactions(
      script,
      clock,
      (_input, signal) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", () =>
            resolve({ ok: false, nextSession: null })
          )
        )
    );
    compactions.start();
    // 정기 확인이 압축을 시작한 뒤, 그 압축의 자격 확인이 한 번 돈다.
    clock.advance(1_000);
    await owner.step("CLOSING_LEASE_CHECK_ARMED", () =>
      clock.whenScheduled(250)
    );
    clock.advance(250);
    await expectCloseWaits(script, compactions, clock);
  });
});
