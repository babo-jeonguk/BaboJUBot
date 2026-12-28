import {
  attemptAll,
  organizationDetailSchema,
  runDetailSchema,
  runSummaryListSchema,
  type RunRequest,
  type RuntimeAdapter,
  type WakeReason,
  agentDetailSchema,
  conversationMessageSchema,
  conversationMessageListSchema,
  conversationPageSchema,
  eventListSchema,
  orgTools,
  providerSettingsSchema,
} from "@babojubot/contracts";
import { answered } from "@babojubot/contracts/testing";
import {
  createScriptedRuntime,
  leadReplyScript,
  type Script,
} from "@babojubot/runtime";
import { fakeDeclarations } from "@babojubot/runtime/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { chatMessages, goal, quietCreation } from "./scenarios.ts";
import { serveTest, type ServedTest } from "./support.ts";
import { replacing } from "./stand-ins.ts";
import { watchDiagnostics } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { acquireTestDatabase } from "@babojubot/db/testing";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 실행 시도가 시험의 붙잡기(gate)에 닿기까지. */
    RUNS_RUN_HELD: Record<string, never>;
    /** 실패를 건 저장 시도가 경쟁 소비자를 돌리며 알린 신호에 닿기까지. */
    RUNS_STORE_ADMISSION_ATTEMPT: Record<string, never>;
    /** 경쟁 소비자를 돌리는 동안 시작한 transaction 하나가 끝나기까지. */
    RUNS_COMPETITOR_TRANSACTION: Record<string, never>;
    /** 시험이 DB에 직접 읽는 문장이 끝나기까지. */
    RUNS_STATE_READ: Record<string, never>;
  }
}

/**
 * 저장 경계에 건 실패. 실행 시도 admission(`claimNextRun`)과 종료 저장(`finishRun`) 중 대상(에이전트·실행 시도)이 맞는 호출만,
 * 그 저장의 실제 transaction을 끝까지 돌린 뒤 되돌리거나(`rollback`) commit한 뒤 응답을 잃게(`lost_commit`) 한다.
 * 알림·heartbeat·압축 같은 다른 `db.transaction` 소비자는 이 주입을 가져가지 못한다.
 */
type StoreFault = {
  /** admission은 에이전트 ID, 종료 저장은 실행 시도 ID. */
  target: string;
  mode: "rollback" | "lost_commit";
  /** 주입할 횟수. 다 쓰면 그 뒤 호출은 그대로 저장한다. */
  times: number;
  /** 대상 저장 바로 앞과 뒤에 돌리는 일(경쟁 소비자). */
  around?: () => Promise<void>;
  /** 실제로 주입한 호출마다 그 transaction 본문이 돌려준 값. 되돌렸거나 응답을 잃은 저장이다. */
  injected: unknown[];
};
/** 시험이 거는 저장 경계의 결함(데이터만). 감싸기는 대역이 부르는 `guard`가 한다. */
const store = vi.hoisted(
  (): { faults: { admission?: StoreFault; finish?: StoreFault } } => ({
    faults: {},
  })
);
/** 대역이 불린 순간 잡은 결함(`fault`)으로 그 저장을 감싼다. 결함 칸은 대역이 잡고 이 함수는 받은 것만 쓴다. */
async function guard<D extends object, T>(
  boundary: keyof typeof store.faults,
  fault: StoreFault | undefined,
  target: string,
  db: D,
  save: (db: D) => Promise<T>
): Promise<T> {
  if (!fault || fault.target !== target || fault.injected.length >= fault.times)
    return save(db);
  const failure = new Error(`injected ${boundary} failure`);
  type Transaction = (
    body: (tx: unknown) => Promise<unknown>,
    config?: unknown
  ) => Promise<unknown>;
  const faulty = new Proxy(db, {
    get(real, key) {
      if (key !== "transaction") return Reflect.get(real, key, real);
      const transaction = (real as { transaction: Transaction }).transaction;
      return async (
        body: (tx: unknown) => Promise<unknown>,
        config?: unknown
      ) => {
        const value = await transaction.call(
          real,
          async (tx) => {
            const saved = await body(tx);
            if (fault.mode === "rollback") {
              fault.injected.push(saved);
              throw failure;
            }
            return saved;
          },
          config
        );
        fault.injected.push(value);
        throw failure;
      };
    },
  });
  await fault.around?.();
  // 저장한 뒤의 경쟁 소비자도 저장의 성패와 상관없이 돌린다. 저장의 결과는 그 뒤에 그대로 돌려준다(주입한 실패면 그 실패).
  const [saved] = await Promise.allSettled([save(faulty)]);
  await fault.around?.();
  if (saved.status === "rejected") throw saved.reason;
  return saved.value;
}
vi.mock("@babojubot/db", async (original) => {
  const real = await original<typeof import("@babojubot/db")>();
  return {
    ...real,
    // 결함 칸은 불린 순간 잡는다(tests/hoisted-state-at-call).
    claimNextRun: (...args: Parameters<typeof real.claimNextRun>) =>
      guard("admission", store.faults.admission, args[1], args[0], (db) =>
        real.claimNextRun(db, args[1], args[2])
      ),
    finishRun: (...args: Parameters<typeof real.finishRun>) =>
      guard("finish", store.faults.finish, args[1], args[0], (db) =>
        real.finishRun(db, args[1], args[2], args[3])
      ),
  };
});
/** `boundary` 저장 경계의 대상 호출에 실패를 건다. 돌려준 기록의 `injected`로 실제 주입을 확인한다. */
function failAt(
  boundary: keyof typeof store.faults,
  fault: Omit<StoreFault, "injected">
): StoreFault {
  const armed = { ...fault, injected: [] };
  store.faults[boundary] = armed;
  return armed;
}

const owner = testFolders({ tier: "process" });

/**
 * 경쟁 소비자는 모두 공용 `db.transaction`을 써서(알림 가져가기는 매번 연다), 호출 순번에 건 주입이었다면 이들이 실패를 가져간다.
 * 서버는 `db`로 시작한다.
 */
async function competitors() {
  const { db: real } = await acquireTestDatabase(owner);
  type Acquired = Parameters<typeof owner.within>[0];
  let started: Acquired[] | undefined;
  const passes: PromiseSettledResult<unknown>[][] = [];
  const transaction = ((...args: Parameters<typeof real.transaction>) => {
    // 경쟁 소비자를 돌리는 동안 시작한 transaction만 소유자에 등록한다. 그 밖의 transaction(서버가 스스로 여는 것, 정리 중에
    // 여는 것)은 서버 닫기가 기다린다.
    if (!started) return real.transaction(...args);
    const running: { result?: ReturnType<typeof real.transaction> } = {};
    started.push(
      owner.acquire(
        () => (running.result = real.transaction(...args)),
        "ends by itself",
        "a competitor's transaction"
      )
    );
    return running.result;
  }) as typeof real.transaction;
  return {
    db: replacing(real, { transaction }),
    passes,
    async run(server: ServedTest) {
      const pass: Acquired[] = (started = []);
      let consumerFailure: { error: unknown } | undefined;
      try {
        await server.deliverNotifications();
        await server.tickHeartbeats();
        await server.tickCompactions();
      } catch (error) {
        consumerFailure = { error };
      } finally {
        started = undefined;
      }
      // 결과를 아래에서 단언하므로 성공·실패를 모두 받는다. 소비자가 실패해도 시작한 transaction을 모두 거둔 뒤 실패를 함께 던진다.
      const results = await Promise.allSettled(
        pass.map((transaction) =>
          owner.within(transaction, "RUNS_COMPETITOR_TRANSACTION")
        )
      );
      passes.push(results);
      const failures: (() => unknown)[] = [];
      if (consumerFailure) {
        const failure = consumerFailure.error;
        failures.push(() => {
          throw failure;
        });
      }
      for (const result of results)
        failures.push(() => {
          if (result.status === "rejected") throw result.reason;
        });
      await attemptAll(
        failures,
        "a competitor's consumer or transaction failed"
      );
    },
  };
}
function expectCompetitorsUnharmed(
  passes: PromiseSettledResult<unknown>[][],
  fault: StoreFault
) {
  expect(passes).toHaveLength(fault.injected.length * 2);
  for (const pass of passes) {
    expect(pass.length).toBeGreaterThan(0);
    expect(pass.filter((p) => p.status === "rejected")).toEqual([]);
  }
}

const bodyOf = (reason: WakeReason) =>
  reason.kind === "owner_message" ? reason.body : undefined;
// 서버는 `serveTest`가 같은 소유자로 얻으므로 먼저 맡긴 이 되돌리기보다 먼저 놓인다.
beforeEach(() => {
  owner.restore(() => {
    store.faults.admission = undefined;
    store.faults.finish = undefined;
  }, "clearing the injected store faults");
});

/** 가짜 프로바이더를 감싸 받은 요청과 같은 에이전트의 동시 실행 수를 기록한다. */
function observed(inner: RuntimeAdapter) {
  const requests: RunRequest[] = [];
  const running = new Map<string, number>();
  let maxPerAgent = 0;
  const runtime: RuntimeAdapter = {
    ...fakeDeclarations(),
    async execute(request, control) {
      requests.push(request);
      const agent = request.identity.agentId;
      running.set(agent, (running.get(agent) ?? 0) + 1);
      maxPerAgent = Math.max(maxPerAgent, running.get(agent)!);
      try {
        return await inner.execute(request, control);
      } finally {
        running.set(agent, running.get(agent)! - 1);
      }
    },
  };
  return { runtime, requests, maxPerAgent: () => maxPerAgent };
}

function holdFirstRun(gate: ReturnType<typeof owner.gate>) {
  let calls = 0;
  return createScriptedRuntime({
    select: () =>
      calls++ === 0
        ? {
            ...leadReplyScript,
            steps: [{ do: "hold", until: gate.wait }, ...leadReplyScript.steps],
          }
        : leadReplyScript,
  });
}

function helpers(t: ServedTest) {
  /**
   * 사용자가 목표를 적어 만든 조직. 이 파일의 서버는 모두 `quietCreation`이라 생성으로 깨어난 Lead는 맥락만 읽고 끝난다.
   * 그 실행 시도가 끝날 때까지 기다리므로 이어지는 메시지는 다음 실행 시도가 받는다.
   */
  async function createOrganization(name: string) {
    const res = await t.request("POST", "/api/organizations", {
      name,
      ...goal,
    });
    const org = answered(res, 201, organizationDetailSchema);
    await t.drain();
    return { ...org, lead: org.agents.find((a) => a.role === "lead")! };
  }
  const say = async (orgId: string, body: string) => {
    const res = await t.request(
      "POST",
      `/api/organizations/${orgId}/messages`,
      {
        body,
      }
    );
    return answered(res, 201, conversationMessageSchema);
  };
  const conversation = (orgId: string) => chatMessages(t, orgId);
  /** 조직의 실행 시도(최근 것부터). 생성 깨우기를 받은 첫 실행 시도는 뺀다. */
  const runs = async (orgId: string) =>
    answered(
      await t.request("GET", `/api/organizations/${orgId}/runs`),
      200,
      runSummaryListSchema
    ).slice(0, -1);
  const runDetail = async (orgId: string, runId: string) =>
    answered(
      await t.request("GET", `/api/organizations/${orgId}/runs/${runId}`),
      200,
      runDetailSchema
    );
  return { createOrganization, say, conversation, runs, runDetail };
}

describe("Lead conversation", () => {
  it("recovers a failed admission without another message or a drain kick", async () => {
    const rivals = await competitors();
    const t = await serveTest(owner, {
      runtime: quietCreation(),
      db: rivals.db,
    });
    const { createOrganization, say, conversation, runs, runDetail } =
      helpers(t);
    const org = await createOrganization("디스패치 복구");
    const stream = await t.subscribe({
      kind: "organization",
      organizationId: org.id,
    });
    // 메시지 저장은 그대로 두고, 그 메시지로 실행 시도를 만든 admission만 되돌린다.
    const admission = failAt("admission", {
      target: org.lead.id,
      mode: "rollback",
      times: 1,
      around: () => rivals.run(t),
    });

    await say(org.id, "한 번만 보낼 메시지");
    while ((await stream.next()).type !== "run.finished") {
      /* 완료 barrier */
    }
    expect(admission.injected).toEqual([
      expect.objectContaining({
        run: expect.objectContaining({ agentId: org.lead.id }),
      }),
    ]);
    expectCompetitorsUnharmed(rivals.passes, admission);
    expect(await conversation(org.id)).toHaveLength(2);
    const [run, ...others] = await runs(org.id);
    expect(run!.status).toBe("completed");
    expect(others).toEqual([]);
    expect((await runDetail(org.id, run!.id)).wakeReasons.map(bodyOf)).toEqual([
      "한 번만 보낼 메시지",
    ]);
  });

  it("stops retrying admission on shutdown while admission keeps failing", async () => {
    const t = await serveTest(owner, { runtime: quietCreation() });
    const { createOrganization, say } = helpers(t);
    const org = await createOrganization("복구 중 종료");
    const failed = owner.signal();
    const admission = failAt("admission", {
      target: org.lead.id,
      mode: "rollback",
      times: Infinity,
      around: async () => failed.fire(),
    });
    await say(org.id, "재시도 중 종료할 메시지");
    // 주입이 빠지면 admission 이 성공해 신호가 오지 않고 도착 시한이 실패한다.
    await owner.wait(failed.arrived, "RUNS_STORE_ADMISSION_ATTEMPT");
    await t.stopServer();

    expect(admission.injected.length).toBeGreaterThan(0);
    const { listRuns } = await import("@babojubot/db");
    // 생성 깨우기를 받은 실행 시도 밖에는 실행 시도가 생기지 않았다.
    expect(
      await owner.step("RUNS_STATE_READ", async () =>
        (await listRuns(t.db, org.id)).map((r) => r.status)
      )
    ).toEqual(["completed"]);
  });

  it("saves the original result after repeated finish failures and admits the next run", async () => {
    const gate = owner.gate();
    const inner = holdFirstRun(gate);
    let executions = 0;
    let finish: StoreFault | undefined;
    const rivals = await competitors();
    const t: ServedTest = await serveTest(owner, {
      db: rivals.db,
      runtime: quietCreation({
        ...inner,
        async execute(request, control) {
          executions++;
          const result = await inner.execute(request, control);
          // 이 실행 시도의 종료 저장만 네 번 되돌린다: 한 번의 저장 안에서 세 번, dispatcher가 다시 시도해 한 번 더.
          if (executions === 1)
            finish = failAt("finish", {
              target: request.identity.runId,
              mode: "rollback",
              times: 4,
              around: () => rivals.run(t),
            });
          return { ...result, summary: "원래 종료 결과" };
        },
      }),
    });
    const { createOrganization, say, conversation, runs, runDetail } =
      helpers(t);
    const org = await createOrganization("종료 저장 복구");
    const stream = await t.subscribe({
      kind: "organization",
      organizationId: org.id,
    });
    await say(org.id, "첫 메시지");
    await owner.wait(gate.arrived, "RUNS_RUN_HELD");
    await say(org.id, "다음 메시지");
    gate.open();

    for (let remaining = 2; remaining > 0;) {
      if ((await stream.next()).type === "run.finished") remaining--;
    }
    expect(finish!.injected).toEqual(
      Array(4).fill(expect.objectContaining({ kind: "ok", value: "ended" }))
    );
    expectCompetitorsUnharmed(rivals.passes, finish!);
    expect((await runs(org.id)).map((r) => r.status)).toEqual([
      "completed",
      "completed",
    ]);
    expect(executions).toBe(2);
    expect(
      (await conversation(org.id)).filter((m) => m.author === "agent")
    ).toHaveLength(2);
    const [second, first] = await runs(org.id);
    expect((await runDetail(org.id, first!.id)).summary).toBe("원래 종료 결과");
    expect(
      (await runDetail(org.id, second!.id)).wakeReasons.map(bodyOf)
    ).toEqual(["다음 메시지"]);
  });

  it("frees the provider slot once after a finish whose commit response was lost, without a second record or another provider call", async () => {
    const gate = owner.gate();
    const inner = holdFirstRun(gate);
    const executions: string[] = [];
    let finish: StoreFault | undefined;
    const rivals = await competitors();
    const t: ServedTest = await serveTest(owner, {
      db: rivals.db,
      runtime: quietCreation({
        ...inner,
        async execute(request, control) {
          executions.push(request.identity.agentId);
          const result = await inner.execute(request, control);
          if (executions.length === 1)
            finish = failAt("finish", {
              target: request.identity.runId,
              mode: "lost_commit",
              times: 1,
              around: () => rivals.run(t),
            });
          return result;
        },
      }),
    });
    const { createOrganization, say, runs } = helpers(t);
    const a = await createOrganization("응답 유실 A");
    const b = await createOrganization("응답 유실 B");
    answered(
      await t.request("PUT", "/api/providers/fake/limit", {
        maxConcurrentRuns: 1,
      }),
      200,
      providerSettingsSchema
    );
    const watchB = await t.subscribe({
      kind: "organization",
      organizationId: b.id,
    });
    await say(a.id, "첫 메시지");
    await owner.wait(gate.arrived, "RUNS_RUN_HELD");
    // 자리가 하나라 B는 A의 종료가 자리를 비울 때까지 기다린다. 그 뒤 B를 깨우는 것은 다시 저장한 종료의 자리 촉진뿐이다.
    const leadB = await t.watchAgent(b.lead.id);
    await say(b.id, "B의 메시지");
    // B의 촉진 처리가 끝난 뒤에 본다. 자리가 없으면 실행 시도를 시작하지 않고 끝난다. 잘못 시작했다면 그 실행 시도가
    // 붙잡혀 이 대기가 끝나지 않거나, 끝나서 아래 단언이 실패한다. 처리는 소유한 서버 작업이라 그 단계에서 기다린다.
    await leadB.handled();
    expect(executions).toEqual([a.lead.id]);
    gate.open();
    while ((await watchB.next()).type !== "run.finished") {
      /* drain 없이 B의 실행 시도가 끝난다. */
    }
    await owner.end(watchB);
    await t.drain();

    expect(finish!.injected).toEqual([
      expect.objectContaining({ kind: "ok", value: "ended" }),
    ]);
    expectCompetitorsUnharmed(rivals.passes, finish!);
    expect((await runs(a.id)).map((r) => r.status)).toEqual(["completed"]);
    expect((await runs(b.id)).map((r) => r.status)).toEqual(["completed"]);
    expect(executions).toEqual([a.lead.id, b.lead.id]);
    const [first] = await runs(a.id);
    const events = answered(
      await t.request("GET", `/api/organizations/${a.id}/events`),
      200,
      eventListSchema
    );
    expect(
      events.filter(
        (e) => e.type === "run.finished" && e.payload.runId === first!.id
      )
    ).toHaveLength(1);
  });

  it("wakes the Lead into one run whose scripted reply shows in the conversation and the Event stream", async () => {
    const now = new Date("2026-10-18T09:00:00.000Z");
    const t = await serveTest(owner, {
      now: () => now,
      runtime: quietCreation(),
    });
    const { createOrganization, say, runs, conversation } = helpers(t);
    const org = await createOrganization("대화 조직");
    const stream = await t.subscribe({
      kind: "organization",
      organizationId: org.id,
    });

    const sent = await say(org.id, "  연구 목표를 정하고 싶어요 ");
    expect(sent).toMatchObject({
      author: "owner",
      body: "연구 목표를 정하고 싶어요",
      delivery: "next_run",
      agentId: org.lead.id,
      createdAt: now.toISOString(),
    });
    await t.drain();

    const [run, ...others] = await runs(org.id);
    expect(others).toEqual([]);
    expect(run).toMatchObject({
      agentId: org.lead.id,
      status: "completed",
      wakeCount: 1,
      startedAt: now.toISOString(),
    });
    const messages = await conversation(org.id);
    expect(
      messages.map((m) => [m.author, m.deliveredToRunId, m.sentByRunId])
    ).toEqual([
      ["owner", run!.id, null],
      ["agent", null, run!.id],
    ]);
    expect(messages[1]!.body).toContain("연구 목표를 정하고 싶어요");

    const { events } = await stream.received();
    const types = events.map((e) => e.type);
    expect(types[0]).toBe("message.created");
    expect(types).toContain("run.started");
    expect(types.at(-1)).toBe("run.finished");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message.created",
        payload: {
          messageId: messages[1]!.id,
          agentId: org.lead.id,
          conversationId: messages[0]!.conversationId,
          author: "agent",
          runId: run!.id,
        },
      })
    );
  });

  it("merges messages sent during a run into one next run, never running the agent twice at once", async () => {
    const gate = owner.gate();
    const watch = observed(holdFirstRun(gate));
    const t = await serveTest(owner, {
      runtime: quietCreation(watch.runtime),
    });
    const { createOrganization, say, runs, runDetail } = helpers(t);
    const org = await createOrganization("병합 조직");

    await say(org.id, "첫 메시지");
    await owner.wait(gate.arrived, "RUNS_RUN_HELD");
    for (const body of ["둘째", "셋째", "둘째"]) await say(org.id, body);
    expect((await runs(org.id)).map((r) => r.status)).toEqual(["running"]);
    gate.open();
    await t.drain();

    const [second, first] = await runs(org.id);
    expect([first!.status, second!.status]).toEqual(["completed", "completed"]);
    expect(
      (await runDetail(org.id, first!.id)).wakeReasons.map(bodyOf)
    ).toEqual(["첫 메시지"]);
    expect(
      (await runDetail(org.id, second!.id)).wakeReasons.map(bodyOf)
    ).toEqual(["둘째", "셋째", "둘째"]);
    expect(watch.requests.map((r) => r.wakeReasons.length)).toEqual([1, 3]);
    // 첫 실행 시도의 맥락에는 실행 중 도착한 메시지가 섞이지 않는다.
    expect(watch.requests[0]!.context.conversation.map((m) => m.body)).toEqual([
      "첫 메시지",
    ]);
    expect(watch.maxPerAgent()).toBe(1);
  });

  it("rejects input outside the message contract and unknown organizations", async () => {
    const t = await serveTest(owner, { runtime: quietCreation() });
    const { createOrganization, conversation } = helpers(t);
    const org = await createOrganization("입력 조직");
    for (const body of [
      { body: "  " },
      { body: "x", agentId: org.lead.id },
      { body: "x", delivery: "later" },
      {},
    ]) {
      const res = await t.request(
        "POST",
        `/api/organizations/${org.id}/messages`,
        body
      );
      expect(res).toMatchObject({
        status: 422,
        body: { error: { code: "invalid_input" } },
      });
    }
    const unknown = await t.request(
      "POST",
      `/api/organizations/${crypto.randomUUID()}/messages`,
      { body: "x" }
    );
    expect({ status: unknown.status, body: unknown.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    expect(await conversation(org.id)).toEqual([]);
  });
});

describe("organization tools", () => {
  async function heldRun(
    say: (orgId: string, body: string) => Promise<unknown>,
    orgId: string,
    tokens: string[],
    gate: ReturnType<typeof owner.gate>
  ) {
    await say(orgId, "토큰을 보여 줘");
    await owner.wait(gate.arrived, "RUNS_RUN_HELD");
    return tokens.at(-1)!;
  }
  /** 받은 토큰을 모으고, 지정한 gate가 있으면 다음 실행 시도 하나를 거기서 멈춘다. */
  function tokenCapture(
    gate: ReturnType<typeof owner.gate>,
    stopReason: "completed" | "failed" | "cancelled" = "completed"
  ) {
    const tokens: string[] = [];
    let inner = holdFirstRun(gate);
    const runtime: RuntimeAdapter = {
      ...inner,
      async execute(request, control) {
        tokens.push(request.access.token);
        return { ...(await inner.execute(request, control)), stopReason };
      },
    };
    return {
      tokens,
      runtime,
      hold: (next: ReturnType<typeof owner.gate>) =>
        (inner = holdFirstRun(next)),
    };
  }

  it.each(["completed", "failed", "cancelled"] as const)(
    "refuses every tool, reads included, once the token's run is %s",
    async (stopReason) => {
      const gate = owner.gate();
      const capture = tokenCapture(gate, stopReason);
      const t = await serveTest(owner, {
        runtime: quietCreation(capture.runtime),
      });
      const { createOrganization, say, conversation } = helpers(t);
      const org = await createOrganization("토큰 조직");
      const token = await heldRun(say, org.id, capture.tokens, gate);
      const ownMessage = (await conversation(org.id))[0]!;
      answered(
        await t.tool(token, "GET", "/run-context"),
        200,
        orgTools.get_run_context.output
      );
      gate.open();
      await t.drain();

      const before = await conversation(org.id);
      const stream = await t.subscribe({
        kind: "organization",
        organizationId: org.id,
      });
      for (const [method, path, body] of [
        ["GET", "/run-context"],
        ["GET", `/messages/${ownMessage.id}`],
        ["POST", "/messages", { body: "늦은 답장" }],
      ] as const) {
        const res = await t.tool(token, method, path, body);
        expect(
          { status: res.status, body: res.body },
          `${method} ${path}`
        ).toEqual({
          status: 401,
          body: { error: { code: "invalid_token" } },
        });
      }
      for (const bad of [undefined, "", "not-a-token"]) {
        const res = await t.tool(bad, "GET", "/run-context");
        expect({ status: res.status, body: res.body }).toEqual({
          status: 401,
          body: { error: { code: "invalid_token" } },
        });
      }
      expect(await conversation(org.id)).toEqual(before);
      await stream.expectNoEvents();
    }
  );

  it("treats another organization's records as nonexistent and takes no organization selector", async () => {
    const gate = owner.gate();
    const capture = tokenCapture(gate);
    const t = await serveTest(owner, {
      runtime: quietCreation(capture.runtime),
    });
    const { createOrganization, say, conversation, runs } = helpers(t);
    // B의 실행 시도를 먼저 끝내 두고(첫 실행 시도만 멈춘다) A의 실행 시도를 멈춰 둔다.
    const b = await createOrganization("조직 B");
    await say(b.id, "B의 비밀 메시지");
    gate.open();
    await t.drain();
    const bMessage = (await conversation(b.id))[0]!;
    const [bRun] = await runs(b.id);
    const holdA = owner.gate();
    capture.hold(holdA);
    const a = await createOrganization("조직 A");
    const tokenA = await heldRun(say, a.id, capture.tokens, holdA);
    const streamB = await t.subscribe({
      kind: "organization",
      organizationId: b.id,
    });

    const foreign = await t.tool(tokenA, "GET", `/messages/${bMessage.id}`);
    const missing = await t.tool(
      tokenA,
      "GET",
      `/messages/${crypto.randomUUID()}`
    );
    expect(foreign).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    expect(missing).toEqual(foreign);
    const malformed = await t.tool(tokenA, "GET", "/messages/nope");
    expect({ status: malformed.status, body: malformed.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    const ownA = (await conversation(a.id))[0]!;
    expect(
      answered(
        await t.tool(tokenA, "GET", `/messages/${ownA.id}`),
        200,
        orgTools.get_message.output
      )
    ).toMatchObject({ id: ownA.id });

    const context = answered(
      await t.tool(tokenA, "GET", "/run-context"),
      200,
      orgTools.get_run_context.output
    );
    expect(context).toHaveProperty("identity.organizationId", a.id);
    expect(JSON.stringify(context)).not.toContain("B의 비밀 메시지");

    for (const [key, value] of [
      ["organizationId", b.id],
      ["agentId", b.lead.id],
    ] as const) {
      const res = await t.tool(tokenA, "POST", "/messages", {
        body: "x",
        [key]: value,
      });
      expect(res).toMatchObject({
        status: 422,
        body: { error: { code: "invalid_input" } },
      });
    }
    expect(await conversation(b.id)).toHaveLength(2);
    const foreignRun = await t.request(
      "GET",
      `/api/organizations/${a.id}/runs/${bRun!.id}`
    );
    expect({ status: foreignRun.status, body: foreignRun.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    await streamB.expectNoEvents();
    await owner.end(streamB);
    holdA.open();
  });
});

describe("run activity", () => {
  it("keeps only the runtime's allowed public activity plus the control plane's tool summaries, and never the token", async () => {
    const warned = watchDiagnostics(owner, "warn");
    const tokens: string[] = [];
    const script: Script = {
      steps: [
        { do: "emit", activity: { type: "thinking", text: "내부 추론" } },
        {
          do: "emit",
          activity: {
            type: "progress",
            text: "공개 진행",
            reasoning: "숨긴 추론",
          },
        },
        { do: "emit", activity: { type: "stdout", text: "raw output" } },
        {
          do: "emit",
          activity: { type: "progress", text: "계획을 세우는 중" },
        },
        { do: "read_context" },
        { do: "send_message", body: () => "답장" },
      ],
    };
    const inner = createScriptedRuntime({ select: () => script });
    const t = await serveTest(owner, {
      runtime: quietCreation({
        ...inner,
        execute(request, control) {
          tokens.push(request.access.token);
          return inner.execute(request, control);
        },
      }),
    });
    const { createOrganization, say, runs, runDetail } = helpers(t);
    const org = await createOrganization("활동 조직");
    await say(org.id, "시작");
    await t.drain();

    const [run] = await runs(org.id);
    // 버린 활동마다 무엇이 계약에 맞지 않았는지 원인이 남는다. 활동의 글은 남기지 않는다.
    expect(warned.seen()).toEqual(
      ["thinking", "progress", "stdout"].map(() => ({
        event: "runs.activity-dropped",
        fields: { runId: run!.id },
        cause: "ZodError",
      }))
    );
    const detail = await runDetail(org.id, run!.id);
    expect(detail.status).toBe("completed");
    const activities = detail.transcript.flatMap((e) =>
      e.type === "run.activity" ? [e.payload.activity] : []
    );
    expect(activities).toEqual([
      {
        source: "runtime",
        activity: { type: "progress", text: "계획을 세우는 중" },
      },
      {
        source: "control_plane",
        activity: {
          type: "org_tool",
          tool: "get_run_context",
          summary: "실행 맥락 조회: 깨우기 1개, 대화 1개",
        },
      },
      {
        source: "control_plane",
        activity: {
          type: "org_tool",
          tool: "send_message",
          summary: "Lead 대화에 답장 (2자)",
        },
      },
    ]);
    expect(detail.transcript.map((e) => e.type)).toEqual([
      "run.started",
      "run.activity",
      "run.activity",
      "message.created",
      "run.activity",
      "run.finished",
    ]);
    const sent = async (path: string, schema: z.ZodType) =>
      answered(
        await t.request("GET", `/api/organizations/${org.id}${path}`),
        200,
        schema
      );
    const everything = JSON.stringify([
      await sent(`/runs/${run!.id}`, runDetailSchema),
      await sent("/events", eventListSchema),
      await sent("/messages", conversationPageSchema),
      await sent("/queued-messages", conversationMessageListSchema),
    ]);
    expect(everything).not.toContain(tokens[0]!);
    expect(everything).not.toContain("내부 추론");
    expect(everything).not.toContain("숨긴 추론");
    expect(everything).not.toContain("raw output");
  });

  it("records a runtime failure as the run's stop reason and frees the agent for the next run", async () => {
    let calls = 0;
    const t = await serveTest(owner, {
      runtime: quietCreation({
        ...fakeDeclarations(),
        async execute(request, control) {
          if (calls++ === 0) throw new Error("adapter crashed");
          return createScriptedRuntime().execute(request, control);
        },
      }),
    });
    const { createOrganization, say, runs } = helpers(t);
    const org = await createOrganization("실패 조직");
    await say(org.id, "하나");
    await t.drain();
    await say(org.id, "둘");
    await t.drain();

    const [second, first] = await runs(org.id);
    expect(first).toMatchObject({
      agentId: org.lead.id,
      status: "failed",
    });
    expect(first!.error).toBe("프로바이더가 오류로 끝났습니다.");
    expect(second).toMatchObject({
      agentId: org.lead.id,
      status: "completed",
    });
  });

  it("filters the organization activity by agent and shows the Lead's status and recent runs", async () => {
    const gate = owner.gate();
    const t = await serveTest(owner, {
      runtime: quietCreation(holdFirstRun(gate)),
    });
    const { createOrganization, say } = helpers(t);
    const org = await createOrganization("에이전트 조직");
    await say(org.id, "일해 줘");
    await owner.wait(gate.arrived, "RUNS_RUN_HELD");

    const agentPath = `/api/organizations/${org.id}/agents/${org.lead.id}`;
    expect(
      answered(await t.request("GET", agentPath), 200, agentDetailSchema)
    ).toMatchObject({
      id: org.lead.id,
      role: "lead",
      status: "running",
      recentRuns: [{ status: "running" }, { status: "completed" }],
    });
    gate.open();
    await t.drain();
    const agent = answered(
      await t.request("GET", agentPath),
      200,
      agentDetailSchema
    );
    expect(agent).toMatchObject({
      status: "idle",
      recentRuns: [{ status: "completed" }, { status: "completed" }],
    });

    const leadEvents = answered(
      await t.request(
        "GET",
        `/api/organizations/${org.id}/events?agentId=${org.lead.id}`
      ),
      200,
      eventListSchema
    );
    expect(leadEvents.map((e) => e.type)).not.toContain("organization.created");
    expect(leadEvents.length).toBeGreaterThan(3);
    const missingAgent = await t.request(
      "GET",
      `/api/organizations/${org.id}/agents/${crypto.randomUUID()}`
    );
    expect({ status: missingAgent.status, body: missingAgent.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
  });

  it("cancels a running run on shutdown, waits for the runtime to settle, and keeps its wakes for the next start", async () => {
    const gate = owner.gate();
    const t = await serveTest(owner, {
      runtime: quietCreation(holdFirstRun(gate)),
    });
    const { createOrganization, say } = helpers(t);
    const org = await createOrganization("종료 조직");
    await say(org.id, "멈춰도 돼");
    await owner.wait(gate.arrived, "RUNS_RUN_HELD");

    await t.stopServer();

    const { findDefaultConversation, listAgentsWithPendingWakes, listRuns } =
      await import("@babojubot/db");
    const { listConversationMessages } = await import("@babojubot/db/testing");
    const state = await owner.step("RUNS_STATE_READ", async () => {
      const chat = await findDefaultConversation(t.db, org.id);
      return {
        statuses: (await listRuns(t.db, org.id)).map((r) => r.status),
        pending: await listAgentsWithPendingWakes(t.db),
        authors: (await listConversationMessages(t.db, org.id, chat!.id)).map(
          (m) => m.author
        ),
      };
    });
    expect(state.statuses).toEqual(["server_restart", "completed"]);
    expect(state.pending).toEqual([org.lead.id]);
    expect(state.authors).toEqual(["owner"]);
  });
});
