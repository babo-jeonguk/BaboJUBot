import { randomUUID } from "node:crypto";
import { type Event, type Usage, type WakeReason } from "@babojubot/contracts";
import { only, present } from "@babojubot/contracts/testing";
import { planOwnerMessage, type FinishedRun } from "@babojubot/core";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { insertOwnerMessage } from "./conversations.ts";
import { createdOrganization } from "./organization-scene-support.ts";
import { updateAgentProvider, updateProviderLimit } from "./providers.ts";
import {
  appendRunActivity,
  authenticateRun,
  claimNextRun,
  finishRun,
  interruptRun,
  listAgentsWithPendingWakes,
  loadRunContext,
  recoverInterruptedRuns,
} from "./runs.ts";
import { findRunDetail, listRuns } from "./run-views.ts";
import {
  insertEvent,
  lockOrganization,
  lockRunningRun,
  requestCancellation,
} from "./rows.ts";
import { agents, organizations, runs } from "./schema.ts";
import { toolWrite } from "./tool-calls.ts";
import {
  acquireTestDatabase,
  failRunEnd,
  lockWaiting,
  type OwnedTestDatabase,
  databaseRefusal,
  queuedOn,
  listConversationMessages,
} from "./testing.ts";
import { neverAborted, testFolders } from "@babojubot/process/testing";
import { awaitedLater } from "@babojubot/process/test-cleanup";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB에 질의하는 단계. */
    DATABASE_QUERY: Record<string, never>;
    /** 다른 연결이 잠금을 기다리기 시작하기까지. */
    RUNS_LOCK_WAIT: Record<string, never>;
    /** 에이전트 행을 잠그기까지. */
    RUNS_AGENT_LOCKED: Record<string, never>;
    /** 에이전트 행을 놓기까지. */
    RUNS_AGENT_RELEASED: Record<string, never>;
    /** 조직 행을 잠근 채 단계 전이가 시작되기까지. */
    RUNS_ORGANIZATION_LOCKED: Record<string, never>;
    /** 실행 시도 종료 결함을 거는 단계. */
    RUNS_FAULT_ARM: Record<string, never>;
    /** 실행 시도 종료 결함을 걷는 단계. */
    RUNS_FAULT_REMOVE: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
let t: OwnedTestDatabase;
beforeEach(async () => {
  t = await acquireTestDatabase(owner);
  // 한 검사가 진행 중인 실행 시도를 여럿 남긴다. 가짜 연결의 동시 실행 상한을 풀어 서로 막지 않게 한다.
  await owner.step("DATABASE_QUERY", () =>
    updateProviderLimit(t.db, "fake", 0)
  );
});

/** 정리가 끝을 확인하는 제품 호출. 소유자에 등록한 뒤 시작한다. 끝나면 쓰던 연결을 스스로 돌려주므로 놓을 것은 없다. */
const ownedCall = <T>(call: () => Promise<T>) =>
  owner.step("DATABASE_QUERY", call);

const runFinishedEventView = (event: Event) => {
  switch (event.type) {
    case "run.finished": {
      const { runId, agentId, stopReason, summary, requeuedWakeIds, error } =
        event.payload;
      return {
        type: event.type,
        payload: {
          runId,
          agentId,
          stopReason,
          summary,
          requeuedWakeIds,
          errorRecorded: error !== null,
        },
      };
    }
    default:
      return event;
  }
};

const finishResultView = (result: Awaited<ReturnType<typeof finishRun>>) =>
  result.kind === "ok"
    ? {
        kind: result.kind,
        value: result.value,
        events: result.after.events.map(runFinishedEventView),
        woken: result.after.woken,
        providersFreed: result.after.providersFreed,
      }
    : result;

const source = { newId: randomUUID, now: () => new Date() };
const completed: FinishedRun = {
  stopReason: "completed",
  error: null,
  summary: "끝",
  usage: null,
  nextSession: null,
};

/** 시작되지 않을 수도 있는 가져오기. 여럿이 겨루거나, 시작되는지가 시험이 보는 답일 때 쓴다. */
const contender = (agentId: string) => () =>
  owner.step("DATABASE_QUERY", () =>
    claimNextRun(t.db, agentId, { tokenDigest: randomUUID(), source })
  );

const messageIdOf = (reason: WakeReason) =>
  reason.kind === "owner_message" ? reason.messageId : undefined;

async function organization(choice?: {
  provider: string;
  model: string | null;
}) {
  const { creation, lead, defaultConversation, claim } =
    await createdOrganization({
      db: t.db,
      owner,
      source,
      firstEnd: completed,
      choice,
    });
  const send = async (body: string) => {
    const plan = planOwnerMessage(
      { organizationId: lead.organizationId, agents: creation.agents },
      defaultConversation,
      { body, delivery: "next_run" },
      source
    );
    await owner.step("DATABASE_QUERY", () => insertOwnerMessage(t.db, plan));
    return plan.message;
  };
  const listConversation = () =>
    owner.step("DATABASE_QUERY", () =>
      listConversationMessages(
        t.db,
        lead.organizationId,
        defaultConversation.id
      )
    );
  return { lead, send, claim, listConversation };
}

describe("provider connection admission", () => {
  // 연결 ID를 테스트마다 따로 써서 같은 DB의 다른 테스트 실행 시도가 세어지지 않게 한다.
  const connection = () => `p-${randomUUID().slice(0, 8)}`;
  const waiting = async (provider: string) => {
    const org = await organization({ provider, model: null });
    await org.send("일");
    return org;
  };

  it("starts no more runs on a connection than its cap across organizations, while other connections run independently", async () => {
    const shared = connection();
    const other = connection();
    await owner.step("DATABASE_QUERY", () =>
      updateProviderLimit(t.db, shared, 1)
    );
    await owner.step("DATABASE_QUERY", () =>
      updateProviderLimit(t.db, other, 1)
    );
    const claimedOrg = await waiting(shared);
    const nextOrg = await waiting(shared);
    const lastOrg = await waiting(shared);
    const elsewhere = await waiting(other);

    const [admitted, ...refused] = await queuedOn(
      owner,
      t.db,
      { providerLimit: shared },
      [claimedOrg, nextOrg, lastOrg].map((org) => contender(org.lead.id))
    );
    expect(refused).toEqual([undefined, undefined]);
    const started = present(admitted, "the run admitted under the cap");
    expect({ ...started.run }).toEqual({
      id: started.run.id,
      organizationId: claimedOrg.lead.organizationId,
      agentId: claimedOrg.lead.id,
      provider: shared,
      model: null,
      instructionsBundleVersion: null,
      sessionBefore: null,
      sessionTaskId: null,
      sessionGeneration: 0,
      startedAt: started.run.startedAt,
    });
    // 다른 연결은 그 연결의 상한만 따른다.
    expect(await contender(elsewhere.lead.id)()).toMatchObject({
      run: { agentId: elsewhere.lead.id },
    });

    // 상한을 넘는 깨우기는 그대로 기다리며, 가장 오래 기다린 에이전트부터 다시 촉진할 수 있다.
    expect(
      await owner.step("DATABASE_QUERY", () =>
        listAgentsWithPendingWakes(t.db, { provider: shared })
      )
    ).toEqual([nextOrg.lead.id, lastOrg.lead.id]);

    await owner.step("DATABASE_QUERY", () =>
      finishRun(t.db, started.run.id, completed, source)
    );
    const [next, last] = await queuedOn(
      owner,
      t.db,
      { providerLimit: shared },
      [nextOrg, lastOrg].map((org) => contender(org.lead.id))
    );
    expect(next?.run.agentId).toBe(nextOrg.lead.id);
    expect(last).toBeUndefined();
  });

  it("keeps runs going when the cap drops, admits again only below the new cap, and treats 0 as unlimited", async () => {
    const provider = connection();
    const [a, b, c] = [
      await waiting(provider),
      await waiting(provider),
      await waiting(provider),
    ];
    const runA = await a.claim();
    const runB = await b.claim();
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNextRun(t.db, c.lead.id, { tokenDigest: randomUUID(), source })
      )
    ).toBeUndefined();

    await owner.step("DATABASE_QUERY", () =>
      updateProviderLimit(t.db, provider, 1)
    );
    // 줄여도 진행 중인 실행 시도는 끊지 않는다.
    const stillRunning = await owner.step("DATABASE_QUERY", () =>
      t.db
        .select({ n: sql<number>`count(*)::int` })
        .from(runs)
        .where(
          sql`${runs.provider} = ${provider} and ${runs.status} = 'running'`
        )
    );
    expect(stillRunning).toEqual([{ n: 2 }]);
    await owner.step("DATABASE_QUERY", () =>
      finishRun(t.db, runA.run.id, completed, source)
    );
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNextRun(t.db, c.lead.id, { tokenDigest: randomUUID(), source })
      )
    ).toBeUndefined();
    await owner.step("DATABASE_QUERY", () =>
      finishRun(t.db, runB.run.id, completed, source)
    );
    expect(await contender(c.lead.id)()).toMatchObject({
      run: { agentId: c.lead.id },
    });

    await owner.step("DATABASE_QUERY", () =>
      updateProviderLimit(t.db, provider, 0)
    );
    await a.send("둘");
    await b.send("둘");
    expect(await contender(a.lead.id)()).toMatchObject({
      run: { agentId: a.lead.id },
    });
    expect(await contender(b.lead.id)()).toMatchObject({
      run: { agentId: b.lead.id },
    });
  });

  it("pins the agent's provider and model on each run and starts a new session after a provider change", async () => {
    const provider = connection();
    const { lead, send, claim } = await organization({
      provider,
      model: "m1",
    });
    await send("하나");
    const first = await claim();
    expect({ ...first.run }).toEqual({
      id: first.run.id,
      organizationId: lead.organizationId,
      agentId: lead.id,
      provider,
      model: "m1",
      instructionsBundleVersion: null,
      sessionBefore: null,
      sessionTaskId: null,
      sessionGeneration: 0,
      startedAt: first.run.startedAt,
    });
    await owner.step("DATABASE_QUERY", () =>
      finishRun(
        t.db,
        first.run.id,
        {
          ...completed,
          nextSession: { execution: "host", state: { turn: 1 } },
        },
        source
      )
    );

    // 실행 중에 바꿔도 그 실행 시도는 고정한 값으로 끝나고, 다음 실행 시도가 새 값이다.
    await send("둘");
    const second = await claim();
    expect(second.run.sessionBefore).toEqual({
      execution: "host",
      state: { turn: 1 },
    });
    const other = connection();
    expect(
      (
        await owner.step("DATABASE_QUERY", () =>
          updateAgentProvider(t.db, lead.organizationId, lead.id, {
            provider: other,
            model: null,
          })
        )
      ).kind
    ).toBe("ok");
    const [pinned] = await owner.step("DATABASE_QUERY", () =>
      listRuns(t.db, lead.organizationId, {
        agentId: lead.id,
        limit: 1,
      })
    );
    expect(pinned).toEqual({
      id: second.run.id,
      organizationId: lead.organizationId,
      agentId: lead.id,
      status: "running",
      provider,
      model: "m1",
      cancelReason: null,
      summary: null,
      error: null,
      startedAt: second.run.startedAt,
      finishedAt: null,
      wakeCount: 1,
    });
    await owner.step("DATABASE_QUERY", () =>
      finishRun(
        t.db,
        second.run.id,
        {
          ...completed,
          nextSession: { execution: "host", state: { turn: 2 } },
        },
        source
      )
    );
    await send("셋");
    const third = await claim();
    expect({ ...third.run }).toEqual({
      id: third.run.id,
      organizationId: lead.organizationId,
      agentId: lead.id,
      provider: other,
      model: null,
      instructionsBundleVersion: null,
      sessionBefore: null,
      sessionTaskId: null,
      sessionGeneration: 1,
      startedAt: third.run.startedAt,
    });
  });
});

describe("wake queue admission", () => {
  it("bundles every pending wake into one run and holds later wakes for the next run", async () => {
    const { lead, send, claim, listConversation } = await organization();
    const first = await send("하나");
    const second = await send("둘");

    const run1 = await claim();
    expect(run1.wakeReasons.map(messageIdOf)).toEqual([first.id, second.id]);
    expect({
      type: run1.event.type,
      payload:
        run1.event.type === "run.started"
          ? {
              runId: run1.event.payload.runId,
              agentId: run1.event.payload.agentId,
              wakeIds: run1.event.payload.wakeIds,
            }
          : null,
    }).toEqual({
      type: "run.started",
      payload: {
        runId: run1.run.id,
        agentId: lead.id,
        wakeIds: run1.wakeReasons.map((reason) => reason.wakeId),
      },
    });

    const third = await send("셋");
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNextRun(t.db, lead.id, { tokenDigest: randomUUID(), source })
      )
    ).toBeUndefined();

    // 실행 중 도착한 메시지는 지금 실행 시도의 맥락에 섞이지 않는다.
    const context = await owner.step("DATABASE_QUERY", () =>
      loadRunContext(t.db, run1.run.id)
    );
    expect(context?.wakeReasons.map(messageIdOf)).toEqual([
      first.id,
      second.id,
    ]);
    expect(context?.context.conversation.map((m) => m.body)).toEqual([
      "하나",
      "둘",
    ]);

    expect(
      finishResultView(
        await owner.step("DATABASE_QUERY", () =>
          finishRun(t.db, run1.run.id, completed, source)
        )
      )
    ).toEqual({
      kind: "ok",
      value: "ended",
      events: [
        {
          type: "run.finished",
          payload: {
            runId: run1.run.id,
            agentId: lead.id,
            stopReason: "completed",
            summary: "끝",
            requeuedWakeIds: undefined,
            errorRecorded: false,
          },
        },
      ],
      woken: [],
      providersFreed: ["fake"],
    });
    const run2 = await claim();
    expect(run2.wakeReasons.map(messageIdOf)).toEqual([third.id]);

    const conversation = await listConversation();
    expect(conversation.map((m) => [m.body, m.deliveredToRunId])).toEqual([
      ["하나", run1.run.id],
      ["둘", run1.run.id],
      ["셋", run2.run.id],
    ]);
  });

  it("lets only one of many concurrent claims start a run for the agent", async () => {
    const { lead, send } = await organization();
    const sent = [];
    for (const body of ["a", "b", "c"]) sent.push(await send(body));

    const [started, ...refused] = await queuedOn(
      owner,
      t.db,
      { agent: lead.id },
      Array.from({ length: 6 }, () => contender(lead.id))
    );
    expect(refused).toEqual(Array.from({ length: 5 }, () => undefined));
    // 개수가 아니라 보낸 메시지 셋을 도착 순서대로 한 번씩 받았는지 본다.
    expect(started?.wakeReasons.map(messageIdOf)).toEqual(
      sent.map((message) => message.id)
    );
    const listed = await owner.step("DATABASE_QUERY", () =>
      listRuns(t.db, lead.organizationId, {
        agentId: lead.id,
      })
    );
    // 생성 깨우기를 받은 첫 실행 시도는 이미 끝났다.
    expect(listed.map((r) => r.status).sort()).toEqual([
      "completed",
      "running",
    ]);
  });

  it("does not let one agent's run hold back another agent", async () => {
    const a = await organization();
    const b = await organization();
    await a.send("a");
    await b.send("b");

    const gate = owner.gate();
    const holding = owner.acquire(
      () =>
        t.db.transaction(async (tx) => {
          await tx
            .select()
            .from(agents)
            .where(eq(agents.id, a.lead.id))
            .for("update");
          await gate.wait(neverAborted);
        }),
      "ends by itself",
      "the transaction holding the first agent"
    );
    await owner.wait(gate.arrived, "RUNS_AGENT_LOCKED", { unless: holding });
    const claimingA = awaitedLater(a.claim());
    await someoneWaitsForALock();
    // A의 시작이 줄에 선 동안 B의 시작은 끝까지 간다.
    expect((await b.claim()).run.agentId).toBe(b.lead.id);
    gate.open();
    await owner.within(holding, "RUNS_AGENT_RELEASED");
    expect((await claimingA).run.agentId).toBe(a.lead.id);
  });
});

/** 다른 연결이 행 잠금을 기다리기 시작할 때까지. */
const someoneWaitsForALock = () => lockWaiting(owner, "RUNS_LOCK_WAIT", t.db);

describe("admission and organization stage", () => {
  it("serializes a claim behind a stage transition that wakes the same agent, and refuses it once the organization is completed", async () => {
    const { lead, send } = await organization();
    await send("완료 직전 메시지");
    const gate = owner.gate();
    const locked = owner.signal();
    // 단계 전이처럼 조직 행을 잠근 채, 같은 에이전트를 가리키는 기록(FK로 에이전트 행 KEY SHARE)을 남기고 완료로 넘긴다.
    const transition = awaitedLater(
      ownedCall(() =>
        t.db.transaction(async (tx) => {
          await lockOrganization(tx, lead.organizationId);
          locked.fire();
          await gate.wait(neverAborted);
          await insertEvent(tx, {
            organizationId: lead.organizationId,
            type: "message.created",
            payload: {
              messageId: randomUUID(),
              agentId: lead.id,
              conversationId: randomUUID(),
              author: "owner",
              runId: null,
            },
          });
          await tx
            .update(organizations)
            .set({ stage: "completed" })
            .where(eq(organizations.id, lead.organizationId));
        })
      )
    );
    await owner.wait(locked.arrived, "RUNS_ORGANIZATION_LOCKED", {
      unless: owner.observe(transition, "the stage transition"),
    });
    const claiming = awaitedLater(contender(lead.id)());
    await someoneWaitsForALock();
    gate.open();

    // 에이전트 행을 먼저 잠그는 admission이면 여기서 교착(40P01)한다.
    await transition;
    expect(await claiming).toBeUndefined();
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNextRun(t.db, lead.id, { tokenDigest: randomUUID(), source })
      )
    ).toBeUndefined();
    expect(
      await owner.step("DATABASE_QUERY", () => listAgentsWithPendingWakes(t.db))
    ).toEqual([]);
  });

  it("lets a stage transition wait for a claim that already holds the organization", async () => {
    const { lead, send, claim } = await organization();
    await send("먼저 온 메시지");
    const run = await claim();
    await send("실행 중 메시지");
    await owner.step("DATABASE_QUERY", () =>
      t.db
        .update(organizations)
        .set({ stage: "completed" })
        .where(eq(organizations.id, lead.organizationId))
    );
    // 이미 시작한 실행 시도는 그대로이고, 남은 깨우기는 끝난 뒤 실행 시도가 되지 않는다.
    expect(
      await owner.step("DATABASE_QUERY", () =>
        finishRun(t.db, run.run.id, completed, source)
      )
    ).toBeDefined();
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNextRun(t.db, lead.id, { tokenDigest: randomUUID(), source })
      )
    ).toBeUndefined();
  });
});

describe("control commands", () => {
  it("lets a tool write wait behind a cancellation without a deadlock and then refuses it", async () => {
    const { lead, send, claim } = await organization();
    await send("x");
    const digest = randomUUID();
    const claimed = await claim(digest);
    const runId = claimed.run.id;
    const gate = owner.gate();
    const locked = owner.signal();
    // 제어 명령처럼 조직 행을 잠근 채, 도구 쓰기가 기다리기 시작한 뒤 실행 시도 행에 취소를 요청한다.
    const cancelling = awaitedLater(
      ownedCall(() =>
        t.db.transaction(async (tx) => {
          await lockOrganization(tx, lead.organizationId);
          locked.fire();
          await gate.wait(neverAborted);
          await tx
            .update(runs)
            .set({ cancelReason: "organization_paused" })
            .where(eq(runs.id, runId));
        })
      )
    );
    await owner.wait(locked.arrived, "RUNS_ORGANIZATION_LOCKED", {
      unless: owner.observe(
        cancelling,
        "the cancellation holding the organization"
      ),
    });
    let wrote = false;
    const writing = awaitedLater(
      ownedCall(() =>
        toolWrite(
          t.db,
          { id: runId, agentRole: "lead" },
          "record_goal",
          ["not_found"],
          {
            activity: {
              source: "control_plane",
              activity: {
                type: "org_tool",
                tool: "record_goal",
                summary: "x",
              },
            },
          },
          async () => {
            wrote = true;
            return { kind: "invalid", problem: "not_found" };
          }
        )
      )
    );
    await someoneWaitsForALock();
    gate.open();

    // 실행 시도 행을 먼저 잠그는 도구 쓰기면 여기서 교착(40P01)한다.
    await cancelling;
    expect(await writing).toEqual({ kind: "run_finished" });
    expect(wrote).toBe(false);
    expect(
      await owner.step("DATABASE_QUERY", () => authenticateRun(t.db, digest))
    ).toBeUndefined();
    // 프로바이더가 돌려준 결과와 상관없이 취소로 끝나고, 그 뒤에야 다음 실행 시도가 생긴다.
    await send("y");
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNextRun(t.db, lead.id, { tokenDigest: randomUUID(), source })
      )
    ).toBeUndefined();
    await owner.step("DATABASE_QUERY", () =>
      finishRun(t.db, runId, completed, source)
    );
    const listed = await owner.step("DATABASE_QUERY", () =>
      listRuns(t.db, lead.organizationId)
    );
    const found = only(
      listed.filter((r) => r.id === runId),
      "the cancelled run"
    );
    expect(found).toEqual({
      id: runId,
      organizationId: lead.organizationId,
      agentId: lead.id,
      status: "cancelled",
      provider: "fake",
      model: null,
      cancelReason: "organization_paused",
      summary: "끝",
      error: null,
      startedAt: claimed.run.startedAt,
      finishedAt: found.finishedAt,
      wakeCount: 1,
    });
    expect(found.finishedAt).not.toBeNull();
    expect(await contender(lead.id)()).toMatchObject({
      run: { agentId: lead.id },
    });
  });
});

describe("run termination", () => {
  it("finishes a run once and then closes its token", async () => {
    const { lead, send, claim } = await organization();
    await send("x");
    const digest = randomUUID();
    const runId = (await claim(digest)).run.id;

    expect(
      await owner.step("DATABASE_QUERY", () => authenticateRun(t.db, digest))
    ).toEqual({
      id: runId,
      organizationId: lead.organizationId,
      agentId: lead.id,
      agentRole: "lead",
    });
    const first = finishResultView(
      await owner.step("DATABASE_QUERY", () =>
        finishRun(t.db, runId, { ...completed, usage: usage(10) }, source)
      )
    );
    expect(first).toEqual({
      kind: "ok",
      value: "ended",
      events: [
        {
          type: "run.finished",
          payload: {
            runId,
            agentId: lead.id,
            stopReason: "completed",
            summary: "끝",
            requeuedWakeIds: undefined,
            errorRecorded: false,
          },
        },
      ],
      woken: [],
      providersFreed: ["fake"],
    });

    // 같은 종료를 다시 저장해도(commit 응답을 잃은 재시도) 상태·사용량·Event는 그대로이고 자리를 기다리는 에이전트는 다시 촉진한다.
    const eventsBefore = await runEventCount(runId);
    expect(
      await owner.step("DATABASE_QUERY", () =>
        finishRun(
          t.db,
          runId,
          { ...completed, stopReason: "failed", usage: usage(99) },
          source
        )
      )
    ).toEqual({
      kind: "ok",
      value: "already_ended",
      after: { events: [], providersFreed: ["fake"] },
    });
    expect(await runEventCount(runId)).toBe(eventsBefore);
    const [row] = await owner.step("DATABASE_QUERY", () =>
      t.db
        .select({ status: runs.status, usage: runs.usage })
        .from(runs)
        .where(eq(runs.id, runId))
    );
    expect(row).toEqual({ status: "completed", usage: usage(10) });
    expect(
      await owner.step("DATABASE_QUERY", () => authenticateRun(t.db, digest))
    ).toBeUndefined();
    expect(
      await owner.step("DATABASE_QUERY", () =>
        appendRunActivity(t.db, runId, {
          source: "runtime",
          activity: { type: "progress", text: "늦은 활동" },
        })
      )
    ).toBeUndefined();
  });

  it("frees no provider slot for a run that does not exist", async () => {
    const result = { ...completed };
    expect(
      await owner.step("DATABASE_QUERY", () =>
        finishRun(t.db, randomUUID(), result, source)
      )
    ).toEqual({
      kind: "refused",
      reason: "not_found",
    });
    expect(
      await owner.step("DATABASE_QUERY", () =>
        interruptRun(t.db, randomUUID(), source)
      )
    ).toEqual({
      kind: "refused",
      reason: "not_found",
    });
  });

  it("frees the provider the run was admitted on after the agent switched providers", async () => {
    const { lead, send, claim } = await organization();
    await send("x");
    const runId = (await claim()).run.id;
    expect(
      (
        await owner.step("DATABASE_QUERY", () =>
          updateAgentProvider(t.db, lead.organizationId, lead.id, {
            provider: "fake-2",
            model: null,
          })
        )
      ).kind
    ).toBe("ok");

    expect(
      finishResultView(
        await owner.step("DATABASE_QUERY", () =>
          finishRun(t.db, runId, completed, source)
        )
      )
    ).toEqual({
      kind: "ok",
      value: "ended",
      events: [
        {
          type: "run.finished",
          payload: {
            runId,
            agentId: lead.id,
            stopReason: "completed",
            summary: "끝",
            requeuedWakeIds: undefined,
            errorRecorded: false,
          },
        },
      ],
      woken: [],
      providersFreed: ["fake"],
    });
  });

  it("leaves the run, its usage, its session, and its Events untouched when the end cannot be saved, and saves the same end on retry", async () => {
    const { lead, send, claim } = await organization();
    await send("x");
    const runId = (await claim()).run.id;
    const ending: FinishedRun = {
      ...completed,
      usage: usage(7),
      nextSession: { execution: "host", state: { at: "after" } },
    };
    const eventsBefore = await runEventCount(runId);

    expect(
      await failingRunFinishedEvents(runId, async () => {
        expect(
          await owner.step("DATABASE_QUERY", () =>
            databaseRefusal(finishRun(t.db, runId, ending, source))
          )
        ).toEqual({
          code: "P0001",
          constraint: undefined,
          table: undefined,
          column: undefined,
        });
      })
    ).toBe(1);
    const [kept] = await owner.step("DATABASE_QUERY", () =>
      t.db
        .select({
          status: runs.status,
          usage: runs.usage,
          sessionAfter: runs.sessionAfter,
        })
        .from(runs)
        .where(eq(runs.id, runId))
    );
    expect(kept).toEqual({
      status: "running",
      usage: null,
      sessionAfter: null,
    });
    expect(await runEventCount(runId)).toBe(eventsBefore);

    expect(
      finishResultView(
        await owner.step("DATABASE_QUERY", () =>
          finishRun(t.db, runId, ending, source)
        )
      )
    ).toEqual({
      kind: "ok",
      value: "ended",
      events: [
        {
          type: "run.finished",
          payload: {
            runId,
            agentId: lead.id,
            stopReason: "completed",
            summary: "끝",
            requeuedWakeIds: undefined,
            errorRecorded: false,
          },
        },
      ],
      woken: [],
      providersFreed: ["fake"],
    });
    const [saved] = await owner.step("DATABASE_QUERY", () =>
      t.db
        .select({ status: runs.status, usage: runs.usage })
        .from(runs)
        .where(eq(runs.id, runId))
    );
    expect(saved).toEqual({ status: "completed", usage: usage(7) });
    expect(await runEventCount(runId)).toBe(eventsBefore + 1);
  });

  it("ends runs a stopped server left running and hands their wakes to a new run", async () => {
    const { lead, send, claim, listConversation } = await organization();
    const message = await send("x");
    const digest = randomUUID();
    const interrupted = await claim(digest);

    const after = await owner.step("DATABASE_QUERY", () =>
      recoverInterruptedRuns(t.db, source)
    );

    // 이 시험의 DB에서 실행 중으로 남은 실행 시도 하나가 끝난다.
    expect({
      events: after.events.map(runFinishedEventView),
      woken: after.woken,
      providersFreed: after.providersFreed,
    }).toEqual({
      events: [
        {
          type: "run.finished",
          payload: {
            runId: interrupted.run.id,
            agentId: lead.id,
            stopReason: "server_restart",
            summary: null,
            requeuedWakeIds: [
              only(interrupted.wakeReasons, "the wake of the interrupted run")
                .wakeId,
            ],
            errorRecorded: true,
          },
        },
      ],
      woken: [lead.id],
      providersFreed: ["fake"],
    });
    expect(
      await owner.step("DATABASE_QUERY", () => authenticateRun(t.db, digest))
    ).toBeUndefined();
    // 다시 불러도 이미 끝난 실행 시도는 그대로다.
    expect(
      await owner.step("DATABASE_QUERY", () =>
        recoverInterruptedRuns(t.db, source)
      )
    ).toEqual({
      events: [],
      woken: [],
      providersFreed: [],
    });
    expect(
      await owner.step("DATABASE_QUERY", () => listAgentsWithPendingWakes(t.db))
    ).toEqual([lead.id]);

    const next = await claim();
    expect(next.run.id).not.toBe(interrupted.run.id);
    expect(next.wakeReasons.map(messageIdOf)).toEqual([message.id]);
    // 옛 실행 시도의 기록은 받았던 깨우기를 그대로 보여 준다.
    const old = present(
      await owner.step("DATABASE_QUERY", () =>
        findRunDetail(t.db, lead.organizationId, interrupted.run.id)
      ),
      "the detail of the interrupted run"
    );
    expect({
      id: old.id,
      organizationId: old.organizationId,
      agentId: old.agentId,
      status: old.status,
      provider: old.provider,
      model: old.model,
      cancelReason: old.cancelReason,
      summary: old.summary,
      errorRecorded: old.error !== null,
      wakeCount: old.wakeCount,
      startedAt: old.startedAt,
    }).toEqual({
      id: interrupted.run.id,
      organizationId: lead.organizationId,
      agentId: lead.id,
      status: "server_restart",
      provider: "fake",
      model: null,
      cancelReason: null,
      summary: null,
      errorRecorded: true,
      wakeCount: 1,
      startedAt: interrupted.run.startedAt,
    });
    expect(old.wakeReasons.map(messageIdOf)).toEqual([message.id]);
    expect((await listConversation()).map((m) => m.deliveredToRunId)).toEqual([
      next.run.id,
    ]);
  });

  it("keeps an owner cancellation requested before the server stopped and does not hand its wakes over again", async () => {
    const { lead, send, claim } = await organization();
    await send("x");
    const claimed = await claim();
    await owner.step("DATABASE_QUERY", () =>
      t.db.transaction(async (tx) => {
        await lockRunningRun(tx, claimed.run.id);
        await requestCancellation(tx, {
          reason: "owner_interrupt",
          runIds: [claimed.run.id],
        });
      })
    );

    await owner.step("DATABASE_QUERY", () =>
      recoverInterruptedRuns(t.db, source)
    );

    const detail = present(
      await owner.step("DATABASE_QUERY", () =>
        findRunDetail(t.db, lead.organizationId, claimed.run.id)
      ),
      "the detail of the cancelled run"
    );
    expect({
      id: detail.id,
      organizationId: detail.organizationId,
      agentId: detail.agentId,
      status: detail.status,
      provider: detail.provider,
      model: detail.model,
      cancelReason: detail.cancelReason,
      summary: detail.summary,
      errorRecorded: detail.error !== null,
      wakeCount: detail.wakeCount,
      startedAt: detail.startedAt,
    }).toEqual({
      id: claimed.run.id,
      organizationId: lead.organizationId,
      agentId: lead.id,
      status: "cancelled",
      provider: "fake",
      model: null,
      cancelReason: "owner_interrupt",
      summary: null,
      errorRecorded: false,
      wakeCount: 1,
      startedAt: claimed.run.startedAt,
    });
    expect(detail.finishedAt).not.toBeNull();
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNextRun(t.db, lead.id, { tokenDigest: randomUUID(), source })
      )
    ).toBeUndefined();
  });

  it("keeps the runs it already ended when a later recovery fails, and ends only the rest on the next start", async () => {
    await owner.step("DATABASE_QUERY", () =>
      recoverInterruptedRuns(t.db, source)
    );
    const first = await organization();
    const second = await organization();
    await first.send("x");
    await second.send("y");
    const earlyClaim = await first.claim();
    const lateClaim = await second.claim();
    const early = earlyClaim.run.id;
    const late = lateClaim.run.id;

    expect(
      await failingRunFinishedEvents(late, async () => {
        expect(
          await owner.step("DATABASE_QUERY", () =>
            databaseRefusal(recoverInterruptedRuns(t.db, source))
          )
        ).toEqual({
          code: "P0001",
          constraint: undefined,
          table: undefined,
          column: undefined,
        });
      })
    ).toBe(1);
    const status = (runId: string) =>
      owner.step("DATABASE_QUERY", () =>
        t.db
          .select({ status: runs.status })
          .from(runs)
          .where(eq(runs.id, runId))
      );
    expect(await status(early)).toEqual([{ status: "server_restart" }]);
    expect(await status(late)).toEqual([{ status: "running" }]);
    const earlyEvents = await runEventCount(early);

    const after = await owner.step("DATABASE_QUERY", () =>
      recoverInterruptedRuns(t.db, source)
    );
    expect({
      events: after.events.map(runFinishedEventView),
      woken: after.woken,
      providersFreed: after.providersFreed,
    }).toEqual({
      events: [
        {
          type: "run.finished",
          payload: {
            runId: late,
            agentId: second.lead.id,
            stopReason: "server_restart",
            summary: null,
            requeuedWakeIds: [
              only(lateClaim.wakeReasons, "the wake of the late run").wakeId,
            ],
            errorRecorded: true,
          },
        },
      ],
      woken: [second.lead.id],
      providersFreed: ["fake"],
    });
    expect(await status(late)).toEqual([{ status: "server_restart" }]);
    expect(await runEventCount(early)).toBe(earlyEvents);
  });
});

async function runEventCount(runId: string) {
  const { rows } = await owner.step("DATABASE_QUERY", () =>
    t.db.execute<{ count: number }>(
      sql`select count(*)::int as count from events where payload->>'runId' = ${runId}`
    )
  );
  return only(rows, "the count of the run's Events").count;
}

/** 그 실행 시도의 종료 Event 기록이 실패하는 동안 `during`을 하고, 그동안 결함이 실패시킨 그 실행 시도의 종료 기록 수를 돌려준다. */
async function failingRunFinishedEvents(
  runId: string,
  during: () => Promise<void>
): Promise<number> {
  // 결함은 소유자에 등록한 뒤 건다. 시험은 `during` 뒤 곧바로 걷고(뒤의 저장은 결함 없이 돈다), 시험이 그 전에 실패하면 정리가 걷는다.
  // 걷기는 소유자의 `end`로 한 번만 한다(정리는 그 결과를 받는다).
  const fault = await owner.within(
    owner.acquire(
      () => failRunEnd(t.db, runId),
      (made, deadline) => deadline.within(made.remove(), "RUNS_FAULT_REMOVE"),
      "the run end fault"
    ),
    "RUNS_FAULT_ARM"
  );
  await during();
  const failed = await owner.step("DATABASE_QUERY", () => fault.failed());
  await owner.end(fault);
  return failed;
}

const usage = (inputTokens: number): Usage => ({
  inputTokens,
  outputTokens: 1,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  costUsd: null,
});
