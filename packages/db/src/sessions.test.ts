import { randomUUID } from "node:crypto";
import type { RunResult, SessionState } from "@babojubot/contracts";
import { planOrganizationCreation, planOwnerMessage } from "@babojubot/core";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { insertOwnerMessage } from "./conversations.ts";
import {
  claimCompaction,
  finishCompaction,
  listCompactionCandidates,
} from "./compaction.ts";
import { insertOrganizationCreation } from "./organizations.ts";
import { updateAgentProvider, updateProviderLimit } from "./providers.ts";
import { claimNextRun, finishRun, recoverInterruptedRuns } from "./runs.ts";
import { agentSessions, taskComments, tasks, wakes } from "./schema.ts";
import { StoredContractError } from "./stored-contract.ts";
import {
  acquireTestDatabase,
  setStoredJson,
  type OwnedTestDatabase,
} from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB에 질의하는 단계. */
    DATABASE_QUERY: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

async function database() {
  const t = await acquireTestDatabase(owner);
  for (const provider of ["fake", "fake-2"])
    await owner.step("DATABASE_QUERY", () =>
      updateProviderLimit(t.db, provider, 0)
    );
  return t;
}

const source = { newId: randomUUID, now: () => new Date() };
const ended = (nextSession: SessionState | null): RunResult => ({
  stopReason: "completed",
  error: null,
  summary: null,
  usage: null,
  nextSession,
});

/** Lead 하나인 조직. 생성 깨우기의 실행 시도를 세션 없이 끝낸 뒤에서 시작한다. */
async function organization(t: OwnedTestDatabase) {
  const creation = planOrganizationCreation(
    { name: "조직", goal: "목표", lead: { provider: "fake", model: null } },
    { files: [] },
    source
  );
  await owner.step("DATABASE_QUERY", () =>
    insertOrganizationCreation(t.db, creation)
  );
  const lead = creation.agents[0]!;
  const organizationId = lead.organizationId;
  const claim = () =>
    owner.step("DATABASE_QUERY", () =>
      claimNextRun(t.db, lead.id, { tokenDigest: randomUUID(), source })
    );
  const created = (await claim())!;
  await owner.step("DATABASE_QUERY", () =>
    finishRun(t.db, created.run.id, ended(null), source)
  );
  const send = (body: string) =>
    owner.step("DATABASE_QUERY", () =>
      insertOwnerMessage(
        t.db,
        planOwnerMessage(
          { organizationId, agents: creation.agents },
          creation.defaultConversation,
          { body, delivery: "next_run" },
          source
        )
      )
    );
  /** Lead에게 맡긴 작업 하나. */
  const task = async () => {
    const id = randomUUID();
    await owner.step("DATABASE_QUERY", () =>
      t.db.insert(tasks).values({
        id,
        organizationId,
        title: "작업",
        description: "",
        status: "open",
        assigneeAgentId: lead.id,
        createdByAgentId: lead.id,
        createdByRunId: created.run.id,
        createdAt: new Date(),
      })
    );
    return id;
  };
  /** 그 작업에 사용자 댓글 하나와 그 댓글 깨우기(작업 깨우기)를 남긴다. */
  const assign = async (taskId: string) => {
    const commentId = randomUUID();
    await owner.step("DATABASE_QUERY", () =>
      t.db.insert(taskComments).values({
        id: commentId,
        organizationId,
        taskId,
        author: "owner",
        body: "댓글",
        createdAt: new Date(),
      })
    );
    await owner.step("DATABASE_QUERY", () =>
      t.db.insert(wakes).values({
        id: randomUUID(),
        organizationId,
        agentId: lead.id,
        kind: "task_comment",
        commentId,
        createdAt: new Date(),
      })
    );
  };
  /** 깨우기를 받아 실행 시도를 시작하고, 이어 받은 세션과 세션 자리를 본 뒤 `next`로 끝낸다. */
  const turn = async (next: SessionState | null) => {
    const claimed = (await claim())!;
    await owner.step("DATABASE_QUERY", () =>
      finishRun(t.db, claimed.run.id, ended(next), source)
    );
    return claimed.run;
  };
  const changeProvider = (provider: string, model: string | null) =>
    owner.step("DATABASE_QUERY", () =>
      updateAgentProvider(t.db, organizationId, lead.id, { provider, model })
    );
  return { lead, claim, send, task, assign, turn, changeProvider };
}

const turnFields = (run: {
  provider: string;
  sessionTaskId: string | null;
  sessionBefore: SessionState | null;
}) => ({
  provider: run.provider,
  sessionTaskId: run.sessionTaskId,
  sessionBefore: run.sessionBefore,
});

describe("sessions per agent and task", () => {
  it("keeps one session per task and one for the agent, and picks the task's only when every wake is for that task", async () => {
    const t = await database();
    const org = await organization(t);
    const a = await org.task();
    const b = await org.task();

    await org.assign(a);
    expect(turnFields(await org.turn({ at: "A" }))).toEqual({
      provider: "fake",
      sessionTaskId: a,
      sessionBefore: null,
    });
    await org.send("안녕");
    expect(turnFields(await org.turn({ at: "agent" }))).toEqual({
      provider: "fake",
      sessionTaskId: null,
      sessionBefore: null,
    });
    await org.assign(a);
    expect(turnFields(await org.turn({ at: "A2" }))).toEqual({
      provider: "fake",
      sessionTaskId: a,
      sessionBefore: { at: "A" },
    });
    // 다른 작업이나 작업 없는 깨우기가 섞이면 에이전트 세션이다.
    await org.assign(a);
    await org.assign(b);
    expect(turnFields(await org.turn({ at: "agent2" }))).toEqual({
      provider: "fake",
      sessionTaskId: null,
      sessionBefore: { at: "agent" },
    });
    await org.assign(b);
    await org.send("이것도");
    expect(turnFields(await org.turn(null))).toEqual({
      provider: "fake",
      sessionTaskId: null,
      sessionBefore: { at: "agent2" },
    });
    // 세션을 비운 자리는 새 세션이고, 다른 자리는 그대로다.
    await org.send("다시");
    expect((await org.turn(null)).sessionBefore).toBeNull();
    await org.assign(a);
    expect((await org.turn(null)).sessionBefore).toEqual({ at: "A2" });
  });

  it("clears every session of the agent on a provider change, keeps them on a model change, and a late finish from before the change brings none back", async () => {
    const t = await database();
    const org = await organization(t);
    const a = await org.task();
    await org.assign(a);
    await org.turn({ at: "A" });
    await org.send("하나");
    await org.turn({ at: "agent" });

    expect((await org.changeProvider("fake", "fake-max")).kind).toBe("ok");
    await org.send("모델만 바꿈");
    expect((await org.turn({ at: "agent-2" })).sessionBefore).toEqual({
      at: "agent",
    });

    // 실행 중에 A→B→A로 바꾼다. 옛 실행 시도가 늦게 끝나도 세션을 되살리지 않는다.
    await org.send("길게");
    const late = (await org.claim())!;
    expect(late.run.sessionBefore).toEqual({ at: "agent-2" });
    await org.changeProvider("fake-2", null);
    await org.changeProvider("fake", null);
    await owner.step("DATABASE_QUERY", () =>
      finishRun(t.db, late.run.id, ended({ at: "stale" }), source)
    );

    await org.send("새로");
    expect(turnFields(await org.turn({ at: "fresh" }))).toEqual({
      provider: "fake",
      sessionTaskId: null,
      sessionBefore: null,
    });
    await org.assign(a);
    expect((await org.turn(null)).sessionBefore).toBeNull();
  });

  it("keeps the session a run started with when the server stops it", async () => {
    const t = await database();
    const org = await organization(t);
    await org.send("하나");
    await org.turn({ at: "before" });
    await org.send("멈출 실행");
    await org.claim();
    await owner.step("DATABASE_QUERY", () =>
      recoverInterruptedRuns(t.db, source)
    );
    expect((await org.turn(null)).sessionBefore).toEqual({ at: "before" });
  });
});

describe("session compaction is exclusive per agent", () => {
  const lastRequestAt = new Date();
  const due = new Date(lastRequestAt.getTime() + 54 * 60 * 1000);

  /** 그 작업 세션의 실행 시도를 끝내 압축 예약을 남긴다. */
  const reserve = async (
    t: OwnedTestDatabase,
    org: Awaited<ReturnType<typeof organization>>,
    taskId: string
  ) => {
    await org.assign(taskId);
    const claimed = (await org.claim())!;
    await owner.step("DATABASE_QUERY", () =>
      finishRun(
        t.db,
        claimed.run.id,
        {
          ...ended({ at: taskId }),
          sessionMaintenance: {
            tokens: 400000,
            lastRequestAt: lastRequestAt.toISOString(),
            ttlMs: 3600000,
          },
        },
        source
      )
    );
  };
  const candidates = async (
    t: OwnedTestDatabase,
    org: Awaited<ReturnType<typeof organization>>
  ) =>
    (
      await owner.step("DATABASE_QUERY", () => listCompactionCandidates(t.db))
    ).filter((candidate) => candidate.agentId === org.lead.id);

  it("holds a run for another task while the agent compacts and starts it afterward", async () => {
    const t = await database();
    const org = await organization(t);
    const a = await org.task();
    const b = await org.task();
    await reserve(t, org, a);
    const [candidate] = await candidates(t, org);
    const lease = await owner.step("DATABASE_QUERY", () =>
      claimCompaction(t.db, candidate!, due, ["fake"])
    );
    expect(lease).toBeDefined();

    await org.assign(b);
    expect(await org.claim()).toBeUndefined();

    await owner.step("DATABASE_QUERY", () =>
      finishCompaction(t.db, lease!.id, {
        ok: true,
        nextSession: { at: a },
      })
    );
    expect((await org.claim())?.run.sessionTaskId).toBe(b);
  });

  it("compacts one session of an agent at a time and keeps the other reservation", async () => {
    const t = await database();
    const org = await organization(t);
    await reserve(t, org, await org.task());
    await reserve(t, org, await org.task());
    const reservations = await candidates(t, org);
    expect(reservations).toHaveLength(2);

    const first = await owner.step("DATABASE_QUERY", () =>
      claimCompaction(t.db, reservations[0]!, due, ["fake"])
    );
    expect(first).toBeDefined();
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimCompaction(t.db, reservations[1]!, due, ["fake"])
      )
    ).toBeUndefined();

    await owner.step("DATABASE_QUERY", () =>
      finishCompaction(t.db, first!.id, { ok: true, nextSession: null })
    );
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimCompaction(t.db, reservations[1]!, due, ["fake"])
      )
    ).toBeDefined();
  });
});

describe("a run that did not finish", () => {
  it.each(["failed", "cancelled"] as const)(
    "keeps the session after a %s run",
    async (stopReason) => {
      const t = await database();
      const org = await organization(t);
      await org.send("안녕");
      await org.turn({ at: "kept" });
      await org.send("다시");
      const claimed = (await org.claim())!;
      await owner.step("DATABASE_QUERY", () =>
        finishRun(
          t.db,
          claimed.run.id,
          { ...ended(null), stopReason, error: null },
          source
        )
      );
      await org.send("또");
      expect((await org.claim())!.run.sessionBefore).toEqual({ at: "kept" });
    }
  );
});

it("ends every interrupted run at start whatever session it had stored, and fails only the next run of the agent whose session is broken", async () => {
  const t = await database();
  const broken = await organization(t);
  const other = await organization(t);
  for (const org of [broken, other]) {
    await org.send("안녕");
    await org.turn({ at: "kept" });
    await org.send("다시");
  }
  const interrupted = (await broken.claim())!.run;
  const also = (await other.claim())!.run;
  await owner.step("DATABASE_QUERY", () =>
    setStoredJson(
      t.db,
      { table: "runs", id: interrupted.id, column: "session_before" },
      ["세션이 아닌 값"]
    )
  );

  const recovered = await owner.step("DATABASE_QUERY", () =>
    recoverInterruptedRuns(t.db, source)
  );
  expect(
    recovered.events.flatMap((e) =>
      e.type === "run.finished" ? [e.payload.runId] : []
    )
  ).toEqual([interrupted.id, also.id]);

  const [session] = await owner.step("DATABASE_QUERY", () =>
    t.db
      .select({ id: agentSessions.id })
      .from(agentSessions)
      .where(eq(agentSessions.agentId, broken.lead.id))
  );
  const refused = owner.acquire(
    () =>
      claimNextRun(t.db, broken.lead.id, {
        tokenDigest: randomUUID(),
        source,
      }),
    "ends by itself",
    "a claim over a broken session"
  );
  expect(await owner.rejection(refused, "DATABASE_QUERY")).toEqual(
    failureOf(StoredContractError, {
      code: "STORED_CONTRACT_BROKEN",
      site: { table: "agent_sessions", id: session!.id, reading: "state" },
    })
  );
  expect((await other.claim())!.run.sessionBefore).toEqual({ at: "kept" });
});
