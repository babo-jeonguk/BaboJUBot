import { answered } from "@babojubot/contracts/testing";
import {
  agentDetailSchema,
  conversationMessageSchema,
  organizationDetailSchema,
  organizationSchema,
  orgTools,
  overviewSchema,
  runSummaryListSchema,
  type AgentCommand,
  type Event,
  type OrganizationCommand,
  type RunResult,
  type RuntimeAdapter,
  type WakeReason,
  approvalSchema,
  approvalSummaryListSchema,
  inboxSchema,
} from "@babojubot/contracts";
import { leadReplyScript, type Script } from "@babojubot/runtime";
import { fakeDeclarations } from "@babojubot/runtime/testing";
import { neverAborted, testFolders } from "@babojubot/process/testing";
import { acquireTestDatabase, wakes } from "@babojubot/db/testing";
import { describe, expect, it } from "vitest";

import {
  insertLegacyOrganization,
  setOrganizationStage,
} from "@babojubot/db/testing";
import {
  chatMessages,
  calls,
  goal,
  idle,
  quietCreation,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import {
  acquireServer,
  answerOf,
  serveTest,
  type ServedTest,
} from "./support.ts";
import { replacing } from "./stand-ins.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 실행 시도가 시험의 붙잡기(gate)에 닿기까지. */
    CONTROL_RUN_HELD: Record<string, never>;
    /** 시험이 DB에 직접 쓰는 문장이 끝나기까지. */
    CONTROL_STATE_WRITE: Record<string, never>;
    /** 시험이 DB에 직접 읽는 문장이 끝나기까지. */
    CONTROL_STATE_READ: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

function helpers(t: ServedTest) {
  const served = serverHelpers(() => t);
  const organization = (orgId: string) =>
    served.get(`/api/organizations/${orgId}`, organizationDetailSchema);
  const agentDetail = (orgId: string, agentId: string) =>
    served.get(
      `/api/organizations/${orgId}/agents/${agentId}`,
      agentDetailSchema
    );
  /**
   * 조직(또는 에이전트 하나)의 실행 시도, 최근 것부터. 생성으로 깨어난 Lead의 첫 실행 시도(조직에서 가장 오래된 실행 시도)는 뺀다.
   */
  const runsOf = async (orgId: string, agentId?: string) => {
    const all = await served.get(
      `/api/organizations/${orgId}/runs`,
      runSummaryListSchema
    );
    const list = agentId
      ? await served.get(
          `/api/organizations/${orgId}/runs?agentId=${agentId}`,
          runSummaryListSchema
        )
      : all;
    return list.filter((r) => r.id !== all.at(-1)?.id);
  };
  const control = (
    orgId: string,
    command: OrganizationCommand | AgentCommand,
    agentId?: string
  ) =>
    t.request(
      "POST",
      `/api/organizations/${orgId}${agentId ? `/agents/${agentId}` : ""}/${command}`,
      {}
    );
  const interrupt = async (orgId: string, body: string) =>
    answered(
      await t.request("POST", `/api/organizations/${orgId}/messages`, {
        body,
        delivery: "interrupt",
      }),
      201,
      conversationMessageSchema
    );
  const controlEvents = async (orgId: string) =>
    (await served.eventsOf(orgId)).filter(
      (e) => e.type.startsWith("organization.") || e.type.startsWith("agent.")
    );
  /** 사용자가 목표를 적어 만든 조직. 생성으로 깨어난 Lead의 실행 시도가 끝날 때까지 기다린다. */
  async function createOrganization(name: string) {
    const org = answered(
      await t.request("POST", "/api/organizations", { name, ...goal }),
      201,
      organizationDetailSchema
    );
    await t.drain();
    return { ...org, lead: org.agents.find((a) => a.role === "lead")! };
  }
  return {
    ...served,
    organization,
    agentDetail,
    runsOf,
    control,
    interrupt,
    controlEvents,
    createOrganization,
  };
}

const bodies = (reasons: WakeReason[]) =>
  reasons.flatMap((r) => (r.kind === "owner_message" ? [r.body] : []));

/** gate에서 멈췄다가 열리면 받은 깨우기에 답장하는 Lead 시나리오. 취소되면 gate가 reject해 그대로 끝난다. */
const holding = (gate: ReturnType<typeof owner.gate>): Script => ({
  ...leadReplyScript,
  steps: [{ do: "hold", until: gate.wait }, ...leadReplyScript.steps],
});

describe("organization pause and resume", () => {
  it("cancels the running run, holds wakes while paused, and delivers them in one run on resume", async () => {
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { createOrganization, say, runsOf, control, controlEvents } =
      helpers(t);
    const org = await createOrganization("일시정지 조직");
    const other = await createOrganization("옆 조직");
    const gate = owner.gate();
    agents.queue(org.lead.id, holding(gate));
    await say(org.id, "첫 메시지");
    await owner.wait(gate.arrived, "CONTROL_RUN_HELD");
    const [running] = await runsOf(org.id);

    expect(
      answered(await control(org.id, "pause"), 200, organizationSchema)
    ).toMatchObject({
      stage: "paused",
      pausedFrom: "planning",
    });
    await t.drain();
    expect(await runsOf(org.id)).toEqual([
      expect.objectContaining({
        id: running!.id,
        status: "cancelled",
        cancelReason: "organization_paused",
      }),
    ]);

    await say(org.id, "둘");
    await say(org.id, "셋");
    await say(other.id, "옆 조직 메시지");
    await t.drain();
    expect(await runsOf(org.id)).toHaveLength(1);
    expect((await runsOf(other.id)).map((r) => r.status)).toEqual([
      "completed",
    ]);

    expect(
      answered(await control(org.id, "resume"), 200, organizationSchema)
    ).toMatchObject({
      stage: "planning",
      pausedFrom: null,
    });
    await t.drain();
    const [next, cancelled] = await runsOf(org.id);
    expect(cancelled!.id).toBe(running!.id);
    expect(next).toMatchObject({ status: "completed", wakeCount: 2 });
    expect(bodies(agents.of(org.lead.id).at(-1)!.request.wakeReasons)).toEqual([
      "둘",
      "셋",
    ]);
    expect(await controlEvents(org.id)).toMatchObject([
      { type: "organization.created" },
      {
        type: "organization.paused",
        payload: {
          by: "owner",
          from: "planning",
          cancelledRunIds: [running!.id],
        },
      },
      {
        type: "organization.resumed",
        payload: { by: "owner", stage: "planning" },
      },
    ]);
  });

  it("wakes the held agents after a resume even when finding them fails once", async () => {
    const { db } = await acquireTestDatabase(owner);
    const injected = new Error("temporary lookup failure");
    let armed = false;
    const thrown: unknown[] = [];
    // 형은 고르는 열을 받는 모양만 알지만, 열 없이 부르는 조회(`select()`)도 같은 함수로 와서 그대로 넘긴다.
    const select = ((fields: Parameters<typeof db.select>[0]) => {
      const chosen: object | undefined = fields;
      if (
        armed &&
        chosen !== undefined &&
        "agentId" in chosen &&
        chosen.agentId === wakes.agentId
      ) {
        armed = false;
        thrown.push(injected);
        throw injected;
      }
      return db.select(fields);
    }) as typeof db.select;
    const t = await serveTest(owner, {
      runtime: quietCreation(),
      db: replacing(db, { select }),
    });
    const { createOrganization, say, control, runsOf } = helpers(t);
    const org = await createOrganization("재개 뒤 깨우기 복구");
    answered(await control(org.id, "pause"), 200, organizationSchema);
    await say(org.id, "멈춘 동안 보낸 메시지");
    const stream = await t.subscribe({
      kind: "organization",
      organizationId: org.id,
    });
    // 재개는 저장되고, 그 뒤 깨울 에이전트를 찾는 조회만 한 번 실패한다.
    armed = true;

    answered(await control(org.id, "resume"), 200, organizationSchema);
    // 재개 Event와 idle 실행이 남기는 run.started·run.activity(맥락 읽기)·run.finished 네 개가 상한이다.
    while ((await stream.next()).type !== "run.finished") {
      /* 완료 barrier */
    }
    await owner.end(stream);
    // 넣은 실패는 정확히 한 번 일어났다: 깨우기가 실패한 조회를 지나 다시 찾았다.
    expect(thrown).toEqual([injected]);
    expect(await runsOf(org.id)).toEqual([
      expect.objectContaining({ status: "completed", wakeCount: 1 }),
    ]);
  });

  it("returns to the stage before the pause, and a repeated pause keeps that stage", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const {
      createOrganization,
      get,
      organization,
      control,
      eventsOf,
      researching,
    } = helpers(t);
    const pauseAndResume = async (orgId: string, stage: string) => {
      expect((await organization(orgId)).stage).toBe(stage);
      expect(
        answered(await control(orgId, "pause"), 200, organizationSchema)
      ).toMatchObject({
        stage: "paused",
        pausedFrom: stage,
      });
      const paused = await eventsOf(orgId);
      expect(
        answered(await control(orgId, "pause"), 200, organizationSchema)
      ).toMatchObject({
        stage: "paused",
        pausedFrom: stage,
      });
      expect(await eventsOf(orgId)).toEqual(paused);
      expect(
        answered(await control(orgId, "resume"), 200, organizationSchema)
      ).toMatchObject({
        stage,
        pausedFrom: null,
      });
      // 재개는 붙잡힌 깨우기를 깨울 수 있어, 그 실행이 끝난 뒤의 Event 목록 전체를 견준다.
      await t.drain();
      const resumed = await eventsOf(orgId);
      expect(resumed.slice(0, paused.length)).toEqual(paused);
      const resumeEvent = resumed[paused.length];
      expect([resumeEvent?.type, resumeEvent?.payload]).toEqual([
        "organization.resumed",
        { by: "owner", stage },
      ]);
      expect(
        answered(await control(orgId, "resume"), 200, organizationSchema)
      ).toMatchObject({ stage, pausedFrom: null });
      expect(await eventsOf(orgId)).toEqual(resumed);
    };

    // 목표를 생성 때 받기 전에 만든 예전 조직.
    const legacy = await owner.step("CONTROL_STATE_WRITE", () =>
      insertLegacyOrganization(t.db, "목표 설정 조직")
    );
    await pauseAndResume(legacy.id, "goal_setting");

    const proposing = await createOrganization("승인 대기 조직");
    agents.queue(proposing.lead.id, idle);
    await pauseAndResume(proposing.id, "awaiting_approval");
    // 수정 요청을 받아 계획 수립으로 돌아간 조직(Lead는 읽기만 한다).
    const [approval] = await get(
      `/api/organizations/${proposing.id}/approvals`,
      approvalSummaryListSchema
    );
    answered(
      await t.request(
        "POST",
        `/api/organizations/${proposing.id}/approvals/${approval!.id}/decision`,
        { decision: "request_changes", note: "팀을 줄여 주세요" }
      ),
      200,
      approvalSchema
    );
    await t.drain();
    await pauseAndResume(proposing.id, "planning");

    const org = await researching(agents, "연구 진행 조직");
    await pauseAndResume(org.id, "researching");
  });
});

describe("running runs", () => {
  it("lists every running run however many runs came after it", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching, say, get, runsOf } = helpers(t);
    const org = await researching(agents, "오래 실행 중인 작업자");
    const worker = org.workers[0]!;
    const gate = owner.gate();
    agents.queue(worker.id, { steps: [{ do: "hold", until: gate.wait }] });
    agents.queue(
      org.lead.id,
      calls({
        tool: "create_task",
        input: { title: "긴 작업", assigneeAgentId: worker.id },
      })
    );
    // Lead 실행 시도 하나의 끝은 메시지를 보내기 전부터 지켜본 처리의 끝으로 본다. 작업자는 멈춰 있으므로 drain은 쓰지 않는다. Lead 실행 시도는 모두 51번(처음 1 + 반복 50)이다.
    const lead = await t.watchAgent(org.lead.id);
    await say(org.id, "긴 작업을 맡겨 주세요");
    await owner.wait(gate.arrived, "CONTROL_RUN_HELD");
    await lead.handled();
    const [held] = await runsOf(org.id, worker.id);
    // 그 뒤 Lead 실행 시도 50개로 최근 목록에서 작업자의 실행 시도를 밀어낸다. 실행 시도마다 앞의 것이 끝난 뒤에 보내야 하나로
    // 합쳐지지 않는다.
    for (let i = 0; i < 50; i++) {
      const lead = await t.watchAgent(org.lead.id);
      await say(org.id, `메시지 ${i}`);
      await lead.handled();
    }
    expect((await runsOf(org.id)).map((r) => r.id)).not.toContain(held!.id);

    expect(
      await get(
        `/api/organizations/${org.id}/runs?status=running`,
        runSummaryListSchema
      )
    ).toEqual([
      expect.objectContaining({
        id: held!.id,
        agentId: worker.id,
        status: "running",
      }),
    ]);
  });
});

describe("agent pause and resume", () => {
  it("blocks only that agent's runs, and an organization resume does not lift it", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching, say, runsOf, agentDetail, control, controlEvents } =
      helpers(t);
    const org = await researching(agents, "에이전트 일시정지 조직");
    const [held, free] = org.workers;
    expect(
      answered(await control(org.id, "pause", held!.id), 200, agentDetailSchema)
    ).toMatchObject({
      id: held!.id,
      paused: true,
    });

    agents.queue(held!.id, idle, idle);
    agents.queue(free!.id, idle);
    agents.queue(
      org.lead.id,
      calls(
        {
          tool: "create_task",
          input: { title: "멈춘 작업자 작업", assigneeAgentId: held!.id },
        },
        {
          tool: "create_task",
          input: { title: "다른 작업자 작업", assigneeAgentId: free!.id },
        }
      )
    );
    await say(org.id, "작업을 나눠 주세요");
    await t.drain();
    expect(await runsOf(org.id, held!.id)).toEqual([]);
    expect(await runsOf(org.id, free!.id)).toHaveLength(1);

    answered(await control(org.id, "pause"), 200, organizationSchema);
    answered(await control(org.id, "resume"), 200, organizationSchema);
    await t.drain();
    expect(await runsOf(org.id, held!.id)).toEqual([]);
    expect((await agentDetail(org.id, held!.id)).paused).toBe(true);

    expect(
      answered(
        await control(org.id, "resume", held!.id),
        200,
        agentDetailSchema
      ).paused
    ).toBe(false);
    await t.drain();
    expect(await runsOf(org.id, held!.id)).toHaveLength(1);
    expect(agents.of(held!.id)[0]!.request.wakeReasons).toMatchObject([
      { kind: "task_assigned", title: "멈춘 작업자 작업" },
    ]);
    expect(
      (await controlEvents(org.id)).filter((e) => e.type.startsWith("agent."))
    ).toMatchObject([
      {
        type: "agent.paused",
        payload: { by: "owner", agentId: held!.id, runId: null },
      },
      { type: "agent.resumed", payload: { by: "owner", agentId: held!.id } },
    ]);
  });

  it("cancels the agent's running run", async () => {
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { createOrganization, say, runsOf, control, organization, eventsOf } =
      helpers(t);
    const org = await createOrganization("실행 중 에이전트 일시정지");
    const gate = owner.gate();
    agents.queue(org.lead.id, holding(gate));
    await say(org.id, "긴 일");
    await owner.wait(gate.arrived, "CONTROL_RUN_HELD");
    const [running] = await runsOf(org.id);

    answered(
      await control(org.id, "pause", org.lead.id),
      200,
      agentDetailSchema
    );
    await t.drain();
    expect(await runsOf(org.id)).toEqual([
      expect.objectContaining({
        status: "cancelled",
        cancelReason: "agent_paused",
      }),
    ]);
    expect((await organization(org.id)).stage).toBe("planning");
    const [event] = (await eventsOf(org.id)).filter(
      (e) => e.type === "agent.paused"
    );
    expect(event).toMatchObject({
      payload: { agentId: org.lead.id, runId: running!.id },
    });
  });

  it("does not reach an agent of another organization", async () => {
    const t = await serveTest(owner, { runtime: quietCreation() });
    const { createOrganization, control, agentDetail } = helpers(t);
    const a = await createOrganization("조직 A");
    const b = await createOrganization("조직 B");
    for (const command of ["pause", "resume"] as const) {
      const res = await control(a.id, command, b.lead.id);
      expect({ status: res.status, body: res.body }, command).toEqual({
        status: 404,
        body: { error: { code: "not_found" } },
      });
    }
    expect((await agentDetail(b.id, b.lead.id)).paused).toBe(false);
    const unknown = await control(
      "00000000-0000-4000-8000-000000000000",
      "pause"
    );
    expect({ status: unknown.status, body: unknown.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
  });
});

describe("organization stop", () => {
  it("cancels running runs, starts no run afterwards even across a restart, and cannot be resumed", async () => {
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { createOrganization, say, runsOf, control, eventsOf, organization } =
      helpers(t);
    const org = await createOrganization("중단 조직");
    const gate = owner.gate();
    agents.queue(org.lead.id, holding(gate));
    await say(org.id, "첫 메시지");
    await owner.wait(gate.arrived, "CONTROL_RUN_HELD");
    const [running] = await runsOf(org.id);

    expect(
      answered(await control(org.id, "stop"), 200, organizationSchema)
    ).toMatchObject({
      stage: "stopped",
      pausedFrom: null,
    });
    await t.drain();
    expect(await runsOf(org.id)).toEqual([
      expect.objectContaining({
        status: "cancelled",
        cancelReason: "organization_stopped",
      }),
    ]);

    for (const delivery of ["next_run", "interrupt"] as const) {
      const refused = await t.request(
        "POST",
        `/api/organizations/${org.id}/messages`,
        { body: "중단 뒤 메시지", delivery }
      );
      expect({ status: refused.status, body: refused.body }, delivery).toEqual({
        status: 409,
        body: { error: { code: "organization_closed" } },
      });
    }
    await t.drain();
    expect(await runsOf(org.id)).toHaveLength(1);

    for (const command of ["pause", "resume"] as const) {
      const res = await control(org.id, command);
      expect({ status: res.status, body: res.body }, command).toEqual({
        status: 409,
        body: { error: { code: "organization_closed" } },
      });
    }
    for (const command of ["pause", "interrupt"] as const) {
      const res = await control(org.id, command, org.lead.id);
      expect({ status: res.status, body: res.body }, command).toEqual({
        status: 409,
        body: { error: { code: "organization_closed" } },
      });
    }
    answered(await control(org.id, "stop"), 200, organizationSchema);
    expect(
      (await eventsOf(org.id)).filter((e) => e.type === "organization.stopped")
    ).toMatchObject([
      {
        payload: {
          by: "owner",
          from: "planning",
          cancelledRunIds: [running!.id],
        },
      },
    ]);
    expect((await organization(org.id)).stage).toBe("stopped");

    await t.stopServer();
    const restarted = await owner.within(
      acquireServer(owner, {
        db: t.db,
        dataDir: t.dataDir,
        runtime: agents.runtime,
      }),
      "SERVER_START"
    );
    await restarted.drain();
    const { listRuns } = await import("@babojubot/db");
    // 생성 깨우기를 받은 실행 시도와 중단으로 취소된 실행 시도뿐이다.
    expect(
      await owner.step("CONTROL_STATE_READ", () => listRuns(t.db, org.id))
    ).toHaveLength(2);
  });

  it("can stop a paused organization", async () => {
    const t = await serveTest(owner, { runtime: quietCreation() });
    const { createOrganization, control, eventsOf } = helpers(t);
    const org = await createOrganization("일시정지 뒤 중단");
    answered(await control(org.id, "pause"), 200, organizationSchema);
    expect(
      answered(await control(org.id, "stop"), 200, organizationSchema)
    ).toMatchObject({
      stage: "stopped",
      pausedFrom: null,
    });
    expect(
      (await eventsOf(org.id)).find((e) => e.type === "organization.stopped")
    ).toMatchObject({ payload: { from: "paused" } });
  });
});

describe("interrupt and send", () => {
  it("cancels the running run, records the control command and the message, and hands the message to the next run", async () => {
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, { runtime: agents.runtime });
    const {
      createOrganization,
      say,
      runsOf,
      interrupt,
      organization,
      agentDetail,
    } = helpers(t);
    const org = await createOrganization("중단하고 보내기 조직");
    const gate = owner.gate();
    agents.queue(org.lead.id, holding(gate));
    await say(org.id, "긴 일을 시작해 주세요");
    await owner.wait(gate.arrived, "CONTROL_RUN_HELD");
    const [running] = await runsOf(org.id);
    const stream = await t.subscribe({
      kind: "organization",
      organizationId: org.id,
    });

    const message = await interrupt(org.id, "방향을 바꿔 주세요");
    expect(message).toMatchObject({
      author: "owner",
      delivery: "interrupt",
      deliveredToRunId: null,
    });
    const first = [await stream.next(), await stream.next()];
    expect(first).toMatchObject([
      {
        type: "message.created",
        payload: { messageId: message.id, author: "owner" },
      },
      {
        type: "agent.interrupted",
        payload: {
          by: "owner",
          agentId: org.lead.id,
          runId: running!.id,
          messageId: message.id,
        },
      },
    ]);
    await owner.end(stream);

    await t.drain();
    const [next, cancelled] = await runsOf(org.id);
    expect(cancelled).toMatchObject({
      id: running!.id,
      status: "cancelled",
      cancelReason: "owner_interrupt",
    });
    expect(next).toMatchObject({ status: "completed", cancelReason: null });
    expect(bodies(agents.of(org.lead.id).at(-1)!.request.wakeReasons)).toEqual([
      "방향을 바꿔 주세요",
    ]);
    const conversation = await chatMessages(t, org.id);
    expect(conversation.find((m) => m.id === message.id)).toMatchObject({
      deliveredToRunId: next!.id,
    });
    expect((await organization(org.id)).stage).toBe("planning");
    expect((await agentDetail(org.id, org.lead.id)).paused).toBe(false);
  });

  it("records the control command without a run when the Lead is idle", async () => {
    const t = await serveTest(owner, { runtime: quietCreation() });
    const { createOrganization, interrupt, eventsOf, runsOf } = helpers(t);
    const org = await createOrganization("쉬는 Lead");
    const message = await interrupt(org.id, "바로 반영해 주세요");
    await t.drain();
    expect(
      (await eventsOf(org.id)).find((e) => e.type === "agent.interrupted")
    ).toMatchObject({ payload: { runId: null, messageId: message.id } });
    expect(await runsOf(org.id)).toEqual([
      expect.objectContaining({ status: "completed", wakeCount: 1 }),
    ]);
  });

  it("joins a run still cleaning up after an earlier cancel instead of recording it as idle", async () => {
    const held = owner.gate();
    const received: WakeReason[][] = [];
    // 첫 실행 시도는 취소를 받고도 정리를 늦게 끝내는 프로바이더.
    const slow: RuntimeAdapter = {
      ...fakeDeclarations(),
      async execute(request): Promise<RunResult> {
        received.push(request.wakeReasons);
        if (received.length === 1) {
          await held.wait(neverAborted);
        }
        return {
          stopReason: "completed",
          error: null,
          summary: null,
          usage: null,
          nextSession: null,
        };
      },
    };
    const t = await serveTest(owner, { runtime: quietCreation(slow) });
    const { createOrganization, say, runsOf, interrupt, eventsOf } = helpers(t);
    const org = await createOrganization("정리 중 중단하고 보내기");
    await say(org.id, "긴 일을 시작해 주세요");
    await owner.wait(held.arrived, "CONTROL_RUN_HELD");
    const [running] = await runsOf(org.id);

    const first = await interrupt(org.id, "방향을 바꿔 주세요");
    const second = await interrupt(org.id, "이것도 반영해 주세요");
    expect(await runsOf(org.id)).toEqual([
      expect.objectContaining({
        id: running!.id,
        status: "running",
        cancelReason: "owner_interrupt",
      }),
    ]);
    expect(
      (await eventsOf(org.id)).filter((e) => e.type === "agent.interrupted")
    ).toMatchObject([
      { payload: { runId: running!.id, messageId: first.id } },
      { payload: { runId: running!.id, messageId: second.id } },
    ]);

    held.open();
    await t.drain();
    const [next, cancelled] = await runsOf(org.id);
    expect(cancelled).toMatchObject({
      id: running!.id,
      status: "cancelled",
      cancelReason: "owner_interrupt",
    });
    expect(next).toMatchObject({ status: "completed", wakeCount: 2 });
    expect(bodies(received.at(-1)!)).toEqual([
      "방향을 바꿔 주세요",
      "이것도 반영해 주세요",
    ]);
  });
});

describe("stop the current run", () => {
  it("cancels only the running run without a message, keeps the agent unpaused, and lets later wakes start runs", async () => {
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { createOrganization, say, runsOf, control, organization } =
      helpers(t);
    const org = await createOrganization("실행 중단 조직");
    const gate = owner.gate();
    agents.queue(org.lead.id, holding(gate));
    await say(org.id, "긴 일을 시작해 주세요");
    await owner.wait(gate.arrived, "CONTROL_RUN_HELD");
    const [running] = await runsOf(org.id);
    const before = (await chatMessages(t, org.id)).length;
    const stream = await t.subscribe({
      kind: "organization",
      organizationId: org.id,
    });

    expect(
      answered(
        await control(org.id, "interrupt", org.lead.id),
        200,
        agentDetailSchema
      )
    ).toMatchObject({
      id: org.lead.id,
      paused: false,
    });
    expect(await stream.next()).toMatchObject({
      type: "agent.interrupted",
      payload: {
        by: "owner",
        agentId: org.lead.id,
        runId: running!.id,
        messageId: null,
      },
    });
    await owner.end(stream);

    await t.drain();
    expect(await runsOf(org.id)).toEqual([
      expect.objectContaining({
        id: running!.id,
        status: "cancelled",
        cancelReason: "owner_interrupt",
      }),
    ]);
    expect(await chatMessages(t, org.id)).toHaveLength(before);
    expect((await organization(org.id)).stage).toBe("planning");

    await say(org.id, "이어서 해 주세요");
    await t.drain();
    const [next] = await runsOf(org.id);
    expect(next).toMatchObject({ status: "completed", cancelReason: null });
    expect(bodies(agents.of(org.lead.id).at(-1)!.request.wakeReasons)).toEqual([
      "이어서 해 주세요",
    ]);
  });

  it("changes nothing when the agent is idle or its run is already being cancelled", async () => {
    const held = owner.gate();
    let executed = 0;
    // 첫 실행 시도는 취소를 받고도 정리를 늦게 끝내는 프로바이더.
    const slow: RuntimeAdapter = {
      ...fakeDeclarations(),
      async execute(): Promise<RunResult> {
        if (++executed === 1) {
          await held.wait(neverAborted);
        }
        return {
          stopReason: "completed",
          error: null,
          summary: null,
          usage: null,
          nextSession: null,
        };
      },
    };
    const t = await serveTest(owner, { runtime: quietCreation(slow) });
    const { createOrganization, say, runsOf, control, eventsOf } = helpers(t);
    const org = await createOrganization("쉬는 Lead의 실행 중단");
    answered(
      await control(org.id, "interrupt", org.lead.id),
      200,
      agentDetailSchema
    );
    expect(
      (await eventsOf(org.id)).filter((e) => e.type === "agent.interrupted")
    ).toEqual([]);

    await say(org.id, "긴 일을 시작해 주세요");
    await owner.wait(held.arrived, "CONTROL_RUN_HELD");
    answered(
      await control(org.id, "interrupt", org.lead.id),
      200,
      agentDetailSchema
    );
    answered(
      await control(org.id, "interrupt", org.lead.id),
      200,
      agentDetailSchema
    );
    expect(
      (await eventsOf(org.id)).filter((e) => e.type === "agent.interrupted")
    ).toHaveLength(1);
    held.open();
    await t.drain();
    expect((await runsOf(org.id)).map((r) => r.status)).toEqual(["cancelled"]);
  });

  it("does not reach another organization's agent", async () => {
    const t = await serveTest(owner, { runtime: quietCreation() });
    const { createOrganization, control } = helpers(t);
    const a = await createOrganization("조직 A");
    const b = await createOrganization("조직 B");
    const res = await control(a.id, "interrupt", b.lead.id);
    expect({ status: res.status, body: res.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
  });
});

describe("cancellation boundary", () => {
  it("closes a cancelled run's token at once and keeps its late result from becoming a success", async () => {
    const held = owner.gate();
    // 대역은 실행 시도의 취소를 무시하지만, 그 요청도 시험이 닫힐 때는 끊긴다.
    const untilClose = new AbortController();
    owner.atClose(() => untilClose.abort());
    const late: { method: string; status: number; body: unknown }[] = [];
    async function stubbornExecute(
      request: Parameters<RuntimeAdapter["execute"]>[0],
      _control: Parameters<RuntimeAdapter["execute"]>[1]
    ): Promise<RunResult> {
      await held.wait(untilClose.signal);
      for (const { method, path } of [
        orgTools.get_run_context,
        orgTools.send_message,
      ]) {
        const headers: Record<string, string> = {
          authorization: `Bearer ${request.access.token}`,
        };
        const payload =
          method === "POST" ? { body: "취소 뒤 답장" } : undefined;
        if (payload !== undefined) headers["content-type"] = "application/json";
        const res = await fetch(t.baseUrl + `/api/tools${path}`, {
          method,
          headers,
          body: payload === undefined ? undefined : JSON.stringify(payload),
          signal: untilClose.signal,
        });
        const { status, body } = await answerOf(res);
        late.push({ method, status, body });
      }
      return {
        stopReason: "completed",
        error: null,
        summary: "끝까지 했다",
        usage: null,
        nextSession: null,
      };
    }
    const t = await serveTest(owner, {
      runtime: quietCreation({
        ...fakeDeclarations(),
        execute: stubbornExecute,
      }),
    });
    const { createOrganization, say, runsOf, control, eventsOf } = helpers(t);
    const org = await createOrganization("늦은 결과");
    await say(org.id, "일해 주세요");
    await owner.wait(held.arrived, "CONTROL_RUN_HELD");

    answered(await control(org.id, "pause"), 200, organizationSchema);
    held.open();
    await t.drain();
    expect(late).toEqual([
      {
        method: "GET",
        status: 401,
        body: { error: { code: "invalid_token" } },
      },
      {
        method: "POST",
        status: 401,
        body: { error: { code: "invalid_token" } },
      },
    ]);
    expect(await runsOf(org.id)).toEqual([
      expect.objectContaining({
        status: "cancelled",
        cancelReason: "organization_paused",
      }),
    ]);
    const conversation = await chatMessages(t, org.id);
    expect(conversation.map((m) => m.author)).toEqual(["owner"]);
    const finished = (await eventsOf(org.id)).filter(
      (e): e is Extract<Event, { type: "run.finished" }> =>
        e.type === "run.finished"
    );
    // 생성 깨우기를 받은 실행 시도는 맥락만 읽고 끝났다.
    expect(finished.map((e) => e.payload.stopReason)).toEqual([
      "completed",
      "cancelled",
    ]);
  });
});

describe("decisions while paused", () => {
  it("resumes the organization when the owner decides the initial approval, and refuses it once stopped", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { createOrganization, get, control, organization, eventsOf } =
      helpers(t);
    const org = await createOrganization("멈춘 채 승인");
    agents.queue(org.lead.id, leadReplyScript);
    const [approval] = await get(
      `/api/organizations/${org.id}/approvals`,
      approvalSummaryListSchema
    );
    answered(await control(org.id, "pause"), 200, organizationSchema);

    answered(
      await t.request(
        "POST",
        `/api/organizations/${org.id}/approvals/${approval!.id}/decision`,
        { decision: "approve" }
      ),
      200,
      approvalSchema
    );
    expect(await organization(org.id)).toMatchObject({
      stage: "researching",
      pausedFrom: null,
    });
    // 재개가 결정 바로 앞에 남는다. 그 뒤에는 깨운 Lead의 실행 시도 Event가 이어질 수 있다.
    const events = await eventsOf(org.id);
    const resumedAt = events.findIndex(
      (e) => e.type === "organization.resumed"
    );
    expect(events.slice(resumedAt, resumedAt + 2)).toMatchObject([
      {
        type: "organization.resumed",
        payload: { stage: "awaiting_approval" },
      },
      { type: "approval.decided", payload: { stage: "researching" } },
    ]);
    await t.drain();
    expect(agents.of(org.lead.id).at(-1)!.request.wakeReasons).toMatchObject([
      { kind: "approval_decision", decision: "approve" },
    ]);

    const stopping = await createOrganization("중단 뒤 승인");
    const [pending] = await get(
      `/api/organizations/${stopping.id}/approvals`,
      approvalSummaryListSchema
    );
    answered(await control(stopping.id, "stop"), 200, organizationSchema);
    const refused = await t.request(
      "POST",
      `/api/organizations/${stopping.id}/approvals/${pending!.id}/decision`,
      { decision: "approve" }
    );
    expect({ status: refused.status, body: refused.body }).toEqual({
      status: 409,
      body: { error: { code: "organization_closed" } },
    });
    expect(
      (
        await get(
          `/api/organizations/${stopping.id}/approvals/${pending!.id}`,
          approvalSchema
        )
      ).status
    ).toBe("pending");
    const inbox = await get("/api/inbox", inboxSchema);
    expect(
      inbox.filter((item) => item.organizationName === "중단 뒤 승인")
    ).toEqual([]);
  });

  it("hides a completed organization's pending initial approval from the Inbox, as the dashboard and the decision refusal already do", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { createOrganization, get } = helpers(t);
    const org = await createOrganization("최종 완료 뒤 승인");
    const [approval] = await get(
      `/api/organizations/${org.id}/approvals`,
      approvalSummaryListSchema
    );
    // 양성 대조: 단계를 바꾸기 전에는 그 조직의 승인 요청이 Inbox에 나온다.
    const before = await get("/api/inbox", inboxSchema);
    expect(
      before.filter(
        (item) =>
          item.organizationName === "최종 완료 뒤 승인" &&
          item.kind === "approval"
      )
    ).toHaveLength(1);

    // 실제 흐름에서는 생기지 않는 상태다(최종 완료는 결과 검토에서만 오고 그때 초기 연구 승인은 이미 결정됨).
    await owner.step("CONTROL_STATE_WRITE", () =>
      setOrganizationStage(t.db, org.id, "completed")
    );

    const refused = await t.request(
      "POST",
      `/api/organizations/${org.id}/approvals/${approval!.id}/decision`,
      { decision: "approve" }
    );
    expect({ status: refused.status, body: refused.body }).toEqual({
      status: 409,
      body: { error: { code: "organization_closed" } },
    });

    const overview = await get("/api/overview", overviewSchema);
    expect(
      overview.organizations.find((o) => o.organizationId === org.id)!
        .pendingDecisions
    ).toEqual([]);

    const inbox = await get("/api/inbox", inboxSchema);
    expect(
      inbox.filter((item) => item.organizationName === "최종 완료 뒤 승인")
    ).toEqual([]);
  });
});
