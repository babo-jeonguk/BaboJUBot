import {
  eventListSchema,
  organizationDetailSchema,
} from "@babojubot/contracts";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import {
  EventStreamFailure,
  serveTest,
  serverTestMs,
  type ServedTest,
} from "./support.ts";

const owner = testFolders();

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
    expect(res.status).toBe(201);
    return organizationDetailSchema.parse(res.body);
  };
  return { create };
}

describe("creating an organization", () => {
  it(
    "starts in planning with the owner's goal and criteria and exactly one Research Lead",
    async () => {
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
      expect(res.status).toBe(200);
      const org = organizationDetailSchema.parse(res.body);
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
    },
    serverTestMs(4)
  );

  it(
    "leaves the completion criteria unset when the owner leaves them empty",
    async () => {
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
    },
    serverTestMs(3)
  );

  it(
    "publishes an Event with the owner's goal and wakes the Lead, which drafts the initial research request",
    async () => {
      const t = await serveTest(owner);
      const { create } = helpers(t);
      const all = await t.subscribe({ kind: "all" });

      const org = await create("조직 이벤트");
      const lead = org.agents[0]!;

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
      const log = eventListSchema.parse(
        (await t.request("GET", `/api/organizations/${org.id}/events`)).body
      );
      expect(log[0]).toEqual(event);
      const started = log.find((e) => e.type === "run.started");
      expect(started).toMatchObject({ payload: { agentId: lead.id } });
      expect(log.map((e) => e.type)).toContain("approval.requested");
      const runs = (await t.request("GET", `/api/organizations/${org.id}/runs`))
        .body as { wakeReasons?: unknown }[];
      expect(runs).toHaveLength(1);
    },
    serverTestMs(6)
  );

  it(
    "rejects input other than a name, a goal and completion criteria and writes nothing",
    async () => {
      const t = await serveTest(owner);
      const all = await t.subscribe({ kind: "all" });
      const before = (await t.request("GET", "/api/organizations")).body.length;

      for (const body of [
        { name: "   ", goal },
        { name: "x" },
        { name: "x", goal: "  " },
        { name: "x", goal, stage: "researching" },
        { name: "x", goal, id: crypto.randomUUID() },
        {},
      ]) {
        const res = await t.request("POST", "/api/organizations", body);
        expect(res.status, JSON.stringify(body)).toBe(422);
      }
      expect(
        (await t.request("POST", "/api/organizations", "{not json")).status
      ).toBe(400);

      expect((await t.request("GET", "/api/organizations")).body).toHaveLength(
        before
      );
      await all.expectNoEvents();
    },
    serverTestMs(11)
  );

  it(
    "answers 404 for an unknown organization",
    async () => {
      const t = await serveTest(owner);
      expect(
        (await t.request("GET", `/api/organizations/${crypto.randomUUID()}`))
          .status
      ).toBe(404);
      expect((await t.request("GET", "/api/organizations/nope")).status).toBe(
        404
      );
      expect(
        (
          await t.request(
            "GET",
            `/api/organizations/${crypto.randomUUID()}/events`
          )
        ).status
      ).toBe(404);
    },
    serverTestMs(3)
  );
});

describe("Event stream scopes", () => {
  it(
    "delivers an organization's Events only to its own and the all-organizations subscribers",
    async () => {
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
      expect(
        (await all.received()).events.every((e) => e.organizationId === c.id)
      ).toBe(true);
      await onlyA.expectNoEvents();
      await onlyB.expectNoEvents();
    },
    serverTestMs(12)
  );

  it(
    "refuses to subscribe to an unknown organization",
    async () => {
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
    },
    serverTestMs(2)
  );

  it(
    "refuses browser connections from another origin",
    async () => {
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
    },
    serverTestMs(2)
  );
});
