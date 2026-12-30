import { invariantBroken } from "@babojubot/contracts/failure";
import { only } from "@babojubot/contracts/testing";
import { insertOrganizationCreation, type Database } from "@babojubot/db";
import { unusedDatabase } from "@babojubot/db/testing";
import { realClock } from "@babojubot/process";
import {
  failureOf,
  testFolders,
  TestResourceFailure,
} from "@babojubot/process/testing";
import { manualClock } from "@babojubot/process/test-support";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { describe, expect, it, vi } from "vitest";
import type { WorkName } from "../src/server-work.ts";
import { scriptedAgents, unkickedCreation } from "./scenarios.ts";
import {
  fakeClock,
  outcomeAfterDrain,
  serveTest,
  testedRound,
} from "./support.ts";
import { WatchedWorkFailure, watchedWork } from "./watched-work.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험이 DB에 직접 넣는 저장이 끝나기까지. */
    WATCHED_WORK_STATE_WRITE: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

/** 남은 깨우기를 읽는 조회의 대역이 할 일. 그 시험이 만든 db로 온 조회만 다루고, 그 밖은 실제로 읽는다. */
type Lookups = { db: Database; answers: (() => string[])[] };
const doubles = vi.hoisted(() => ({
  lookups: undefined as Lookups | undefined,
}));
vi.mock("@babojubot/db", async (original) => {
  const real = await original<typeof import("@babojubot/db")>();
  return {
    ...real,
    listAgentsWithPendingWakes: async (
      ...args: Parameters<typeof real.listAgentsWithPendingWakes>
    ) => {
      const { lookups } = doubles;
      if (lookups?.db !== args[0])
        return real.listAgentsWithPendingWakes(...args);
      const answer = lookups.answers.shift();
      if (!answer)
        return invariantBroken("the test scripted every lookup it causes");
      return answer();
    },
  };
});

/** 조회마다 차례로 `answers`를 답하는 db 위에서 기다리는 `drain`. */
function drainOver(...answers: (() => string[])[]) {
  const lookups: Lookups = { db: unusedDatabase(), answers };
  owner.restore(() => {
    doubles.lookups = undefined;
  }, "restoring the scripted lookups");
  doubles.lookups = lookups;
  const clock = manualClock();
  const watched = watchedWork(clock);
  let running = true;
  return {
    ...watched,
    clock,
    drain: () => watched.drain(lookups.db, () => running),
    stopServer: () => {
      running = false;
    },
    lookupsLeft: () => lookups.answers.length,
  };
}

const wakesLeft = (...agentIds: string[]) =>
  failureOf(WatchedWorkFailure, { detail: { code: "WAKES_LEFT", agentIds } });

describe("draining a test server", () => {
  // 제품이 저장한 깨우기의 촉진을 빠뜨린 모양: 저장만 있고 아무도 그 에이전트를 깨우지 않았다.
  it("fails with the agent whose saved wake nobody handled, and starts no run for it", async () => {
    const agents = scriptedAgents();
    const round = testedRound(owner, realClock, "process");
    const t = await serveTest(round.owner, { runtime: agents.runtime });
    const creation = unkickedCreation(1);
    const lead = only(creation.agents, "the created Lead").id;
    await owner.step("WATCHED_WORK_STATE_WRITE", () =>
      insertOrganizationCreation(t.db, creation)
    );
    await expect(t.drain()).rejects.toEqual(wakesLeft(lead));
    expect(agents.of(lead)).toEqual([]);
    // 받지 않은 단계의 실패는 그 소유자의 정리에도 남는다.
    await expect(round.cleanup("failed")()).rejects.toEqual(
      failureOf(TestResourceFailure, {
        detail: { code: "UNRECEIVED_FAILURE", what: "SERVER_DRAIN" },
        cause: wakesLeft(lead),
      })
    );
  });

  it("fails once the server was stopped, instead of finding nothing left to wait for", async () => {
    const round = testedRound(owner, realClock, "process");
    const t = await serveTest(round.owner);
    await t.stopServer();
    const notRunning = failureOf(WatchedWorkFailure, {
      detail: { code: "SERVER_NOT_RUNNING" },
    });
    await expect(t.drain()).rejects.toEqual(notRunning);
    await expect(round.cleanup("failed")()).rejects.toEqual(
      failureOf(TestResourceFailure, {
        detail: { code: "UNRECEIVED_FAILURE", what: "SERVER_DRAIN" },
        cause: notRunning,
      })
    );
  });
});

describe("the drain over a scripted database", () => {
  it("discards what it read while a handling started or ended, and looks again", async () => {
    const { work, drain, lookupsLeft } = drainOver(
      () => {
        work.begin({ kind: "agent", agentId: "a" })();
        return ["a"];
      },
      () => []
    );
    await drain();
    expect(lookupsLeft()).toBe(0);
  });

  it.each<WorkName>([
    { kind: "agent", agentId: "a" },
    { kind: "wake_lookup" },
    { kind: "run_activity", runId: "run" },
  ])(
    "waits for $kind work that a microtask queued before the drain starts and holds",
    async (name) => {
      fakeClock(owner);
      const { work, clock, drain, lookupsLeft } = drainOver(
        () => [],
        () => []
      );
      const held = { ends: () => {} };
      queueMicrotask(() => {
        held.ends = work.begin(name);
      });
      const drained = awaitedLater(drain());
      expect(await outcomeAfterDrain(drained, clock)).toBe("pending");
      held.ends();
      await drained;
      expect(lookupsLeft()).toBe(0);
    }
  );

  it.each([
    ["nothing", []],
    ["a wake", ["a"]],
  ])(
    "fails when the server stopped while the read found %s",
    async (_name, left) => {
      const { drain, stopServer } = drainOver(() => {
        stopServer();
        return left;
      });
      await expect(drain()).rejects.toEqual(
        failureOf(WatchedWorkFailure, {
          detail: { code: "SERVER_NOT_RUNNING" },
        })
      );
    }
  );

  it.each<WorkName>([
    { kind: "request", route: "POST /" },
    { kind: "periodic_check", check: "heartbeats" },
    { kind: "compaction", leaseId: "lease" },
  ])(
    "waits for a running $kind that may still wake what is left",
    async (name) => {
      fakeClock(owner);
      const { work, clock, drain, lookupsLeft } = drainOver(
        () => ["a"],
        () => []
      );
      const end = work.begin(name);
      const drained = awaitedLater(drain());
      expect(await outcomeAfterDrain(drained, clock)).toBe("pending");
      expect(lookupsLeft()).toBe(1);
      end();
      await drained;
      expect(lookupsLeft()).toBe(0);
    }
  );

  it("does not wait for an open response", async () => {
    const { work, drain } = drainOver(
      () => [],
      () => ["a"]
    );
    work.begin({ kind: "response", route: "GET /" });
    await drain();
    await expect(drain()).rejects.toEqual(wakesLeft("a"));
  });

  it("fails with the failure of the read itself", async () => {
    const refused = new Error("the read failed");
    const { drain } = drainOver(() => {
      throw refused;
    });
    await expect(drain()).rejects.toBe(refused);
  });
});

describe("watching one agent", () => {
  it("waits for the handling that started after the watch, not for other agents", async () => {
    fakeClock(owner);
    const clock = manualClock();
    const { work, watchAgent } = watchedWork(clock);
    work.begin({ kind: "agent", agentId: "b" });
    const watching = await watchAgent("a");
    const end = work.begin({ kind: "agent", agentId: "a" });
    const handled = awaitedLater(watching.handled());
    expect(await outcomeAfterDrain(handled, clock)).toBe("pending");
    end();
    await handled;
  });

  it("begins to watch only once the handling already running has ended, and counts only what starts after", async () => {
    fakeClock(owner);
    const clock = manualClock();
    const { work, watchAgent } = watchedWork(clock);
    const endEarlier = work.begin({ kind: "agent", agentId: "a" });
    const beginning = awaitedLater(watchAgent("a"));
    expect(await outcomeAfterDrain(beginning, clock)).toBe("pending");
    endEarlier();
    const watching = await beginning;
    const end = work.begin({ kind: "agent", agentId: "a" });
    const handled = awaitedLater(watching.handled());
    expect(await outcomeAfterDrain(handled, clock)).toBe("pending");
    end();
    await handled;
  });

  it("fails when no handling started since the watch, even if one ended before it", async () => {
    const { work, watchAgent } = watchedWork(manualClock());
    work.begin({ kind: "agent", agentId: "a" })();
    const watching = await watchAgent("a");
    await expect(watching.handled()).rejects.toEqual(
      failureOf(WatchedWorkFailure, {
        detail: { code: "NOT_HANDLED", agentId: "a" },
      })
    );
  });
});

describe("running a periodic check", () => {
  it("runs the check the server installed and waits for what that check started", async () => {
    fakeClock(owner);
    const clock = manualClock();
    const { work, runCheck } = watchedWork(clock);
    const lease = { ends: () => {} };
    const uninstall = work.every("compactions", 1_000, () => {
      const endCheck = work.begin({
        kind: "periodic_check",
        check: "compactions",
      });
      lease.ends = work.begin({ kind: "compaction", leaseId: "lease" });
      endCheck();
    });
    owner.atClose(uninstall);
    const ran = awaitedLater(runCheck("compactions"));
    // 손 시계가 정기 확인을 더 돌리지 않게 뗀다.
    uninstall();
    expect(await outcomeAfterDrain(ran, clock)).toBe("pending");
    lease.ends();
    await ran;
  });

  it("fails for a check the server did not install or already removed", async () => {
    const { work, runCheck } = watchedWork(manualClock());
    const missing = failureOf(WatchedWorkFailure, {
      detail: { code: "CHECK_NOT_INSTALLED", check: "heartbeats" },
    });
    await expect(runCheck("heartbeats")).rejects.toEqual(missing);
    work.every("heartbeats", 1_000, () => {})();
    await expect(runCheck("heartbeats")).rejects.toEqual(missing);
  });
});
