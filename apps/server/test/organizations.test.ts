import { leadOf } from "./scenarios.ts";
import {
  eventListSchema,
  eventStreamPath,
  organizationDetailSchema,
  organizationListSchema,
  runSummaryListSchema,
} from "@babojubot/contracts";
import { answered, refused } from "@babojubot/contracts/testing";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { on } from "node:events";
import net from "node:net";
import { acquireClosable } from "@babojubot/process/test-cleanup";
import { watchDiagnostics } from "@babojubot/process/test-support";
import { describe, expect, it } from "vitest";
import { EventStreamFailure, serveTest, type ServedTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 서버가 규약을 어긴 연결을 닫기까지. */
    ORGANIZATION_STREAM_CLOSED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

const goal = "음성 인식 오류율을 절반으로 줄인다";

function helpers(t: ServedTest) {
  const create = async (
    name: string,
    input: { goal?: string; completionCriteria?: string } = {}
  ) => {
    const res = await t.request("POST", "/api/organizations", {
      name,
      goal,
      ...input,
    });
    return answered(res, 201, organizationDetailSchema);
  };
  return { create };
}

describe("creating an organization", () => {
  it("starts in planning with the owner's goal and criteria and exactly one Research Lead", async () => {
    const t = await serveTest(owner);
    const { create } = helpers(t);
    const created = await create("  음성 인식 오류 분석 ", {
      goal: `  ${goal}\n`,
      completionCriteria: " 공개 평가셋 WER 10% 이하 ",
    });

    expect(created.stage).toBe("planning");
    // 생성으로 깨어난 Lead가 초기 연구 승인을 요청하면 승인 대기로 넘어간다. 사용자의 목표·기준은 그대로다.
    await t.drain();
    const res = await t.request("GET", `/api/organizations/${created.id}`);
    const org = answered(res, 200, organizationDetailSchema);
    expect(org).toMatchObject({
      id: created.id,
      name: "음성 인식 오류 분석",
      goal,
      completionCriteria: "공개 평가셋 WER 10% 이하",
    });
    expect(org.agents).toHaveLength(1);
    expect(org.agents[0]).toMatchObject({
      role: "lead",
      organizationId: created.id,
    });

    const list = await t.request("GET", "/api/organizations");
    answered(list, 200, organizationListSchema);
    expect(list.body).toContainEqual({
      id: org.id,
      name: org.name,
      stage: "awaiting_approval",
      goal,
      completionCriteria: "공개 평가셋 WER 10% 이하",
      approvalPolicy: { addWorker: false, publishToGitHub: false },
      pausedFrom: null,
      createdAt: org.createdAt,
    });
  });

  it("leaves the completion criteria unset when the owner leaves them empty", async () => {
    const t = await serveTest(owner);
    const { create } = helpers(t);
    for (const input of [{}, { completionCriteria: "   " }]) {
      const created = await create("기준 없는 조직", input);
      expect(created).toMatchObject({
        stage: "planning",
        goal,
        completionCriteria: null,
      });
    }
    await t.drain();
  });

  it("publishes an Event with the owner's goal and wakes the Lead, which drafts the initial research request", async () => {
    const t = await serveTest(owner);
    const { create } = helpers(t);
    const all = await t.subscribe({ kind: "all" });

    const org = await create("조직 이벤트");
    const lead = leadOf(org);

    const event = await all.next();
    expect(event).toMatchObject({
      organizationId: org.id,
      type: "organization.created",
      payload: {
        name: "조직 이벤트",
        stage: "planning",
        leadAgentId: lead.id,
        goal,
        completionCriteria: null,
        wokenAgentId: lead.id,
      },
    });
    await t.drain();
    const log = answered(
      await t.request("GET", `/api/organizations/${org.id}/events`),
      200,
      eventListSchema
    );
    expect(log[0]).toEqual(event);
    const started = log.find((e) => e.type === "run.started");
    expect(started).toMatchObject({ payload: { agentId: lead.id } });
    expect(log.map((e) => e.type)).toContain("approval.requested");
    const runs = answered(
      await t.request("GET", `/api/organizations/${org.id}/runs`),
      200,
      runSummaryListSchema
    );
    expect(runs).toHaveLength(1);
  });

  it("rejects input other than a name, a goal and completion criteria and writes nothing", async () => {
    const t = await serveTest(owner);
    const all = await t.subscribe({ kind: "all" });
    const organizations = async () =>
      answered(
        await t.request("GET", "/api/organizations"),
        200,
        organizationListSchema
      );
    const before = (await organizations()).length;

    for (const body of [
      { name: "   ", goal },
      { name: "x" },
      { name: "x", goal: "  " },
      { name: "x", goal, stage: "researching" },
      { name: "x", goal, id: crypto.randomUUID() },
      {},
    ]) {
      refused(
        await t.request("POST", "/api/organizations", body),
        422,
        "invalid_input"
      );
    }
    expect(await organizations()).toHaveLength(before);
    await all.expectNoEvents();
    const badJson = await t.request("POST", "/api/organizations", "{not json");
    expect({ status: badJson.status, body: badJson.body }).toEqual({
      status: 400,
      body: { error: { code: "invalid_json" } },
    });

    expect(await organizations()).toHaveLength(before);
    await all.expectNoEvents();
  });

  it("answers 404 for an unknown organization", async () => {
    const t = await serveTest(owner);
    const notFound = { status: 404, body: { error: { code: "not_found" } } };
    for (const path of [
      `/api/organizations/${crypto.randomUUID()}`,
      "/api/organizations/nope",
      `/api/organizations/${crypto.randomUUID()}/events`,
    ]) {
      const res = await t.request("GET", path);
      expect({ status: res.status, body: res.body }, path).toEqual(notFound);
    }
  });
});

describe("Event stream scopes", () => {
  it("delivers an organization's Events only to its own and the all-organizations subscribers", async () => {
    const t = await serveTest(owner);
    const { create } = helpers(t);
    const a = await create("조직 A");
    const b = await create("조직 B");
    // 생성으로 깨어난 Lead의 실행 시도가 남긴 Event가 아래 구독에 섞이지 않게 끝까지 기다린다.
    await t.drain();
    const all = await t.subscribe({ kind: "all" });
    const onlyA = await t.subscribe({
      kind: "organization",
      organizationId: a.id,
    });
    const onlyB = await t.subscribe({
      kind: "organization",
      organizationId: b.id,
    });

    const c = await create("조직 C");

    expect((await all.next()).organizationId).toBe(c.id);
    await t.drain();
    const { events } = await all.received();
    // 빈 목록에서도 every는 참이므로 C의 Event가 실제로 받아졌는지 길이를 먼저 확인한다.
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.organizationId === c.id)).toBe(true);
    await onlyA.expectNoEvents();
    await onlyB.expectNoEvents();
  });

  it("refuses to subscribe to an unknown organization", async () => {
    const t = await serveTest(owner);
    const notFound = failureOf(EventStreamFailure, {
      detail: { code: "UPGRADE_REFUSED", status: 404 },
    });
    await expect(
      t.subscribe({
        kind: "organization",
        organizationId: crypto.randomUUID(),
      })
    ).rejects.toEqual(notFound);
    await expect(
      t.subscribe({ kind: "organization", organizationId: "nope" })
    ).rejects.toEqual(notFound);
  });

  it("refuses browser connections from another origin", async () => {
    const t = await serveTest(owner);
    await expect(
      t.subscribe({ kind: "all" }, { origin: "http://evil.example" })
    ).rejects.toEqual(
      failureOf(EventStreamFailure, {
        detail: { code: "UPGRADE_REFUSED", status: 403 },
      })
    );
    // 같은 출처는 연결된다.
    await t.subscribe({ kind: "all" }, { origin: t.baseUrl });
  });

  /** 구독을 연 뒤의 바이트를 시험이 직접 정하는 연결. */
  async function rawSubscription(t: ServedTest) {
    const { hostname, port } = new URL(t.baseUrl);
    const socket = acquireClosable(
      owner,
      () => net.connect(Number(port), hostname),
      "a raw Event stream connection"
    );
    const ready = owner.observe(
      (async () => {
        let text = "";
        for await (const [chunk] of on(socket, "data", { close: ["close"] })) {
          text += String(chunk);
          if (text.includes('{"type":"ready"}')) return;
        }
        // 거절된 업그레이드는 HTTP 답을 남기고 닫힌다. 닫기 frame이 없는 끝의 번호는 1006이다.
        throw new EventStreamFailure({
          code: "CLOSED_BY_PEER",
          closeCode: 1006,
          reason: text.split("\r\n", 1).join(""),
        });
      })(),
      "the ready frame"
    );
    socket.write(
      [
        `GET ${eventStreamPath} HTTP/1.1`,
        "Host: localhost",
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${Buffer.alloc(16).toString("base64")}`,
        "\r\n",
      ].join("\r\n")
    );
    await owner.wait(ready, "EVENT_STREAM_READY");
    return socket;
  }

  it("names why a connection failed when its peer breaks the protocol", async () => {
    const t = await serveTest(owner);
    const log = watchDiagnostics(owner, "warn");
    const socket = await rawSubscription(t);
    const closed = owner.observe(socket, "close");
    // 클라이언트의 frame은 가려야(mask) 한다.
    socket.write(Buffer.from([0x81, 0x01, 0x61]));
    await owner.wait(closed, "ORGANIZATION_STREAM_CLOSED");
    expect(log.seen()).toEqual([
      {
        event: "event-stream.connection-failed",
        cause: "WS_ERR_EXPECTED_MASK",
      },
    ]);
  });

  it("stays quiet when a peer only drops its connection", async () => {
    const t = await serveTest(owner);
    const log = watchDiagnostics(owner, "warn");
    const socket = await rawSubscription(t);
    socket.resetAndDestroy();
    await t.stopServer();
    expect(log.seen()).toEqual([]);
  });
});
