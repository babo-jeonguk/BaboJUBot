import {
  agentDetailSchema,
  agentNameMaxLength,
  defaultAgentAppearance,
  faceColors,
  organizationDetailSchema,
  type AgentAppearance,
  approvalSchema,
  approvalSummaryListSchema,
} from "@babojubot/contracts";
import { only, present, answered } from "@babojubot/contracts/testing";
import { leadReplyScript } from "@babojubot/runtime";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import {
  leadOf,
  calls,
  goal,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import { serveTest, type ServedTest } from "./support.ts";

const owner = testFolders({ tier: "process" });

const agentPath = (orgId: string, agentId: string) =>
  `/api/organizations/${orgId}/agents/${agentId}`;
function helpers(t: ServedTest) {
  const served = serverHelpers(() => t);
  return {
    ...served,
    patch: (orgId: string, agentId: string, body: unknown) =>
      t.request("PATCH", agentPath(orgId, agentId), body),
    organization: (orgId: string) =>
      served.get(`/api/organizations/${orgId}`, organizationDetailSchema),
  };
}

/** 입력 검사에 쓰는 올바른 얼굴. 바꿀 얼굴로는 쓰지 않는다(지금 얼굴과 같을 수 있다). */
const validFace: AgentAppearance = {
  color: "lilac",
  eyes: "sparkle",
  mouth: "grin",
  accessory: "glasses",
};

describe("agent profile", () => {
  it("renames an agent and changes its face, announces it and keeps it organization-scoped", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { say, researching, eventsOf, patch, organization } = helpers(t);
    const org = await researching(agents, "이름 조직");
    const other = await researching(agents, "다른 조직");
    const [worker] = org.workers;

    // 고르지 않은 에이전트는 ID에서 정한 기본 얼굴이다.
    const current = defaultAgentAppearance(worker.id);
    expect(
      (await organization(org.id)).agents.find((a) => a.id === worker.id)
        ?.appearance
    ).toEqual(current);
    // 바꿀 얼굴은 지금 얼굴과 반드시 다르다: 색을 지금과 다른 값으로 둔다. 기본 얼굴은 매번 새 ID에서 정해지므로
    // 고정 얼굴은 우연히 기본 얼굴과 같아 바뀐 것이 없게 될 수 있다.
    const chosen: AgentAppearance = {
      ...current,
      color: present(
        faceColors.find((color) => color !== current.color),
        "another face color"
      ),
    };

    const stream = await t.subscribe({
      kind: "organization",
      organizationId: org.id,
    });
    const renamed = await patch(org.id, worker.id, {
      name: "  통계 담당  ",
      appearance: chosen,
    });
    expect(answered(renamed, 200, agentDetailSchema)).toMatchObject({
      id: worker.id,
      name: "통계 담당",
      appearance: chosen,
    });
    expect(await stream.next()).toMatchObject({
      type: "agent.profile_changed",
      organizationId: org.id,
      payload: {
        by: "owner",
        agentId: worker.id,
        name: { from: worker.name, to: "통계 담당" },
        appearance: chosen,
      },
    });
    await owner.end(stream);

    // 저장된 이름·얼굴은 조직 상세에도 보이고, 다른 조직의 에이전트는 그대로다.
    const after = await organization(org.id);
    expect(after.agents.find((a) => a.id === worker.id)).toMatchObject({
      name: "통계 담당",
      appearance: chosen,
    });
    expect((await organization(other.id)).agents.map((a) => a.name)).toEqual([
      other.lead.name,
      ...other.workers.map((w) => w.name),
    ]);

    // 같은 값이면 아무것도 남기지 않는다.
    const before = (await eventsOf(org.id)).length;
    const same = await patch(org.id, worker.id, { name: "통계 담당" });
    answered(same, 200, agentDetailSchema);
    expect(await eventsOf(org.id)).toHaveLength(before);

    // 다음 실행 시도의 팀 맥락에는 바꾼 이름이 간다.
    agents.queue(org.lead.id, leadReplyScript);
    await say(org.id, "팀 상황은 어때요?");
    await t.drain();
    expect(
      agents
        .latest(org.lead.id)
        .request.context.team.find((m) => m.id === worker.id)?.name
    ).toBe("통계 담당");
  });

  it("answers 404 for an agent outside the organization and 409 for a name already in the team", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching, patch, organization } = helpers(t);
    const org = await researching(agents, "경계 조직");
    const other = await researching(agents, "남의 조직");
    const [worker] = org.workers;

    const outside = await patch(org.id, other.workers[0].id, {
      name: "가로채기",
    });
    expect({ status: outside.status, body: outside.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    const unknown = await patch(
      org.id,
      "00000000-0000-4000-8000-000000000000",
      { name: "없음" }
    );
    expect({ status: unknown.status, body: unknown.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    const malformed = await patch("not-a-uuid", worker.id, { name: "x" });
    expect({ status: malformed.status, body: malformed.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    expect(
      (await organization(other.id)).agents.find(
        (a) => a.id === other.workers[0].id
      )?.name
    ).toBe(other.workers[0].name);

    // 같은 조직의 다른 이름은 대소문자만 달라도 겹친다. 다른 조직의 이름은 상관없다.
    const taken = await patch(org.id, worker.id, {
      name: org.lead.name.toUpperCase(),
    });
    expect({ status: taken.status, body: taken.body }).toEqual({
      status: 409,
      body: { error: { code: "name_taken" } },
    });
    answered(
      await patch(org.id, worker.id, { name: other.workers[0].name }),
      200,
      agentDetailSchema
    );
  });

  it("names new workers apart from every agent in the organization, even after a rename", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { get, create, say, patch, organization } = helpers(t);
    const created = await create("이름 겹침 조직");
    const lead = leadOf(created);
    // 팀 승인 전에 Lead가 작업자 이름 모양을 가져도 새 팀은 그 이름을 피한다.
    answered(
      await patch(created.id, lead.id, { name: "연구원 1" }),
      200,
      agentDetailSchema
    );
    agents.queue(
      lead.id,
      calls(),
      calls({ tool: "add_worker", input: { role: "researcher" } })
    );
    const approval = only(
      await get(
        `/api/organizations/${created.id}/approvals`,
        approvalSummaryListSchema
      ),
      "the initial approval"
    );
    answered(
      await t.request(
        "POST",
        `/api/organizations/${created.id}/approvals/${approval.id}/decision`,
        { decision: "approve" }
      ),
      200,
      approvalSchema
    );
    await t.drain();
    expect((await organization(created.id)).agents.map((a) => a.name)).toEqual([
      "연구원 1",
      "연구원 2",
      "연구원 3",
    ]);

    // 작업자 이름을 Lead가 다음에 받을 번호로 바꿔 두어도 작업자 추가는 그 이름을 피한다.
    const [, second] = (await organization(created.id)).agents;
    answered(
      await patch(created.id, present(second, "the Worker of the team").id, {
        name: "연구원 4",
      }),
      200,
      agentDetailSchema
    );
    await say(created.id, "작업자를 하나 더 두세요");
    await t.drain();
    const names = (await organization(created.id)).agents.map((a) => a.name);
    expect(names).toEqual(["연구원 1", "연구원 4", "연구원 3", "연구원 5"]);
  });

  it("refuses invalid names and faces with 422", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { patch, organization } = helpers(t);
    const res = await t.request("POST", "/api/organizations", {
      name: "검증 조직",
      ...goal,
    });
    const org = answered(res, 201, organizationDetailSchema);
    const lead = leadOf(org);
    for (const body of [
      {},
      { name: "   " },
      { name: "가".repeat(agentNameMaxLength + 1) },
      { name: "두 줄\n이름" },
      { name: 3 },
      { appearance: { ...validFace, color: "neon" } },
      { appearance: { ...validFace, hat: "top" } },
      { name: "Lead", role: "worker" },
    ]) {
      const refused = await patch(org.id, lead.id, body);
      expect(refused, JSON.stringify(body)).toMatchObject({
        status: 422,
        body: { error: { code: "invalid_input" } },
      });
    }
    expect(leadOf(await organization(org.id)).name).toBe(lead.name);
    answered(
      await patch(org.id, lead.id, {
        name: "가".repeat(agentNameMaxLength),
      }),
      200,
      agentDetailSchema
    );
  });
});
