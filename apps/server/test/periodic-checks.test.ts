import type { Clock } from "@babojubot/process";
import type { RuntimeAdapter } from "@babojubot/contracts";
import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import { unusedDatabase } from "@babojubot/db/testing";
import { createScriptedRuntime } from "@babojubot/runtime";
import { manualClock } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it, vi } from "vitest";
import { CompactionScheduler } from "../src/compaction.ts";
import type { AfterCommitDeps } from "../src/after-commit.ts";
import { HeartbeatScheduler } from "../src/heartbeat.ts";
import type { ServerWork } from "../src/server-work.ts";
import { watchedWork } from "./watched-work.ts";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { allOwned, neverAborted } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 가짜 DB 경계가 붙잡은 조회에 닿기까지. */
    PERIODIC_QUERY_ENTERED: Record<string, never>;
    /** 직접 부른 주기 확인 하나가 끝나기까지. */
    PERIODIC_DIRECT_CHECK: Record<string, never>;
    /** 주기 확인 스케줄러를 닫기까지. */
    PERIODIC_SCHEDULER_CLOSE: Record<string, never>;
  }
}

// 첫 조회를 시험이 붙잡아 느린 확인을 만들고, 그동안 스케줄러가 건 정기 확인을 여러 번 더 돌린다.
const owner = testFolders({ tier: "quick" });

/** 한 시험이 보는 조회: 그 시험이 만든 db 대역(`db`)으로 받은 조회만 세고, 다음 조회 하나를 붙잡는다(`hold`). */
type Db = ConstructorParameters<typeof HeartbeatScheduler>[0]["db"];
type Watched = {
  db: Db;
  counted: { heartbeats: number; compactions: number };
  hold: Hold | undefined;
};
/** 다음 조회 하나를 붙잡는 결함. 붙잡은 조회를 `heldQueries`에 `<종류> <그 종류의 몇째 조회>`로 남긴다. */
type Hold = { gate: ReturnType<typeof owner.gate>; heldQueries: string[] };
const queries = vi.hoisted(() => ({
  /** 지금 시험의 조회 기록. 다른 db로 온 조회(앞 시험의 늦은 확인)는 세지도 붙잡지도 않는다. */
  watched: undefined as Watched | undefined,
}));
/** 조회 하나를 대역이 불린 순간 잡은 시험 기록(`watched`)에 센다. 그 시험의 db면 붙잡기를 가져가 풀릴 때까지 기다린다. */
async function query(
  watched: Watched | undefined,
  kind: keyof Watched["counted"],
  db: unknown
) {
  if (!watched || watched.db !== db) return;
  watched.counted[kind]++;
  const { hold } = watched;
  watched.hold = undefined;
  hold?.heldQueries.push(`${kind} ${watched.counted[kind]}`);
  await hold?.gate.wait(neverAborted);
}
vi.mock("@babojubot/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@babojubot/db")>()),
  runDueHeartbeats: async (db: unknown) => {
    const { watched } = queries;
    await query(watched, "heartbeats", db);
    return { events: [] };
  },
  listCompactionCandidates: async (db: unknown) => {
    const { watched } = queries;
    await query(watched, "compactions", db);
    return [];
  },
}));

const dispatcher: AfterCommitDeps["dispatcher"] = {
  cancel: vi.fn(),
  kick: vi.fn(),
  kickOrganization: vi.fn(),
  kickProvider: vi.fn(),
};
const hub: AfterCommitDeps["hub"] = {
  publish: vi.fn(),
  publishSettingsChanged: vi.fn(),
};

function watch(): Watched {
  const watched: Watched = {
    db: unusedDatabase(),
    counted: { heartbeats: 0, compactions: 0 },
    hold: undefined,
  };
  // 되돌리기를 스케줄러보다 먼저 맡겨, 기록을 쓰는 스케줄러를 닫은 뒤에 되돌린다.
  owner.restore(() => {
    queries.watched = undefined;
  }, "restoring the query record");
  queries.watched = watched;
  return watched;
}

function holdNext(watched: Watched) {
  const gate = owner.gate();
  const hold: Hold = { gate, heldQueries: [] };
  watched.hold = hold;
  return {
    gate,
    release: () => gate.open(),
    heldQueries: hold.heldQueries,
  };
}

/** 정리의 닫기는 진행 중인 확인을 기다린다. */
const ownedScheduler = (
  kind: keyof typeof schedulers,
  db: Db,
  work: ServerWork,
  clock: Clock
) =>
  owner.acquire(
    () => schedulers[kind](db, work, clock),
    (scheduler, deadline) =>
      deadline.within(scheduler.close(), "PERIODIC_SCHEDULER_CLOSE"),
    "the periodic check scheduler"
  );

const schedulers = {
  heartbeats: (db: Db, work: ServerWork) =>
    new HeartbeatScheduler({
      db,
      hub,
      dispatcher,
      now: () => new Date(),
      work,
    }),
  compactions: (db: Db, work: ServerWork, clock: Clock) =>
    new CompactionScheduler({
      db,
      providers: new Map<string, RuntimeAdapter>([
        [
          "compacting",
          {
            ...createScriptedRuntime({
              settings: { capabilities: { precompact: true } },
            }),
            precompact: async () => ({ ok: true, nextSession: null }),
          } satisfies RuntimeAdapter,
        ],
      ]),
      dispatcher,
      hub,
      now: () => new Date(),
      work,
      place: async () => {
        throw new TestEvidenceFailure({
          code: "UNEXPECTED_CALL",
          what: "the placement of a compaction",
        });
      },
      clock,
    }),
} as const;

describe.each(["heartbeats", "compactions"] as const)(
  "the periodic %s check",
  (kind) => {
    it("runs one follow-up check for the intervals that pass during a slow check", async () => {
      const watched = watch();
      // 서버가 스스로 도는 간격이 끼어 횟수를 바꾸지 않게, 확인은 시험이 부를 때만 돈다.
      const clock = manualClock();
      const { work, runCheck } = watchedWork(clock);
      const scheduler = ownedScheduler(kind, watched.db, work, clock);
      const { gate, release, heldQueries } = holdNext(watched);
      scheduler.start();
      const first = awaitedLater(
        owner.step("PERIODIC_DIRECT_CHECK", () => runCheck(kind))
      );
      await owner.wait(gate.arrived, "PERIODIC_QUERY_ENTERED");
      expect(watched.counted[kind]).toBe(1);
      expect(heldQueries).toEqual([`${kind} 1`]);
      const missed = [1, 2, 3, 4].map(() =>
        owner.observe(runCheck(kind), "a check during the slow one")
      );
      release();
      await first;
      await allOwned(
        missed.map((check) => owner.wait(check, "PERIODIC_DIRECT_CHECK"))
      );
      expect(watched.counted[kind]).toBe(2);
    });
  }
);
