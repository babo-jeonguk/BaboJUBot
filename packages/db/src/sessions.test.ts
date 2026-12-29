import { randomUUID } from "node:crypto";
import type { Execution, SessionState } from "@babojubot/contracts";
import {
  planOrganizationCreation,
  planOwnerMessage,
  type FinishedRun,
  type PlacedSession,
} from "@babojubot/core";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { eq, sql, type SQL } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { insertOwnerMessage } from "./conversations.ts";
import {
  claimCompaction,
  finishCompaction,
  listCompactionCandidates,
} from "./compaction.ts";
import { insertOrganizationCreation } from "./organizations.ts";
import { updateAgentProvider, updateProviderLimit } from "./providers.ts";
import {
  claimNextRun,
  endRunBeforeModel,
  finishRun,
  interruptRun,
  recoverInterruptedRuns,
} from "./runs.ts";
import { agentSessions, taskComments, tasks, wakes } from "./schema.ts";
import { StoredContractError } from "./stored-contract.ts";
import {
  acquireTestDatabase,
  databaseBefore,
  databaseRefusal,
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
const placed = (
  state: SessionState,
  execution: Execution = "host"
): PlacedSession => ({ execution, state });
const ended = (nextSession: PlacedSession | null): FinishedRun => ({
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
  const turn = async (next: PlacedSession | null) => {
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
  sessionBefore: PlacedSession | null;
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
    expect(turnFields(await org.turn(placed({ at: "A" })))).toEqual({
      provider: "fake",
      sessionTaskId: a,
      sessionBefore: null,
    });
    await org.send("안녕");
    expect(turnFields(await org.turn(placed({ at: "agent" })))).toEqual({
      provider: "fake",
      sessionTaskId: null,
      sessionBefore: null,
    });
    await org.assign(a);
    expect(turnFields(await org.turn(placed({ at: "A2" })))).toEqual({
      provider: "fake",
      sessionTaskId: a,
      sessionBefore: placed({ at: "A" }),
    });
    // 다른 작업이나 작업 없는 깨우기가 섞이면 에이전트 세션이다.
    await org.assign(a);
    await org.assign(b);
    expect(turnFields(await org.turn(placed({ at: "agent2" })))).toEqual({
      provider: "fake",
      sessionTaskId: null,
      sessionBefore: placed({ at: "agent" }),
    });
    await org.assign(b);
    await org.send("이것도");
    expect(turnFields(await org.turn(null))).toEqual({
      provider: "fake",
      sessionTaskId: null,
      sessionBefore: placed({ at: "agent2" }),
    });
    // 세션을 비운 자리는 새 세션이고, 다른 자리는 그대로다.
    await org.send("다시");
    expect((await org.turn(null)).sessionBefore).toBeNull();
    await org.assign(a);
    expect((await org.turn(null)).sessionBefore).toEqual(placed({ at: "A2" }));
  });

  it("clears every session of the agent on a provider change, keeps them on a model change, and a late finish from before the change brings none back", async () => {
    const t = await database();
    const org = await organization(t);
    const a = await org.task();
    await org.assign(a);
    await org.turn(placed({ at: "A" }));
    await org.send("하나");
    await org.turn(placed({ at: "agent" }));

    expect((await org.changeProvider("fake", "fake-max")).kind).toBe("ok");
    await org.send("모델만 바꿈");
    expect((await org.turn(placed({ at: "agent-2" }))).sessionBefore).toEqual(
      placed({ at: "agent" })
    );

    // 실행 중에 A→B→A로 바꾼다. 옛 실행 시도가 늦게 끝나도 세션을 되살리지 않는다.
    await org.send("길게");
    const late = (await org.claim())!;
    expect(late.run.sessionBefore).toEqual(placed({ at: "agent-2" }));
    await org.changeProvider("fake-2", null);
    await org.changeProvider("fake", null);
    await owner.step("DATABASE_QUERY", () =>
      finishRun(t.db, late.run.id, ended(placed({ at: "stale" })), source)
    );

    await org.send("새로");
    expect(turnFields(await org.turn(placed({ at: "fresh" })))).toEqual({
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
    await org.turn(placed({ at: "before" }));
    await org.send("멈출 실행");
    await org.claim();
    await owner.step("DATABASE_QUERY", () =>
      recoverInterruptedRuns(t.db, source)
    );
    expect((await org.turn(null)).sessionBefore).toEqual(
      placed({ at: "before" })
    );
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
          ...ended(placed({ at: taskId })),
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
      await org.turn(placed({ at: "kept" }));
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
      expect((await org.claim())!.run.sessionBefore).toEqual(
        placed({ at: "kept" })
      );
    }
  );
});

it("ends every interrupted run at start whatever session it had stored, and fails only the next run of the agent whose session is broken", async () => {
  const t = await database();
  const broken = await organization(t);
  const other = await organization(t);
  for (const org of [broken, other]) {
    await org.send("안녕");
    await org.turn(placed({ at: "kept" }));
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
  expect((await other.claim())!.run.sessionBefore).toEqual(
    placed({ at: "kept" })
  );
});

describe("a session and where it was made", () => {
  /** 이 컴퓨터에서 만든 세션이 있고, 그 세션을 받은 다음 실행 시도가 돌고 있다. */
  const holding = async () => {
    const t = await database();
    const org = await organization(t);
    await org.send("하나");
    await org.turn(placed({ at: "kept" }));
    await org.send("둘");
    const run = (await org.claim())!.run;
    return { t, org, run };
  };

  const endings = {
    "a failure without a session": (t, runId) =>
      finishRun(t.db, runId, { ...ended(null), stopReason: "failed" }, source),
    "a server restart": (t, runId) => interruptRun(t.db, runId, source),
    "an end before the model": (t, runId) =>
      endRunBeforeModel(t.db, runId, "cancelled", source),
  } satisfies Record<
    string,
    (t: OwnedTestDatabase, runId: string) => Promise<unknown>
  >;
  it.each(Object.entries(endings))(
    "stays with the execution that made it after %s",
    async (_name, end) => {
      const { t, org, run } = await holding();
      await owner.step("DATABASE_QUERY", () => end(t, run.id));
      await org.send("셋");
      expect((await org.claim())!.run.sessionBefore).toEqual(
        placed({ at: "kept" })
      );
    }
  );

  it("moves to the execution of the run that made the next session, also when that run failed", async () => {
    const { t, org, run } = await holding();
    const next = placed({ at: "isolated" }, "container");
    await owner.step("DATABASE_QUERY", () =>
      finishRun(t.db, run.id, { ...ended(next), stopReason: "failed" }, source)
    );
    await org.send("셋");
    expect((await org.turn(placed({ at: "back" }))).sessionBefore).toEqual(
      next
    );
    await org.send("넷");
    expect((await org.claim())!.run.sessionBefore).toEqual(
      placed({ at: "back" })
    );
  });

  it("is never stored without the execution that made it", async () => {
    const { t, org, run } = await holding();
    const refusalOf = (statement: SQL) =>
      owner.step("DATABASE_QUERY", () =>
        databaseRefusal(t.db.execute(statement))
      );
    const halves = [
      sql`update runs set session_before_execution = null where id = ${run.id}`,
      sql`update runs set session_before = null where id = ${run.id}`,
      sql`update runs set session_before_execution = 'elsewhere' where id = ${run.id}`,
    ];
    for (const half of halves)
      expect(await refusalOf(half)).toMatchObject({
        code: "23514",
        constraint: "runs_session_before_check",
      });
    expect(
      await refusalOf(
        sql`update agent_sessions set execution = 'elsewhere' where agent_id = ${org.lead.id}`
      )
    ).toMatchObject({
      code: "23514",
      constraint: "agent_sessions_execution_check",
    });
    expect(
      await refusalOf(
        sql`update agent_sessions set execution = null where agent_id = ${org.lead.id}`
      )
    ).toMatchObject({ code: "23502", column: "execution" });
  });
});

it("migration 0036 ends every stored AI session once and leaves the organization's own records as they were", async () => {
  const { pool, migrateAll } = await databaseBefore(
    owner,
    "0036_session_execution"
  );
  const query = (text: string, values?: unknown[]) =>
    owner.step(
      "DATABASE_QUERY",
      async () => (await pool.query(text, values)).rows
    );
  const org = randomUUID();
  const lead = randomUUID();
  const conversation = randomUUID();
  const finished = randomUUID();
  const running = randomUUID();
  await query(
    `insert into organizations (id, name, goal, stage, created_at) values ($1, '조직', '목표', 'researching', now())`,
    [org]
  );
  await query(
    `insert into agents (id, organization_id, role, name, provider, created_at) values ($1, $2, 'lead', 'Research Lead', 'codex', now())`,
    [lead, org]
  );
  await query(
    `insert into conversations (id, organization_id, title, is_default, created_at) values ($1, $2, '기본 대화', true, now())`,
    [conversation, org]
  );
  await query(
    `insert into messages (id, organization_id, agent_id, conversation_id, author, body, delivery, created_at)
    values ($1, $2, $3, $4, 'owner', '예전 메시지', 'next_run', now())`,
    [randomUUID(), org, lead, conversation]
  );
  // 앞의 실행 시도는 끝났고, 뒤의 것은 서버가 갑자기 멈춰 실행 중으로 남았다.
  await query(
    `insert into runs (id, organization_id, agent_id, status, token_digest, provider, summary, session_before, session_after, started_at, finished_at)
    values ($1, $3, $4, 'completed', 'digest-1', 'codex', '요약', '{"id":"old-1"}', '{"id":"old-2"}', now(), now()),
      ($2, $3, $4, 'running', 'digest-2', 'codex', null, '{"id":"old-2"}', null, now(), null)`,
    [finished, running, org, lead]
  );
  await query(
    `insert into agent_sessions (organization_id, agent_id, provider, state, maintenance, run_id)
    values ($1, $2, 'codex', '{"id":"old-2"}', '{"tokens":1}', $3)`,
    [org, lead, finished]
  );
  const records = async () => ({
    organizations: await query(`select * from organizations`),
    agents: await query(`select * from agents`),
    conversations: await query(`select * from conversations`),
    messages: await query(`select * from messages`),
    runs: await query(
      `select id, status, provider, summary, session_after, started_at, finished_at from runs order by token_digest`
    ),
  });
  const before = await records();

  await migrateAll();

  expect(await query(`select id from agent_sessions`)).toEqual([]);
  // 실행 중으로 남은 실행 시도의 정산이 옛 세션을 되살리지 않는다.
  expect(
    await query(
      `select session_before, session_before_execution from runs order by token_digest`
    )
  ).toEqual([
    { session_before: null, session_before_execution: null },
    { session_before: null, session_before_execution: null },
  ]);
  expect(await records()).toEqual(before);
});
