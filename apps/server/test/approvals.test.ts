import fs from "node:fs";
import path from "node:path";
import { leadOf } from "./scenarios.ts";
import {
  agentInstructionsSchema,
  approvalSchema,
  approvalSummaryListSchema,
  eventListSchema,
  fakeChannelMessageSchema,
  flowTemplateCopySchema,
  inboxSchema,
  needsAttention,
  organizationDetailSchema,
  runDetailSchema,
  runSummaryListSchema,
  type RequestInitialApprovalInput,
  type RunRequest,
  agentDetailSchema,
  conversationMessageSchema,
  organizationSchema,
} from "@babojubot/contracts";
import { ofKind, only, present, answered } from "@babojubot/contracts/testing";
import {
  createScriptedRuntime,
  leadReplyScript,
  type Script,
  type ScriptState,
} from "@babojubot/runtime";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { insertLegacyOrganization, queuedOn } from "@babojubot/db/testing";
import { testFolders } from "@babojubot/process/testing";
import { allOwned, serveTest, type ServedTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 예전 조직 fixture를 DB에 쓰기까지. */
    APPROVALS_STATE_WRITE: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

const harnessDir = path.resolve(import.meta.dirname, "../../../harness");
const library = (file: string) =>
  fs.readFileSync(path.join(harnessDir, file), "utf8");

const goal = {
  goal: "음성 인식 오류율을 절반으로 줄인다",
  completionCriteria: "공개 평가셋 WER 10% 이하",
};
const proposal: RequestInitialApprovalInput = {
  plan: "# 계획\n오류 유형을 분류하고 가설별로 검증한다.",
  // 환경 점검 결과는 기존 환경 명세 칸에 함께 담는다. 확인됨·없음·확인 불가를 모두 담은 fixture다.
  environment: [
    "# 연구 환경",
    "로컬 GPU 1장, 공개 평가셋",
    "",
    "## 환경 점검 결과",
    "| 항목 | 요구사항 | 결과 | 확인한 환경 | 확인 방법·근거 | 후속 조치 |",
    "| --- | --- | --- | --- | --- | --- |",
    "| python3 | 3.10 이상 | 확인됨 | Lead 실행 환경 | `python3 --version` → Python 3.12.3 | - |",
    "| torch | 설치됨 | 없음 | Lead 실행 환경 | `find_spec('torch')` 결과 없음(불러오지 않음) | 승인 후 작업자가 설치 |",
    "| GPU | CUDA GPU 1장 | 확인 불가 | Lead 실행 환경 | `nvidia-smi` 명령 없음 | 사용자가 GPU 준비 |",
    "| 작업자 실행 환경 | 위 항목 전체 | 확인 불가 | 작업자 실행 환경 | Lead가 접근할 수 없음 | 첫 작업에서 작업자가 확인 |",
    "",
    "## 승인 후 구성할 일",
    "- 작업자가 개인 가상환경에 torch 설치",
    "",
    "## 사용자만 준비할 일",
    "- GPU 제공 여부 확인",
  ].join("\n"),
  team: [{ role: "researcher", count: 2 }],
  template: "basic-research",
};

/** 생성으로 깨어난 Lead가 사용자의 목표로 곧바로 초기 연구 승인을 요청하는 시나리오. */
const proposeScript: Script = {
  steps: [
    { do: "call", tool: "request_initial_approval", input: () => proposal },
  ],
};

/**
 * Lead 실행 시도마다 앞에서부터 시나리오를 하나씩 쓰고, 다 쓰면 기본 답장 시나리오를 쓰는 가짜 프로바이더.
 * 받은 요청과 시나리오 상태를 기록한다.
 */
function leadRuns(...scripts: Script[]) {
  const requests: RunRequest[] = [];
  const states: ScriptState[] = [];
  const queue = [...scripts];
  const keep = (script: Script): Script => ({
    ...script,
    summary: (state) => {
      states.push(state);
      return script.summary?.(state) ?? "끝";
    },
  });
  const inner = createScriptedRuntime({
    select: () => keep(queue.shift() ?? leadReplyScript),
  });
  return {
    requests,
    states,
    runtime: {
      ...inner,
      execute: (
        request: RunRequest,
        control: Parameters<typeof inner.execute>[1]
      ) => {
        requests.push(request);
        return inner.execute(request, control);
      },
    },
  };
}

function helpers(t: ServedTest) {
  /**
   * 사용자가 목표와 완료 기준(`null`이면 비움)을 적어 만든 조직. 생성으로 깨어난 Lead의 실행 시도(`leadRuns`의 다음 시나리오)가
   * 끝날 때까지 기다린다.
   */
  async function createOrganization(
    name: string,
    completionCriteria: string | null = goal.completionCriteria
  ) {
    const res = await t.request("POST", "/api/organizations", {
      name,
      goal: goal.goal,
      ...(completionCriteria === null ? {} : { completionCriteria }),
    });
    const org = answered(res, 201, organizationDetailSchema);
    await t.drain();
    return { ...org, lead: leadOf(org) };
  }
  const get = async <S extends z.ZodType>(url: string, schema: S) =>
    answered(await t.request("GET", url), 200, schema);
  const organization = (orgId: string) =>
    get(`/api/organizations/${orgId}`, organizationDetailSchema);
  const approvals = (orgId: string) =>
    get(`/api/organizations/${orgId}/approvals`, approvalSummaryListSchema);
  const approval = (orgId: string, approvalId: string) =>
    get(`/api/organizations/${orgId}/approvals/${approvalId}`, approvalSchema);
  const instructions = (orgId: string, agentId: string) =>
    get(
      `/api/organizations/${orgId}/agents/${agentId}/instructions`,
      agentInstructionsSchema
    );
  const events = (orgId: string) =>
    get(`/api/organizations/${orgId}/events`, eventListSchema);
  const decide = (
    orgId: string,
    approvalId: string,
    body: Record<string, unknown>
  ) =>
    t.request(
      "POST",
      `/api/organizations/${orgId}/approvals/${approvalId}/decision`,
      body
    );
  const say = async (orgId: string, body: string) => {
    const res = await t.request(
      "POST",
      `/api/organizations/${orgId}/messages`,
      {
        body,
      }
    );
    answered(res, 201, conversationMessageSchema);
  };

  async function awaitingApproval(name: string) {
    const org = await createOrganization(name);
    const pending = only(await approvals(org.id), "the initial approval");
    expect(pending).toMatchObject({ status: "pending" });
    return { org, approvalId: pending.id };
  }

  return {
    createOrganization,
    get,
    organization,
    approvals,
    approval,
    instructions,
    events,
    decide,
    say,
    awaitingApproval,
  };
}

describe("goal and initial research approval", () => {
  it("approving starts research with the proposed workers, their own library copies, the organization's template copy and a woken Lead", async () => {
    const lead = leadRuns(proposeScript);
    const t = await serveTest(owner, { runtime: lead.runtime });
    const {
      createOrganization,
      organization,
      approvals,
      approval,
      get,
      decide,
      instructions,
      events,
    } = helpers(t);
    const org = await createOrganization("승인 조직");

    expect(lead.requests[0]?.wakeReasons).toEqual([
      expect.objectContaining({ kind: "organization_created" }),
    ]);
    expect(lead.requests[0]?.context.organization).toMatchObject({
      stage: "planning",
      ...goal,
    });
    expect(await organization(org.id)).toMatchObject({
      stage: "awaiting_approval",
      ...goal,
    });
    const summary = only(await approvals(org.id), "the initial approval");
    const requested = ofKind(
      await approval(org.id, summary.id),
      "initial_research",
      "the requested approval"
    );
    expect(requested).toMatchObject({
      kind: "initial_research",
      status: "pending",
      requestedByAgentId: org.lead.id,
      previousApprovalId: null,
      decisionNote: null,
      proposal: {
        ...goal,
        plan: proposal.plan,
        environment: proposal.environment,
        template: {
          name: "basic-research",
          source: "templates/basic-research/template.json",
        },
      },
    });
    expect(requested.proposal.team).toEqual([
      expect.objectContaining({
        role: "researcher",
        label: "연구원",
        count: 2,
      }),
    ]);
    expect(
      (await get("/api/inbox", inboxSchema)).map(
        (i) => i.kind === "approval" && i.approval.id
      )
    ).toEqual([summary.id]);

    const res = await decide(org.id, summary.id, { decision: "approve" });
    expect(answered(res, 200, approvalSchema)).toMatchObject({
      status: "approved",
      decidedAt: expect.any(String),
    });
    await t.drain();

    const after = await organization(org.id);
    expect(after.stage).toBe("researching");
    const workers = after.agents.filter((a) => a.role === "worker");
    expect(workers.map((w) => w.name)).toEqual(["연구원 1", "연구원 2"]);

    const libraryFiles = [
      ["AGENTS.md", "roles/researcher/AGENTS.md", "role"],
      ["SOUL.md", "roles/researcher/SOUL.md", "soul"],
      [
        "skills/record-research-node/SKILL.md",
        "skills/record-research-node/SKILL.md",
        "skill",
      ],
    ] as const;
    const installed = await allOwned(
      workers.map(async (worker) => ({
        worker,
        own: await instructions(org.id, worker.id),
      }))
    );
    for (const { worker, own } of installed) {
      expect(own.copies.map((c) => [c.path, c.source, c.kind])).toEqual(
        libraryFiles
      );
      for (const copy of own.copies) {
        expect(copy.agentId).toBe(worker.id);
        expect(copy.content).toBe(library(copy.source));
      }
    }
    // 같은 Role의 두 작업자는 같은 내용의 서로 다른 사본을 가진다.
    const ids = installed.flatMap(({ own }) => own.copies.map((c) => c.id));
    expect(new Set(ids).size).toBe(6);
    const versions = installed.map(({ own }) => own.bundleVersion);
    expect(versions).toEqual([expect.stringMatching(/^sha256:/), versions[0]]);

    const template = await get(
      `/api/organizations/${org.id}/flow-template`,
      flowTemplateCopySchema
    );
    expect(template).toMatchObject({
      organizationId: org.id,
      approvalId: summary.id,
      name: "basic-research",
      ...JSON.parse(library("templates/basic-research/template.json")),
    });

    const decisionRun = present(
      lead.requests.at(-1),
      "the run after the decision"
    );
    expect(decisionRun.identity.agentId).toBe(org.lead.id);
    expect(decisionRun.wakeReasons).toEqual([
      expect.objectContaining({
        kind: "approval_decision",
        approvalId: summary.id,
        decision: "approve",
        note: null,
      }),
    ]);
    expect(decisionRun.context.organization).toMatchObject({
      stage: "researching",
      ...goal,
    });

    const decided = (await events(org.id)).filter(
      (e) => e.type === "approval.decided"
    );
    expect(decided).toEqual([
      expect.objectContaining({
        organizationId: org.id,
        payload: {
          approvalId: summary.id,
          kind: "initial_research",
          by: "owner",
          decision: "approve",
          note: null,
          stage: "researching",
          createdAgentIds: workers.map((w) => w.id),
          wokenAgentId: org.lead.id,
        },
      }),
    ]);
    const [kept] = await get("/api/inbox", inboxSchema);
    expect(kept).toMatchObject({
      kind: "approval",
      read: true,
      archived: false,
      approval: { id: summary.id, status: "approved" },
    });
    expect(needsAttention(present(kept, "the item in the inbox"))).toBe(false);
  });

  it("gives a new organization's Lead its own Role, Soul and Skill copies from the library and runs it with that bundle", async () => {
    const lead = leadRuns();
    const t = await serveTest(owner, { runtime: lead.runtime });
    const { createOrganization, instructions, get, say } = helpers(t);
    const a = await createOrganization("Lead 사본 A");
    const b = await createOrganization("Lead 사본 B");

    const own = await instructions(a.id, a.lead.id);
    expect(own.copies.map((c) => [c.path, c.source, c.kind])).toEqual([
      ["AGENTS.md", "roles/lead/AGENTS.md", "role"],
      ["SOUL.md", "roles/lead/SOUL.md", "soul"],
      [
        "skills/check-research-environment/SKILL.md",
        "skills/check-research-environment/SKILL.md",
        "skill",
      ],
    ]);
    for (const copy of own.copies)
      expect(copy.content).toBe(library(copy.source));
    const other = await instructions(b.id, b.lead.id);
    expect(other.copies.map((c) => c.path)).toEqual(
      own.copies.map((c) => c.path)
    );
    const ownIds = new Set(own.copies.map((c) => c.id));
    expect(other.copies.filter((c) => ownIds.has(c.id))).toEqual([]);

    expect(
      await get(
        `/api/organizations/${a.id}/agents/${a.lead.id}`,
        agentDetailSchema
      )
    ).toMatchObject({ instructionsBundleVersion: own.bundleVersion });
    await say(a.id, "안녕");
    await t.drain();
    expect(lead.requests[0]).toMatchObject({
      instructionsBundleVersion: own.bundleVersion,
      instructions: own.copies.map((copy) => ({
        path: copy.path,
        content: copy.content,
      })),
    });
    const crossLead = await t.request(
      "GET",
      `/api/organizations/${a.id}/agents/${b.lead.id}/instructions`
    );
    expect({ status: crossLead.status, body: crossLead.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
  });

  it("refuses re-recording the goal, task creation and worker addition while planning, records each refusal and changes nothing", async () => {
    const lead = leadRuns({
      steps: [
        {
          do: "call",
          tool: "record_goal",
          input: () => ({
            goal: "다른 목표",
            completionCriteria: "다른 기준",
          }),
          allowRefusal: true,
        },
        {
          do: "call",
          tool: "create_task",
          input: () => ({
            title: "x",
            assigneeAgentId: crypto.randomUUID(),
          }),
          allowRefusal: true,
        },
        {
          do: "call",
          tool: "add_worker",
          input: () => ({ role: "researcher" }),
          allowRefusal: true,
        },
      ],
    });
    const t = await serveTest(owner, { runtime: lead.runtime });
    const { createOrganization, organization, get } = helpers(t);
    const org = await createOrganization("계획 조직");

    expect(lead.states[0]?.calls).toEqual([
      { tool: "record_goal", ok: false, status: 409, code: "stage_closed" },
      { tool: "create_task", ok: false, status: 409, code: "stage_closed" },
      { tool: "add_worker", ok: false, status: 409, code: "stage_closed" },
    ]);
    const after = await organization(org.id);
    expect(after).toMatchObject({ stage: "planning", ...goal });
    expect(after.agents).toHaveLength(1);
    const run = only(
      await get(`/api/organizations/${org.id}/runs`, runSummaryListSchema),
      "the run of the creation"
    );
    expect(run.status).toBe("completed");
    const refusals = (
      await get(`/api/organizations/${org.id}/runs/${run.id}`, runDetailSchema)
    ).transcript.filter((e) => e.type === "tool.refused");
    expect(refusals.map((e) => e.payload)).toEqual([
      {
        runId: run.id,
        agentId: org.lead.id,
        tool: "record_goal",
        stage: "planning",
        reason: "stage",
      },
      {
        runId: run.id,
        agentId: org.lead.id,
        tool: "create_task",
        stage: "planning",
        reason: "stage",
      },
      {
        runId: run.id,
        agentId: org.lead.id,
        tool: "add_worker",
        stage: "planning",
        reason: "stage",
      },
    ]);
  });

  it("refuses an initial request without proposed criteria when the owner left them empty, and fixes the Lead's proposal as the criteria on approval", async () => {
    const lead = leadRuns({
      steps: [
        {
          do: "call",
          tool: "request_initial_approval",
          input: () => proposal,
          allowRefusal: true,
        },
        {
          do: "call",
          tool: "request_initial_approval",
          input: () => ({
            ...proposal,
            completionCriteria: "Lead가 제안한 기준",
          }),
        },
      ],
    });
    const t = await serveTest(owner, { runtime: lead.runtime });
    const {
      createOrganization,
      organization,
      approvals,
      approval,
      decide,
      events,
    } = helpers(t);
    const org = await createOrganization("기준 제안 조직", null);

    expect(lead.states[0]?.calls[0]).toEqual({
      tool: "request_initial_approval",
      ok: false,
      status: 422,
      code: "completion_criteria_required",
    });
    expect(await organization(org.id)).toMatchObject({
      stage: "awaiting_approval",
      goal: goal.goal,
      completionCriteria: null,
    });
    const summary = only(await approvals(org.id), "the initial approval");
    expect(await approval(org.id, summary.id)).toMatchObject({
      proposal: {
        goal: goal.goal,
        completionCriteria: "Lead가 제안한 기준",
        completionCriteriaProposed: true,
      },
    });

    answered(
      await decide(org.id, summary.id, { decision: "approve" }),
      200,
      approvalSchema
    );
    await t.drain();
    expect(await organization(org.id)).toMatchObject({
      stage: "researching",
      completionCriteria: "Lead가 제안한 기준",
    });
    expect(
      (await events(org.id)).find((e) => e.type === "approval.decided")?.payload
    ).toMatchObject({
      decision: "approve",
      completionCriteria: "Lead가 제안한 기준",
    });
    expect(lead.requests.at(-1)?.context.organization).toMatchObject({
      completionCriteria: "Lead가 제안한 기준",
    });
  });

  it("does not let the Lead replace the owner's criteria through the initial request", async () => {
    const lead = leadRuns({
      steps: [
        {
          do: "call",
          tool: "request_initial_approval",
          input: () => ({ ...proposal, completionCriteria: "Lead 기준" }),
          allowRefusal: true,
        },
      ],
    });
    const t = await serveTest(owner, { runtime: lead.runtime });
    const { createOrganization, organization, approvals } = helpers(t);
    const org = await createOrganization("사용자 기준 조직");

    expect(lead.states[0]?.calls).toEqual([
      {
        tool: "request_initial_approval",
        ok: false,
        status: 409,
        code: "completion_criteria_set",
      },
    ]);
    expect(await organization(org.id)).toMatchObject({
      stage: "planning",
      ...goal,
    });
    expect(await approvals(org.id)).toEqual([]);
  });

  it.each([
    ["reject", "방향이 다릅니다"],
    ["request_changes", "기준을 숫자로 적어 주세요"],
  ] as const)(
    "%s of a request with proposed criteria leaves the criteria unset, and the resubmission must propose them again",
    async (decision, note) => {
      const proposing = (criteria: string): Script => ({
        steps: [
          {
            do: "call",
            tool: "request_initial_approval",
            input: () => ({ ...proposal, completionCriteria: criteria }),
          },
        ],
      });
      const lead = leadRuns(proposing("첫 제안"), {
        steps: [
          {
            do: "call",
            tool: "request_initial_approval",
            input: () => proposal,
            allowRefusal: true,
          },
          {
            do: "call",
            tool: "request_initial_approval",
            input: () => ({ ...proposal, completionCriteria: "고친 제안" }),
          },
        ],
      });
      const t = await serveTest(owner, { runtime: lead.runtime });
      const { createOrganization, organization, approvals, decide, approval } =
        helpers(t);
      const org = await createOrganization("기준 재제안 조직", null);
      const first = only(await approvals(org.id), "the initial approval");

      answered(
        await decide(org.id, first.id, { decision, note }),
        200,
        approvalSchema
      );
      await t.drain();

      expect(lead.requests.at(-1)?.wakeReasons).toEqual([
        expect.objectContaining({ kind: "approval_decision", decision, note }),
      ]);
      expect(lead.states.at(-1)?.calls[0]).toEqual({
        tool: "request_initial_approval",
        ok: false,
        status: 422,
        code: "completion_criteria_required",
      });
      expect(await organization(org.id)).toMatchObject({
        stage: "awaiting_approval",
        completionCriteria: null,
      });
      const [resubmitted] = await approvals(org.id);
      expect(
        await approval(org.id, present(resubmitted, "the second request").id)
      ).toMatchObject({
        previousApprovalId: first.id,
        proposal: {
          completionCriteria: "고친 제안",
          completionCriteriaProposed: true,
        },
      });
    }
  );

  it("keeps the goal recording path for an organization created before goals were set at creation", async () => {
    const lead = leadRuns({
      steps: [
        { do: "call", tool: "record_goal", input: () => goal },
        {
          do: "call",
          tool: "request_initial_approval",
          input: () => proposal,
        },
        {
          do: "call",
          tool: "record_goal",
          input: () => ({
            goal: "다른 목표",
            completionCriteria: "다른 기준",
          }),
          allowRefusal: true,
        },
      ],
    });
    const t = await serveTest(owner, { runtime: lead.runtime });
    const { organization, say, approvals, approval } = helpers(t);
    const legacy = await owner.step("APPROVALS_STATE_WRITE", () =>
      insertLegacyOrganization(t.db, "예전 조직")
    );
    expect(await organization(legacy.id)).toMatchObject({
      stage: "goal_setting",
      goal: null,
      completionCriteria: null,
    });

    await say(legacy.id, "목표를 정했어요");
    await t.drain();

    expect(lead.states[0]?.calls.map((c) => [c.tool, c.ok])).toEqual([
      ["record_goal", true],
      ["request_initial_approval", true],
      ["record_goal", false],
    ]);
    expect(await organization(legacy.id)).toMatchObject({
      stage: "awaiting_approval",
      ...goal,
    });
    const summary = only(await approvals(legacy.id), "the initial approval");
    const requested = await approval(legacy.id, summary.id);
    expect(requested.proposal).toMatchObject(goal);
    expect(requested.proposal).not.toHaveProperty("completionCriteriaProposed");
  });

  it.each([
    ["reject", "rejected", "방향이 다릅니다"],
    ["request_changes", "changes_requested", "연구원을 한 명으로 줄여 주세요"],
  ] as const)(
    "%s returns the organization to planning and wakes the Lead with the reason, creating no team",
    async (decision, status, note) => {
      const lead = leadRuns(proposeScript, leadReplyScript, {
        steps: [
          {
            do: "call",
            tool: "request_initial_approval",
            input: () => ({
              ...proposal,
              team: [{ role: "researcher", count: 1 }],
            }),
          },
        ],
      });
      const t = await serveTest(owner, { runtime: lead.runtime });
      const {
        awaitingApproval,
        decide,
        organization,
        events,
        say,
        approvals,
        approval,
      } = helpers(t);
      const { org, approvalId } = await awaitingApproval("재계획 조직");

      answered(
        await decide(org.id, approvalId, { decision, note }),
        200,
        approvalSchema
      );
      await t.drain();

      const after = await organization(org.id);
      expect(after.stage).toBe("planning");
      expect(after.agents).toHaveLength(1);
      const rejectedTemplate = await t.request(
        "GET",
        `/api/organizations/${org.id}/flow-template`
      );
      expect({
        status: rejectedTemplate.status,
        body: rejectedTemplate.body,
      }).toEqual({
        status: 404,
        body: { error: { code: "not_found" } },
      });
      expect(lead.requests.at(-1)?.wakeReasons).toEqual([
        expect.objectContaining({
          kind: "approval_decision",
          approvalId,
          decision,
          note,
        }),
      ]);
      expect(
        (await events(org.id)).find((e) => e.type === "approval.decided")
          ?.payload
      ).toMatchObject({
        decision,
        note,
        stage: "planning",
        createdAgentIds: [],
      });

      await say(org.id, "다시 제출해 주세요");
      await t.drain();
      const [resubmitted, previous] = await approvals(org.id);
      expect(resubmitted).toMatchObject({
        status: "pending",
        previousApprovalId: approvalId,
      });
      expect(await approval(org.id, approvalId)).toMatchObject({
        status,
        decisionNote: note,
        proposal: { team: [expect.objectContaining({ count: 2 })] },
      });
      expect(previous?.id).toBe(approvalId);
      expect((await organization(org.id)).stage).toBe("awaiting_approval");
    }
  );

  it("refuses to decide a request twice, applying one of several concurrent decisions once", async () => {
    const t = await serveTest(owner, {
      runtime: leadRuns(proposeScript).runtime,
    });
    const { awaitingApproval, decide, approval, events, organization } =
      helpers(t);
    const { org, approvalId } = await awaitingApproval("한 번만 결정");

    const results = await queuedOn(owner, t.db, { organization: org.id }, [
      () => decide(org.id, approvalId, { decision: "approve" }),
      () => decide(org.id, approvalId, { decision: "reject", note: "아니오" }),
      () =>
        decide(org.id, approvalId, {
          decision: "request_changes",
          note: "수정",
        }),
      () => decide(org.id, approvalId, { decision: "approve" }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 409, 409, 409]);
    for (const r of results.slice(1))
      expect({ status: r.status, body: r.body }).toEqual({
        status: 409,
        body: { error: { code: "already_decided" } },
      });
    await t.drain();

    expect(answered(results[0], 200, approvalSchema).status).toBe("approved");
    expect(await approval(org.id, approvalId)).toMatchObject({
      status: "approved",
    });
    const decided = (await events(org.id)).filter(
      (e) => e.type === "approval.decided"
    );
    expect(decided).toHaveLength(1);
    const workers = (await organization(org.id)).agents.filter(
      (a) => a.role === "worker"
    );
    expect(workers).toHaveLength(2);

    const again = await decide(org.id, approvalId, {
      decision: "approve",
      note: "다시",
    });
    expect({ status: again.status, body: again.body }).toEqual({
      status: 409,
      body: { error: { code: "already_decided" } },
    });
  });

  it("applies one of concurrent dashboard and channel decisions once", async () => {
    const lead = leadRuns(proposeScript);
    const t = await serveTest(owner, { runtime: lead.runtime });
    const { awaitingApproval, decide, get, events, organization } = helpers(t);
    const { org, approvalId } = await awaitingApproval("두 길 동시 결정");
    await t.deliverNotifications();
    const message = present(
      (
        await get(
          "/api/channels/fake/messages",
          fakeChannelMessageSchema.array()
        )
      ).find((m) => m.kind === "approval_request" && m.sourceId === approvalId),
      "the approval request in the channel"
    );
    const reply = (body: Record<string, unknown>) =>
      t.request(
        "POST",
        `/api/channels/fake/messages/${message.id}/reply`,
        body
      );

    const results = await queuedOn(owner, t.db, { organization: org.id }, [
      () => decide(org.id, approvalId, { decision: "approve" }),
      () => reply({ decision: "reject", note: "아니오" }),
      () =>
        decide(org.id, approvalId, {
          decision: "request_changes",
          note: "수정",
        }),
      () => reply({ decision: "approve" }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 409, 409, 409]);
    for (const r of results.slice(1))
      expect({ status: r.status, body: r.body }).toEqual({
        status: 409,
        body: { error: { code: "already_decided" } },
      });
    await t.drain();

    expect(answered(results[0], 200, approvalSchema).status).toBe("approved");
    expect(
      (await events(org.id)).filter((e) => e.type === "approval.decided")
    ).toHaveLength(1);
    expect(
      (await organization(org.id)).agents.filter((a) => a.role === "worker")
    ).toHaveLength(2);
    expect(
      lead.requests
        .flatMap((r) => r.wakeReasons)
        .filter((r) => r.kind === "approval_decision")
    ).toHaveLength(1);
  });

  it.each(["dashboard", "channel"] as const)(
    "keeps the requested environment check record as sent after approving through the %s",
    async (via) => {
      const t = await serveTest(owner, {
        runtime: leadRuns(proposeScript).runtime,
      });
      const { awaitingApproval, approval, decide, get } = helpers(t);
      const { org, approvalId } = await awaitingApproval(`${via} 환경 명세`);
      const requested = await approval(org.id, approvalId);
      let res;
      if (via === "dashboard")
        res = await decide(org.id, approvalId, { decision: "approve" });
      else {
        await t.deliverNotifications();
        const message = present(
          (
            await get(
              "/api/channels/fake/messages",
              fakeChannelMessageSchema.array()
            )
          ).find(
            (m) => m.kind === "approval_request" && m.sourceId === approvalId
          ),
          "the approval request in the channel"
        );
        res = await t.request(
          "POST",
          `/api/channels/fake/messages/${message.id}/reply`,
          { decision: "approve" }
        );
      }
      answered(res, 200, approvalSchema);
      await t.drain();
      // 환경 점검 결과로 승인을 막지 않는다.
      const decided = await approval(org.id, approvalId);
      expect(decided.status).toBe("approved");
      expect(decided.proposal).toEqual(requested.proposal);
      expect(
        ofKind(decided, "initial_research", "the decided approval").proposal
          .environment
      ).toBe(proposal.environment);
    }
  );

  it("has no setting that skips the initial research approval: the request always waits for the owner", async () => {
    const lead = leadRuns(proposeScript, {
      steps: [
        {
          do: "call",
          tool: "create_task",
          input: () => ({
            title: "x",
            assigneeAgentId: crypto.randomUUID(),
          }),
          allowRefusal: true,
        },
      ],
    });
    const t = await serveTest(owner, { runtime: lead.runtime });
    const { awaitingApproval, organization, say } = helpers(t);
    const { org } = await awaitingApproval("승인 고정");
    const detail = answered(
      await t.request("GET", `/api/organizations/${org.id}`),
      200,
      organizationDetailSchema
    );
    const keysOf = (value: unknown) =>
      Object.keys(z.record(z.string(), z.unknown()).parse(value)).sort();
    expect(keysOf(detail)).toEqual([
      "agents",
      "approvalPolicy",
      "completionCriteria",
      "createdAt",
      "goal",
      "id",
      "name",
      "pausedFrom",
      "stage",
    ]);
    // 승인 정책의 항목은 선택 행동뿐이고, 초기 연구 승인을 끄는 항목은 없다(ADR-0003).
    expect(detail).toHaveProperty("approvalPolicy", {
      addWorker: false,
      publishToGitHub: false,
    });
    const unknownSetting = await t.request(
      "PUT",
      `/api/organizations/${org.id}/approval-policy`,
      {
        initialResearch: false,
      }
    );
    expect(unknownSetting).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
    const changed = await t.request(
      "PUT",
      `/api/organizations/${org.id}/approval-policy`,
      { addWorker: true }
    );
    expect(answered(changed, 200, organizationSchema).approvalPolicy).toEqual({
      addWorker: true,
      publishToGitHub: false,
    });
    // 승인 대기 중에도 작업 도구는 닫혀 있다.
    await say(org.id, "작업을 만들어 볼래?");
    await t.drain();
    expect(lead.states.at(-1)?.calls).toEqual([
      { tool: "create_task", ok: false, status: 409, code: "stage_closed" },
    ]);
    expect((await organization(org.id)).stage).toBe("awaiting_approval");
  });

  it("validates decisions and keeps approvals inside their organization", async () => {
    const t = await serveTest(owner, {
      runtime: leadRuns(proposeScript).runtime,
    });
    const {
      awaitingApproval,
      createOrganization,
      decide,
      approvals,
      approval,
    } = helpers(t);
    const { org, approvalId } = await awaitingApproval("결정 입력 조직");
    const other = await createOrganization("다른 조직");

    for (const body of [
      { decision: "reject" },
      { decision: "request_changes", note: "   " },
      { decision: "yes" },
      { decision: "approve", organizationId: other.id },
    ]) {
      const res = await decide(org.id, approvalId, body);
      expect(res, JSON.stringify(body)).toMatchObject({
        status: 422,
        body: { error: { code: "invalid_input" } },
      });
    }
    for (const [orgId, id] of [
      [other.id, approvalId],
      [org.id, crypto.randomUUID()],
      [org.id, "not-a-uuid"],
    ] as const) {
      expect(await decide(orgId, id, { decision: "approve" })).toEqual({
        status: 404,
        body: { error: { code: "not_found" } },
      });
      expect(
        await t.request("GET", `/api/organizations/${orgId}/approvals/${id}`)
      ).toEqual({
        status: 404,
        body: { error: { code: "not_found" } },
      });
    }
    expect(await approvals(other.id)).toEqual([]);
    expect((await approval(org.id, approvalId)).status).toBe("pending");
  });
});
