import {
  agentDetailSchema,
  organizationDetailSchema,
  runSummaryListSchema,
  conversationMessageSchema,
  organizationSchema,
} from "@babojubot/contracts";
import { answered } from "@babojubot/contracts/testing";
import { leadReplyScript } from "@babojubot/runtime";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";

import {
  chatMessages,
  goal,
  idle,
  quietCreation,
  reasons,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import { acquireServer, serveTest, type ServedTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 실행 시도가 시험의 붙잡기(gate)에 닿기까지. */
    HEARTBEAT_RUN_HELD: Record<string, never>;
    /** 시험이 DB에서 에이전트의 heartbeat를 직접 읽기까지. */
    HEARTBEAT_STATE_READ: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

const minutes = (n: number) => n * 60_000;

function clock(start = "2026-10-22T00:00:00.000Z") {
  let at = new Date(start).getTime();
  return {
    now: () => new Date(at),
    advance: (ms: number) => {
      at += ms;
    },
    iso: (offsetMs = 0) => new Date(at + offsetMs).toISOString(),
  };
}

const agentPath = (orgId: string, agentId: string) =>
  `/api/organizations/${orgId}/agents/${agentId}`;

function helpers(t: ServedTest) {
  /** 생성으로 깨어난 Lead의 실행 시도가 끝날 때까지 기다린다. */
  const createOrganization = async (name: string) => {
    const res = await t.request("POST", "/api/organizations", {
      name,
      ...goal,
    });
    const org = answered(res, 201, organizationDetailSchema);
    await t.drain();
    return { ...org, lead: org.agents.find((a) => a.role === "lead")! };
  };
  const agent = async (orgId: string, agentId: string) =>
    answered(
      await t.request("GET", agentPath(orgId, agentId)),
      200,
      agentDetailSchema
    );
  const setHeartbeat = (
    orgId: string,
    agentId: string,
    input: { enabled: boolean; intervalMinutes: number }
  ) => t.request("PUT", `${agentPath(orgId, agentId)}/heartbeat`, input);
  /** 최근 것부터이고, 생성 깨우기를 받은 첫 실행 시도는 뺀다. */
  const runs = async (orgId: string) =>
    answered(
      await t.request("GET", `/api/organizations/${orgId}/runs`),
      200,
      runSummaryListSchema
    ).slice(0, -1);
  const say = async (orgId: string, body: string) => {
    const res = await t.request(
      "POST",
      `/api/organizations/${orgId}/messages`,
      { body }
    );
    answered(res, 201, conversationMessageSchema);
  };
  return { createOrganization, agent, setHeartbeat, runs, say };
}

describe("heartbeat", () => {
  it("wakes the agent with a heartbeat once the interval passes and stops when turned off", async () => {
    const time = clock();
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, {
      runtime: agents.runtime,
      now: time.now,
    });
    const { createOrganization, agent, setHeartbeat, runs } = helpers(t);
    const org = await createOrganization("heartbeat 조직");

    // 새 에이전트는 꺼져 있고 간격은 하네스 Lead Role의 기본값이다.
    expect((await agent(org.id, org.lead.id)).heartbeat).toEqual({
      enabled: false,
      intervalMinutes: 60,
      roleDefaultMinutes: 60,
      nextAt: null,
    });
    const stream = await t.subscribe({
      kind: "organization",
      organizationId: org.id,
    });
    const on = await setHeartbeat(org.id, org.lead.id, {
      enabled: true,
      intervalMinutes: 30,
    });
    expect(answered(on, 200, agentDetailSchema).heartbeat).toEqual({
      enabled: true,
      intervalMinutes: 30,
      roleDefaultMinutes: 60,
      nextAt: time.iso(minutes(30)),
    });
    expect(await stream.next()).toMatchObject({
      type: "agent.heartbeat_changed",
      payload: {
        by: "owner",
        agentId: org.lead.id,
        enabled: true,
        intervalMinutes: 30,
      },
    });

    time.advance(minutes(30) - 1);
    await t.tickHeartbeats();
    await t.drain();
    expect(await runs(org.id)).toEqual([]);

    time.advance(1);
    await t.tickHeartbeats();
    await t.tickHeartbeats();
    await t.drain();
    const [run] = await runs(org.id);
    expect(run).toMatchObject({ status: "completed", wakeCount: 1 });
    expect(reasons(agents.of(org.lead.id))).toEqual([
      { kind: "heartbeat", wakeId: expect.any(String) },
    ]);
    // heartbeat만으로 깨어난 가짜 Lead는 사용자에게 답장하지 않는다.
    expect(await chatMessages(t, org.id)).toEqual([]);
    expect((await agent(org.id, org.lead.id)).heartbeat.nextAt).toBe(
      time.iso(minutes(30))
    );

    const off = await setHeartbeat(org.id, org.lead.id, {
      enabled: false,
      intervalMinutes: 30,
    });
    expect(answered(off, 200, agentDetailSchema).heartbeat).toMatchObject({
      enabled: false,
      nextAt: null,
    });
    time.advance(minutes(120));
    await t.tickHeartbeats();
    await t.drain();
    expect(await runs(org.id)).toHaveLength(1);
  });

  it("merges a heartbeat with other wakes waiting for the agent into one run", async () => {
    const time = clock();
    const gate = owner.gate();
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, {
      runtime: agents.runtime,
      now: time.now,
    });
    const { createOrganization, setHeartbeat, say, runs } = helpers(t);
    const org = await createOrganization("병합 조직");
    agents.queue(org.lead.id, {
      ...leadReplyScript,
      steps: [{ do: "hold", until: gate.wait }, ...leadReplyScript.steps],
    });
    answered(
      await setHeartbeat(org.id, org.lead.id, {
        enabled: true,
        intervalMinutes: 30,
      }),
      200,
      agentDetailSchema
    );
    await say(org.id, "첫 메시지");
    await owner.wait(gate.arrived, "HEARTBEAT_RUN_HELD");

    // 실행 중에 온 메시지와 지난 heartbeat는 다음 실행 시도 하나로 간다. 같은 heartbeat는 여러 번 확인해도 하나다.
    await say(org.id, "실행 중에 보낸 메시지");
    time.advance(minutes(30));
    await t.tickHeartbeats();
    time.advance(minutes(30));
    await t.tickHeartbeats();
    gate.open();
    await t.drain();

    expect((await runs(org.id)).map((r) => r.wakeCount)).toEqual([2, 1]);
    expect(
      agents
        .of(org.lead.id)
        .map((r) => r.request.wakeReasons.map((w) => w.kind))
    ).toEqual([["owner_message"], ["owner_message", "heartbeat"]]);
  });

  it("wakes once after the server was down for many intervals and keeps the schedule across a restart", async () => {
    const time = clock();
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, {
      runtime: agents.runtime,
      now: time.now,
    });
    const { createOrganization, setHeartbeat } = helpers(t);
    const org = await createOrganization("재시작 heartbeat");
    answered(
      await setHeartbeat(org.id, org.lead.id, {
        enabled: true,
        intervalMinutes: 10,
      }),
      200,
      agentDetailSchema
    );
    await t.stopServer();

    time.advance(minutes(55));
    const restarted = await owner.within(
      acquireServer(owner, {
        db: t.db,
        dataDir: t.dataDir,
        runtime: agents.runtime,
        now: time.now,
      }),
      "SERVER_START"
    );
    await restarted.tickHeartbeats();
    await restarted.tickHeartbeats();
    await restarted.drain();
    expect(reasons(agents.of(org.lead.id)).map((r) => r.kind)).toEqual([
      "heartbeat",
    ]);
    const { findAgentDetail } = await import("@babojubot/db");
    const detail = await owner.step("HEARTBEAT_STATE_READ", () =>
      findAgentDetail(t.db, org.id, org.lead.id)
    );
    expect(detail?.heartbeat.nextAt).toBe(time.iso(minutes(10)));
  });

  it("holds heartbeats while the agent or the organization is paused and wakes once after resuming", async () => {
    const time = clock();
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, {
      runtime: agents.runtime,
      now: time.now,
    });
    const { createOrganization, setHeartbeat, runs } = helpers(t);
    const org = await createOrganization("일시정지 heartbeat");
    answered(
      await setHeartbeat(org.id, org.lead.id, {
        enabled: true,
        intervalMinutes: 10,
      }),
      200,
      agentDetailSchema
    );
    const control = (path: string) =>
      t.request("POST", `/api/organizations/${org.id}/${path}`, {});

    answered(
      await control(`agents/${org.lead.id}/pause`),
      200,
      agentDetailSchema
    );
    time.advance(minutes(30));
    await t.tickHeartbeats();
    await t.drain();
    expect(await runs(org.id)).toEqual([]);
    answered(
      await control(`agents/${org.lead.id}/resume`),
      200,
      agentDetailSchema
    );
    answered(await control("pause"), 200, organizationSchema);
    await t.tickHeartbeats();
    await t.drain();
    expect(await runs(org.id)).toEqual([]);

    answered(await control("resume"), 200, organizationSchema);
    await t.tickHeartbeats();
    await t.drain();
    expect(reasons(agents.of(org.lead.id)).map((r) => r.kind)).toEqual([
      "heartbeat",
    ]);
  });

  it.each(["stopped", "completed"] as const)(
    "wakes nobody in a %s organization whose heartbeat is due",
    async (closed) => {
      const time = clock();
      const agents = scriptedAgents();
      const t = await serveTest(owner, {
        runtime: agents.runtime,
        now: time.now,
      });
      const { researching, complete } = serverHelpers(() => t);
      const { agent, setHeartbeat, runs } = helpers(t);
      const org = await researching(agents, "닫을 조직");
      const open = await researching(agents, "열린 조직");
      for (const { id, lead } of [org, open])
        answered(
          await setHeartbeat(id, lead.id, {
            enabled: true,
            intervalMinutes: 10,
          }),
          200,
          agentDetailSchema
        );
      switch (closed) {
        case "stopped":
          answered(
            await t.request("POST", `/api/organizations/${org.id}/stop`),
            200,
            organizationSchema
          );
          break;
        case "completed":
          await complete(agents, org);
      }
      await t.drain();
      const seen = async () => ({
        runs: await runs(org.id),
        heartbeat: (await agent(org.id, org.lead.id)).heartbeat,
      });
      const before = await seen();
      agents.queue(open.lead.id, idle);

      time.advance(minutes(30));
      await t.tickHeartbeats();
      await t.drain();
      expect(await seen()).toEqual(before);
      expect(
        agents
          .of(open.lead.id)
          .at(-1)!
          .request.wakeReasons.map((r) => r.kind)
      ).toEqual(["heartbeat"]);
    }
  );

  it("checks the input, the organization, and closed organizations", async () => {
    const t = await serveTest(owner, { runtime: quietCreation() });
    const { createOrganization, setHeartbeat } = helpers(t);
    const org = await createOrganization("설정 검사");
    const other = await createOrganization("다른 조직");
    for (const input of [
      { enabled: true, intervalMinutes: 0 },
      { enabled: true, intervalMinutes: 1.5 },
      { enabled: true },
      { enabled: true, intervalMinutes: 30, extra: 1 },
    ]) {
      const refused = await t.request(
        "PUT",
        `${agentPath(org.id, org.lead.id)}/heartbeat`,
        input
      );
      expect(refused).toMatchObject({
        status: 422,
        body: { error: { code: "invalid_input" } },
      });
    }
    const foreign = await setHeartbeat(org.id, other.lead.id, {
      enabled: true,
      intervalMinutes: 30,
    });
    expect({ status: foreign.status, body: foreign.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });

    // 값이 그대로인 변경은 아무것도 남기지 않는다.
    const stream = await t.subscribe({
      kind: "organization",
      organizationId: org.id,
    });
    answered(
      await setHeartbeat(org.id, org.lead.id, {
        enabled: false,
        intervalMinutes: 60,
      }),
      200,
      agentDetailSchema
    );
    await stream.expectNoEvents();
    await owner.end(stream);

    answered(
      await t.request("POST", `/api/organizations/${org.id}/stop`, {}),
      200,
      organizationSchema
    );
    const closed = await setHeartbeat(org.id, org.lead.id, {
      enabled: true,
      intervalMinutes: 30,
    });
    expect({ status: closed.status, body: closed.body }).toEqual({
      status: 409,
      body: { error: { code: "organization_closed" } },
    });
  });
});
