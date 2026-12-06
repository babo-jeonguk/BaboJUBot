import {
  organizationDetailSchema,
  runDetailSchema,
  runSummaryListSchema,
  type RunRequest,
  type RuntimeAdapter,
  type WakeReason,
} from "@babojubot/contracts";
import {
  createScriptedRuntime,
  leadReplyScript,
  type Script,
} from "@babojubot/runtime";
import { fakeDeclarations } from "@babojubot/runtime/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chatMessages, createSteps, goal, quietCreation } from "./scenarios.ts";
import {
  eventuallyMs,
  serveTest,
  serverStopMs,
  serverTestMs,
  within,
  type ServedTest,
} from "./support.ts";
import { testFolders } from "@babojubot/process/testing";

/**
 * 저장 경계에 건 실패. 실행 시도 admission(`claimNextRun`)과 종료 저장(`finishRun`) 중 대상(에이전트·실행 시도)이 맞는 호출만,
 * 그 저장의 실제 transaction을 끝까지 돌린 뒤 되돌리거나(`rollback`) commit한 뒤 응답을 잃게(`lost_commit`) 한다.
 * 알림·heartbeat·압축 같은 다른 `db.transaction` 소비자는 이 주입을 가져가지 못한다(#180).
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

/**
 * 시험 서버와 그 DB를 쓰는 transaction의 소유자. 정리 사슬 하나가 진행 중인 transaction의 끝을 시한 안에서 확인한 뒤 서버를 닫고
 * (DB 닫기 포함) 결함 칸을 비운다. 서버는 `serveTest`가 같은 소유자로 얻으므로, 결함 칸을 비우는 이 단계보다 먼저 놓인다.
 */
const owner = testFolders();

/**
 * 경쟁 소비자: 알림 보내기·heartbeat·압축을 한 번씩 돌린다. 모두 공용 `db.transaction`을 쓰므로(알림 가져가기는 매번 연다)
 * 호출 순번에 건 주입이었다면 이들이 실패를 가져간다. 돌릴 때마다 그 사이 시작한 transaction의 결과를 `passes`에 남긴다. 그
 * transaction은 소유자에 등록한 뒤 시작하므로, 시험이 끊겨도 정리가 그 끝을 확인한 뒤 서버와 DB를 닫는다.
 */
/** 경쟁 소비자 한 번(`competitors().run`)이 차례로 기다리는 서버 작업 수: 알림 보내기·heartbeat·압축과 그사이 시작한 transaction 묶음. */
const competitorSteps = 4;
/**
 * 실패를 건 저장 하나가 그 앞뒤로 경쟁 소비자를 돌리며(`guard`의 `around` 두 번) 차례로 기다리는 서버 작업 수. 그 저장은 서버 안에서
 * 돌므로, 시험이 그 사이 Event 하나를 기다리는 상한은 이만큼 길어야 하고 러너도 이 칸을 센다.
 */
const faultedSaveSteps = 2 * competitorSteps;
/** 실패를 건 저장 `saves`개가 그 사이에 들 수 있는 Event 하나의 기다림 상한: 그 저장들의 서버 작업과 Event 하나. */
const eventAcrossSavesMs = (saves: number) =>
  (1 + saves * faultedSaveSteps) * eventuallyMs;
function competitors(t: ServedTest) {
  /** 소유자의 `within`이 받는 획득의 형. */
  type Acquired = Parameters<typeof owner.within>[0];
  let started: Acquired[] | undefined;
  let traced = false;
  const passes: PromiseSettledResult<unknown>[][] = [];
  return {
    passes,
    async run() {
      const server = t;
      if (!traced) {
        traced = true;
        const transaction = server.db.transaction.bind(server.db);
        vi.spyOn(server.db, "transaction").mockImplementation(((
          ...args: Parameters<typeof transaction>
        ) => {
          // 경쟁 소비자를 돌리는 동안 시작한 transaction만 소유자에 등록한다. 그 밖의 transaction(서버가 스스로 여는 것, 정리 중에
          // 여는 것)은 서버 닫기가 기다린다.
          if (!started) return transaction(...args);
          const result = owner.acquire(
            () => transaction(...args),
            "ends by itself",
            "a competitor's transaction",
            // 본문이 그 끝을 기다리는 상한과 같은 이름이다.
            { startMs: eventuallyMs }
          );
          started.push(result);
          return result;
        }) as typeof transaction);
      }
      const pass: Acquired[] = (started = []);
      try {
        await server.deliverNotifications();
        await server.tickHeartbeats();
        await server.tickCompactions();
      } finally {
        started = undefined;
      }
      // 결과를 아래에서 단언하므로 성공·실패를 모두 받는다. transaction마다 같은 때에 저마다 상한을 두어, 끝나지 않는 것은 그 시한이
      // 결과에 남고 이미 거절한 것의 원인을 가리지 않는다(그 끝은 정리가 확인한다).
      passes.push(
        await Promise.allSettled(
          pass.map((transaction, index) =>
            owner.within(
              transaction,
              eventuallyMs,
              `the competitors' transaction ${index + 1} did not end`
            )
          )
        )
      );
    },
  };
}
/** 주입한 저장마다 그 앞뒤로 경쟁 소비자가 돌았고, 매번 transaction을 열어 모두 성공했다. */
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
// 서버는 `serveTest`가 같은 소유자로 얻으므로 먼저 맡긴 이 단계보다 먼저 놓인다. 이 단계는 시험마다 주입한 결함 칸을 비운다.
beforeEach(() =>
  owner.own(async () => {
    store.faults.admission = undefined;
    store.faults.finish = undefined;
  }, "clearing the injected store faults")
);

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

/** 첫 실행 시도만 gate에서 멈추고 그 뒤에는 기본 답장 시나리오를 쓰는 가짜 프로바이더. */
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

/** 시험 서버 하나에 묶은 조회·변경 helper. 시험마다 그 시험의 서버로 만든다. 하나마다 서버 작업 하나다. */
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
    expect(res.status).toBe(201);
    await t.drain();
    const org = organizationDetailSchema.parse(res.body);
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
    expect(res.status).toBe(201);
    return res.body;
  };
  const conversation = (orgId: string) => chatMessages(t, orgId);
  /** 조직의 실행 시도(최근 것부터). 생성 깨우기를 받은 첫 실행 시도는 뺀다. */
  const runs = async (orgId: string) =>
    runSummaryListSchema
      .parse((await t.request("GET", `/api/organizations/${orgId}/runs`)).body)
      .slice(0, -1);
  const runDetail = async (orgId: string, runId: string) =>
    runDetailSchema.parse(
      (await t.request("GET", `/api/organizations/${orgId}/runs/${runId}`)).body
    );
  return { createOrganization, say, conversation, runs, runDetail };
}

describe("Lead conversation", () => {
  it(
    "recovers a failed admission without another message or a drain kick",
    async () => {
      const t = await serveTest(owner, { runtime: quietCreation() });
      const { createOrganization, say, conversation, runs, runDetail } =
        helpers(t);
      const org = await createOrganization("디스패치 복구");
      const stream = await t.subscribe({
        kind: "organization",
        organizationId: org.id,
      });
      const rivals = competitors(t);
      // 메시지 저장은 그대로 두고, 그 메시지로 실행 시도를 만든 admission만 되돌린다. 그 앞뒤에서 다른 transaction 소비자가 돈다.
      const admission = failAt("admission", {
        target: org.lead.id,
        mode: "rollback",
        times: 1,
        around: rivals.run,
      });

      await say(org.id, "한 번만 보낼 메시지");
      // 답장 실행 시도 하나가 남기는 Event: 사용자 message.created·run.started·run.activity 셋·답장 message.created·run.finished = 최대 7.
      // 실패를 건 저장(한 번)은 어느 Event 사이에서든 돌 수 있어 기다림마다 그 몫을 둔다.
      while (
        (await stream.next(eventAcrossSavesMs(1))).type !== "run.finished"
      ) {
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
      expect(
        (await runDetail(org.id, run!.id)).wakeReasons.map(bodyOf)
      ).toEqual(["한 번만 보낼 메시지"]);
    },
    // 본문 13 + 실패를 건 저장 하나의 서버 작업
    serverTestMs(createSteps + 13 + faultedSaveSteps)
  );

  it(
    "stops retrying admission on shutdown while admission keeps failing",
    async () => {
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
      await failed.arrived(eventuallyMs, "admission did not fail");
      await t.stopServer();

      expect(admission.injected.length).toBeGreaterThan(0);
      const { listRuns } = await import("@babojubot/db");
      // 생성 깨우기를 받은 실행 시도 밖에는 실행 시도가 생기지 않았다.
      expect((await listRuns(t.db, org.id)).map((r) => r.status)).toEqual([
        "completed",
      ]);
    },
    serverTestMs(createSteps + 2) + serverStopMs
  );

  it(
    "saves the original result after repeated finish failures and admits the next run",
    async () => {
      const gate = owner.gate();
      const inner = holdFirstRun(gate);
      let executions = 0;
      let finish: StoreFault | undefined;
      const t = await serveTest(owner, {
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
                around: rivals.run,
              });
            return { ...result, summary: "원래 종료 결과" };
          },
        }),
      });
      const { createOrganization, say, conversation, runs, runDetail } =
        helpers(t);
      const rivals = competitors(t);
      const org = await createOrganization("종료 저장 복구");
      const stream = await t.subscribe({
        kind: "organization",
        organizationId: org.id,
      });
      await say(org.id, "첫 메시지");
      await gate.arrived(eventuallyMs, "the lead run did not reach its hold");
      await say(org.id, "다음 메시지");
      gate.open();

      // 답장 실행 시도 둘이 남기는 Event를 넉넉히 센다: 실행 시도마다 최대 7.
      // 실패를 건 저장(네 번)은 어느 Event 사이에서든 돌 수 있어 기다림마다 그 몫을 둔다.
      for (let remaining = 2; remaining > 0;) {
        if ((await stream.next(eventAcrossSavesMs(4))).type === "run.finished")
          remaining--;
      }
      // 되돌린 네 번 모두 실행 시도를 실제로 끝낸 저장이었다.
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
      expect((await runDetail(org.id, first!.id)).summary).toBe(
        "원래 종료 결과"
      );
      expect(
        (await runDetail(org.id, second!.id)).wakeReasons.map(bodyOf)
      ).toEqual(["다음 메시지"]);
    },
    // 본문 24 + 실패를 건 저장 네 번의 서버 작업
    serverTestMs(createSteps + 24 + 4 * faultedSaveSteps)
  );

  it(
    "frees the provider slot once after a finish whose commit response was lost, without a second record or another provider call",
    async () => {
      const gate = owner.gate();
      const inner = holdFirstRun(gate);
      const executions: string[] = [];
      let finish: StoreFault | undefined;
      const t = await serveTest(owner, {
        runtime: quietCreation({
          ...inner,
          async execute(request, control) {
            executions.push(request.identity.agentId);
            const result = await inner.execute(request, control);
            // 이 실행 시도의 종료 저장은 commit되지만 그 응답을 잃는다.
            if (executions.length === 1)
              finish = failAt("finish", {
                target: request.identity.runId,
                mode: "lost_commit",
                times: 1,
                around: rivals.run,
              });
            return result;
          },
        }),
      });
      const { createOrganization, say, runs } = helpers(t);
      const rivals = competitors(t);
      const a = await createOrganization("응답 유실 A");
      const b = await createOrganization("응답 유실 B");
      expect(
        (
          await t.request("PUT", "/api/providers/fake/limit", {
            maxConcurrentRuns: 1,
          })
        ).status
      ).toBe(200);
      const watchB = await t.subscribe({
        kind: "organization",
        organizationId: b.id,
      });
      await say(a.id, "첫 메시지");
      await gate.arrived(eventuallyMs, "the lead run did not reach its hold");
      // 자리가 하나라 B는 A의 종료가 자리를 비울 때까지 기다린다. 그 뒤 B를 깨우는 것은 다시 저장한 종료의 자리 촉진뿐이다.
      await say(b.id, "B의 메시지");
      // B의 촉진 처리가 끝난 뒤에 본다. 자리가 없으면 실행 시도를 시작하지 않고 끝난다. 잘못 시작했다면 그 실행 시도가
      // 붙잡혀 이 대기가 시한을 넘기거나, 끝나서 아래 단언이 실패한다.
      await within(
        t.kickHandled(b.lead.id),
        eventuallyMs,
        "handling B's kick did not finish"
      );
      expect(executions).toEqual([a.lead.id]);
      gate.open();
      // B의 답장 실행 시도 하나가 남기는 Event는 최대 7이다.
      // 실패를 건 저장(한 번)은 어느 Event 사이에서든 돌 수 있어 기다림마다 그 몫을 둔다.
      while (
        (await watchB.next(eventAcrossSavesMs(1))).type !== "run.finished"
      ) {
        /* drain 없이 B의 실행 시도가 끝난다. */
      }
      await owner.end(watchB);
      await t.drain();

      // 응답을 잃은 저장은 실행 시도를 실제로 끝내고 commit했다.
      expect(finish!.injected).toEqual([
        expect.objectContaining({ kind: "ok", value: "ended" }),
      ]);
      expectCompetitorsUnharmed(rivals.passes, finish!);
      expect((await runs(a.id)).map((r) => r.status)).toEqual(["completed"]);
      expect((await runs(b.id)).map((r) => r.status)).toEqual(["completed"]);
      expect(executions).toEqual([a.lead.id, b.lead.id]);
      const [first] = await runs(a.id);
      const events = (
        await t.request("GET", `/api/organizations/${a.id}/events`)
      ).body as { type: string; payload: { runId?: string } }[];
      expect(
        events.filter(
          (e) => e.type === "run.finished" && e.payload.runId === first!.id
        )
      ).toHaveLength(1);
    },
    // 조직 둘 + 본문 19 + 실패를 건 저장 하나의 서버 작업
    serverTestMs(2 * createSteps + 19 + faultedSaveSteps)
  );

  it(
    "wakes the Lead into one run whose scripted reply shows in the conversation and the Event stream",
    async () => {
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
    },
    serverTestMs(createSteps + 7)
  );

  it(
    "merges messages sent during a run into one next run, never running the agent twice at once",
    async () => {
      const gate = owner.gate();
      const watch = observed(holdFirstRun(gate));
      const t = await serveTest(owner, {
        runtime: quietCreation(watch.runtime),
      });
      const { createOrganization, say, runs, runDetail } = helpers(t);
      const org = await createOrganization("병합 조직");

      await say(org.id, "첫 메시지");
      await gate.arrived(eventuallyMs, "the lead run did not reach its hold");
      for (const body of ["둘째", "셋째", "둘째"]) await say(org.id, body);
      expect((await runs(org.id)).map((r) => r.status)).toEqual(["running"]);
      gate.open();
      await t.drain();

      const [second, first] = await runs(org.id);
      expect([first!.status, second!.status]).toEqual([
        "completed",
        "completed",
      ]);
      expect(
        (await runDetail(org.id, first!.id)).wakeReasons.map(bodyOf)
      ).toEqual(["첫 메시지"]);
      expect(
        (await runDetail(org.id, second!.id)).wakeReasons.map(bodyOf)
      ).toEqual(["둘째", "셋째", "둘째"]);
      expect(watch.requests.map((r) => r.wakeReasons.length)).toEqual([1, 3]);
      // 첫 실행 시도의 맥락에는 실행 중 도착한 메시지가 섞이지 않는다.
      expect(
        watch.requests[0]!.context.conversation.map((m) => m.body)
      ).toEqual(["첫 메시지"]);
      expect(watch.maxPerAgent()).toBe(1);
    },
    serverTestMs(createSteps + 10)
  );

  it(
    "rejects input outside the message contract and unknown organizations",
    async () => {
      const t = await serveTest(owner, { runtime: quietCreation() });
      const { createOrganization, conversation } = helpers(t);
      const org = await createOrganization("입력 조직");
      for (const body of [
        { body: "  " },
        { body: "x", agentId: org.lead.id },
        { body: "x", delivery: "later" },
        {},
      ])
        expect(
          (
            await t.request(
              "POST",
              `/api/organizations/${org.id}/messages`,
              body
            )
          ).status
        ).toBe(422);
      expect(
        (
          await t.request(
            "POST",
            `/api/organizations/${crypto.randomUUID()}/messages`,
            { body: "x" }
          )
        ).status
      ).toBe(404);
      expect(await conversation(org.id)).toEqual([]);
    },
    serverTestMs(createSteps + 7)
  );
});

describe("organization tools", () => {
  /** 실행 시도 하나를 gate에서 멈춰 두고 그 토큰을 돌려준다. */
  async function heldRun(
    say: (orgId: string, body: string) => Promise<unknown>,
    orgId: string,
    tokens: string[],
    gate: ReturnType<typeof owner.gate>
  ) {
    await say(orgId, "토큰을 보여 줘");
    await gate.arrived(eventuallyMs, "the run did not reach its hold");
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
      expect((await t.tool(token, "GET", "/run-context")).status).toBe(200);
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
        expect(res.status, `${method} ${path}`).toBe(401);
        expect(res.body).toEqual({ error: { code: "invalid_token" } });
      }
      for (const bad of [undefined, "", "not-a-token"])
        expect((await t.tool(bad, "GET", "/run-context")).status).toBe(401);
      expect(await conversation(org.id)).toEqual(before);
      await stream.expectNoEvents();
    },
    serverTestMs(createSteps + 18)
  );

  it(
    "treats another organization's records as nonexistent and takes no organization selector",
    async () => {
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
      expect((await t.tool(tokenA, "GET", "/messages/nope")).status).toBe(404);
      const ownA = (await conversation(a.id))[0]!;
      expect(
        (await t.tool(tokenA, "GET", `/messages/${ownA.id}`)).body
      ).toMatchObject({ id: ownA.id });

      const context = await t.tool(tokenA, "GET", "/run-context");
      expect(context.body.identity.organizationId).toBe(a.id);
      expect(JSON.stringify(context.body)).not.toContain("B의 비밀 메시지");

      expect(
        (
          await t.tool(tokenA, "POST", "/messages", {
            body: "x",
            organizationId: b.id,
          })
        ).status
      ).toBe(422);
      expect(
        (
          await t.tool(tokenA, "POST", "/messages", {
            body: "x",
            agentId: b.lead.id,
          })
        ).status
      ).toBe(422);
      expect(await conversation(b.id)).toHaveLength(2);
      expect(
        (await t.request("GET", `/api/organizations/${a.id}/runs/${bRun!.id}`))
          .status
      ).toBe(404);
      await streamB.expectNoEvents();
      await owner.end(streamB);
      holdA.open();
    },
    serverTestMs(createSteps + 24)
  );
});

describe("run activity", () => {
  it(
    "keeps only the runtime's allowed public activity plus the control plane's tool summaries, and never the token",
    async () => {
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
      const { createOrganization, say, runs, runDetail, conversation } =
        helpers(t);
      const org = await createOrganization("활동 조직");
      await say(org.id, "시작");
      await t.drain();

      const [run] = await runs(org.id);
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
            summary: expect.any(String),
          },
        },
        {
          source: "control_plane",
          activity: {
            type: "org_tool",
            tool: "send_message",
            summary: expect.any(String),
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
      const everything = JSON.stringify([
        detail,
        (await t.request("GET", `/api/organizations/${org.id}/events`)).body,
        await conversation(org.id),
      ]);
      expect(everything).not.toContain(tokens[0]!);
      expect(everything).not.toContain("내부 추론");
      expect(everything).not.toContain("숨긴 추론");
      expect(everything).not.toContain("raw output");
    },
    serverTestMs(createSteps + 7)
  );

  it(
    "records a runtime failure as the run's stop reason and frees the agent for the next run",
    async () => {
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
        status: "failed",
        error: expect.any(String),
      });
      expect(second).toMatchObject({ status: "completed" });
    },
    serverTestMs(createSteps + 5)
  );

  it(
    "filters the organization activity by agent and shows the Lead's status and recent runs",
    async () => {
      const gate = owner.gate();
      const t = await serveTest(owner, {
        runtime: quietCreation(holdFirstRun(gate)),
      });
      const { createOrganization, say } = helpers(t);
      const org = await createOrganization("에이전트 조직");
      await say(org.id, "일해 줘");
      await gate.arrived(eventuallyMs, "the lead run did not reach its hold");

      const agentPath = `/api/organizations/${org.id}/agents/${org.lead.id}`;
      expect((await t.request("GET", agentPath)).body).toMatchObject({
        id: org.lead.id,
        role: "lead",
        status: "running",
        recentRuns: [{ status: "running" }, { status: "completed" }],
      });
      gate.open();
      await t.drain();
      const agent = (await t.request("GET", agentPath)).body;
      expect(agent).toMatchObject({
        status: "idle",
        recentRuns: [{ status: "completed" }, { status: "completed" }],
      });

      const leadEvents = (
        await t.request(
          "GET",
          `/api/organizations/${org.id}/events?agentId=${org.lead.id}`
        )
      ).body;
      expect(leadEvents.map((e: { type: string }) => e.type)).not.toContain(
        "organization.created"
      );
      expect(leadEvents.length).toBeGreaterThan(3);
      expect(
        (
          await t.request(
            "GET",
            `/api/organizations/${org.id}/agents/${crypto.randomUUID()}`
          )
        ).status
      ).toBe(404);
    },
    serverTestMs(createSteps + 7)
  );

  it(
    "cancels a running run on shutdown, waits for the runtime to settle, and keeps its wakes for the next start",
    async () => {
      const gate = owner.gate();
      const t = await serveTest(owner, {
        runtime: quietCreation(holdFirstRun(gate)),
      });
      const { createOrganization, say } = helpers(t);
      const org = await createOrganization("종료 조직");
      await say(org.id, "멈춰도 돼");
      await gate.arrived(eventuallyMs, "the lead run did not reach its hold");

      await t.stopServer();

      const {
        findDefaultConversation,
        listAgentsWithPendingWakes,
        listRuns,
        listConversationMessages,
      } = await import("@babojubot/db");
      const chat = await findDefaultConversation(t.db, org.id);
      expect((await listRuns(t.db, org.id)).map((r) => r.status)).toEqual([
        "server_restart",
        "completed",
      ]);
      expect(await listAgentsWithPendingWakes(t.db)).toEqual([org.lead.id]);
      expect(
        (await listConversationMessages(t.db, org.id, chat!.id)).map(
          (m) => m.author
        )
      ).toEqual(["owner"]);
    },
    serverTestMs(createSteps + 2) + serverStopMs
  );
});
