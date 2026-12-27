import fs from "node:fs";
import path from "node:path";
import {
  agentInstructionsSchema,
  approvalSchema,
  awaitsDecision,
  eventListSchema,
  inboxSchema,
  needsAttention,
  orgToolNames,
  orgTools,
  organizationDetailSchema,
  type ApprovalStatus,
  type RuntimeAdapter,
  type WakeReason,
  organizationSchema,
} from "@babojubot/contracts";
import assert from "node:assert/strict";
import { answered, type Reply } from "@babojubot/contracts/testing";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import {
  chatMessages,
  goal,
  idle,
  reasons,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import { allOwned, serveTest, wholeBody, type ServedTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Lead 실행 시도가 시험의 붙잡기에 닿기까지. */
    WORKERS_LEAD_HELD: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

const harnessDir = path.resolve(import.meta.dirname, "../../../harness");
const library = (file: string) =>
  fs.readFileSync(path.join(harnessDir, file), "utf8");

const workerDecisions = (runs: { request: { wakeReasons: WakeReason[] } }[]) =>
  reasons(runs).filter(
    (r) => r.kind === "approval_decision" && r.approvalKind === "add_worker"
  );

function addedWorkers(status: ApprovalStatus): number {
  switch (status) {
    case "approved":
      return 1;
    case "pending":
    case "rejected":
    case "changes_requested":
      return 0;
  }
}

function capturingTokens(inner: RuntimeAdapter) {
  const tokens = new Map<string, string>();
  const runtime: RuntimeAdapter = {
    ...inner,
    execute(request, control) {
      tokens.set(request.identity.agentId, request.access.token);
      return inner.execute(request, control);
    },
  };
  return { runtime, tokenOf: (agentId: string) => tokens.get(agentId)! };
}

/** 승인 정책이 켜진 작업자 추가의 답에서 결정을 기다리는 승인 요청의 ID. */
function pendingApprovalId(reply: Reply) {
  const outcome = answered(reply, 202, orgTools.add_worker.output);
  assert(outcome.status === "pending_approval");
  return outcome.approval.id;
}

function helpers(t: ServedTest) {
  const served = serverHelpers(() => t);
  const organization = async (orgId: string) =>
    served.get(`/api/organizations/${orgId}`, organizationDetailSchema);
  const workersOf = async (orgId: string) =>
    (await organization(orgId)).agents.filter((a) => a.role === "worker");
  const fullInbox = async () => served.get("/api/inbox", inboxSchema);
  /** 앞서 결정한 초기 연구 승인 요청도 결정 기록으로 Inbox에 남아 있어 걸러 낸다. */
  const inbox = async () => (await fullInbox()).filter(awaitsDecision);
  const approval = async (orgId: string, approvalId: string) =>
    served.get(
      `/api/organizations/${orgId}/approvals/${approvalId}`,
      approvalSchema
    );
  const instructions = async (orgId: string, agentId: string) =>
    served.get(
      `/api/organizations/${orgId}/agents/${agentId}/instructions`,
      agentInstructionsSchema
    );
  const setPolicy = (orgId: string, body: unknown) =>
    t.request("PUT", `/api/organizations/${orgId}/approval-policy`, body);
  const decide = (orgId: string, approvalId: string, body: unknown) =>
    t.request(
      "POST",
      `/api/organizations/${orgId}/approvals/${approvalId}/decision`,
      body
    );
  return {
    ...served,
    organization,
    workersOf,
    fullInbox,
    inbox,
    approval,
    instructions,
    setPolicy,
    decide,
  };
}

/**
 * 연구 진행 중인 조직에서 Lead 실행 시도 하나를 멈춰 두고 그 토큰으로 작업자 추가를 직접 부른다.
 * 실제 조직 도구 HTTP 경로이며, 끝나면 실행 시도를 보내 준다.
 */
async function leadSession(name: string) {
  const agents = scriptedAgents();
  const capture = capturingTokens(agents.runtime);
  const t = await serveTest(owner, { runtime: capture.runtime });
  const h = helpers(t);
  const org = await h.researching(agents, name);
  const gate = owner.gate();
  agents.queue(org.lead.id, { steps: [{ do: "hold", until: gate.wait }] });
  await h.say(org.id, "작업자를 더 둘지 보세요");
  await owner.wait(gate.arrived, "WORKERS_LEAD_HELD");
  const token = capture.tokenOf(org.lead.id);
  const addWorker = (body: unknown = { role: "researcher" }) =>
    t.tool(token, "POST", orgTools.add_worker.path, body);
  /** 멈춰 둔 실행 시도를 끝내고, 그 뒤 깨운 실행 시도까지 모두 처리한다. 다음 Lead 실행 시도는 읽기만 한다. */
  const finish = async () => {
    agents.queue(org.lead.id, idle, idle);
    gate.open();
    await t.drain();
  };
  return { agents, org, addWorker, finish, capture, t, ...h };
}

describe("add_worker approval policy", () => {
  it("starts every organization with the policy off, so the Lead's call adds a worker with its own library copies right away", async () => {
    const s = await leadSession("정책 꺼짐 조직");
    const { organization, workersOf, instructions, eventsOf, inbox } = s;
    expect((await organization(s.org.id)).approvalPolicy).toEqual({
      addWorker: false,
      publishToGitHub: false,
    });
    const before = await workersOf(s.org.id);

    const res = await s.addWorker();
    const outcome = answered(res, 201, orgTools.add_worker.output);
    expect(outcome).toMatchObject({
      status: "added",
      agent: {
        organizationId: s.org.id,
        role: "worker",
        name: "연구원 3",
      },
    });
    assert(outcome.status === "added");
    const added = outcome.agent.id;
    await s.finish();

    expect((await workersOf(s.org.id)).map((w) => w.id)).toEqual([
      ...before.map((w) => w.id),
      added,
    ]);
    const mine = await instructions(s.org.id, added);
    expect(mine.copies.map((c) => c.path)).toEqual([
      "AGENTS.md",
      "SOUL.md",
      "skills/record-research-node/SKILL.md",
    ]);
    for (const copy of mine.copies)
      expect(copy.content).toBe(library(copy.source));
    const theirs = await instructions(s.org.id, before[0]!.id);
    expect(mine.bundleVersion).toBe(theirs.bundleVersion);
    const ids = new Set(theirs.copies.map((c) => c.id));
    expect(mine.copies.some((c) => ids.has(c.id))).toBe(false);

    const events = await eventsOf(s.org.id);
    expect(events.find((e) => e.type === "worker.added")?.payload).toEqual({
      runId: expect.any(String),
      agentId: s.org.lead.id,
      workerAgentId: added,
      role: "researcher",
    });
    expect(
      events.filter(
        (e) =>
          e.type === "approval.requested" && e.payload.kind === "add_worker"
      )
    ).toEqual([]);
    expect(await inbox()).toEqual([]);
  });

  it("with the policy on, files an approval request instead and creates the worker only when the owner approves, waking the Lead", async () => {
    const s = await leadSession("정책 켜짐 조직");
    const {
      setPolicy,
      workersOf,
      organization,
      approval,
      inbox,
      instructions,
      decide,
      eventsOf,
      fullInbox,
      t,
    } = s;
    answered(
      await setPolicy(s.org.id, { addWorker: true }),
      200,
      organizationSchema
    );
    const before = await workersOf(s.org.id);

    const res = await s.addWorker();
    const outcome = answered(res, 202, orgTools.add_worker.output);
    expect(outcome).toMatchObject({
      status: "pending_approval",
      approval: {
        organizationId: s.org.id,
        kind: "add_worker",
        status: "pending",
        requestedByAgentId: s.org.lead.id,
      },
    });
    const approvalId = pendingApprovalId(res);
    await s.finish();

    expect(await workersOf(s.org.id)).toEqual(before);
    const org = await organization(s.org.id);
    expect(org.stage).toBe("researching");
    const pending = await approval(s.org.id, approvalId);
    expect(pending).toMatchObject({
      kind: "add_worker",
      proposal: { role: "researcher", label: "연구원" },
    });
    expect(
      (await inbox()).map((i) => i.kind === "approval" && i.approval.id)
    ).toEqual([approvalId]);

    const decided = await decide(s.org.id, approvalId, {
      decision: "approve",
    });
    expect(answered(decided, 200, approvalSchema)).toMatchObject({
      status: "approved",
    });
    await t.drain();

    const after = await workersOf(s.org.id);
    expect(after).toHaveLength(before.length + 1);
    const added = after.find((w) => !before.some((b) => b.id === w.id))!;
    expect(added.name).toBe("연구원 3");
    expect(
      (await instructions(s.org.id, added.id)).copies.map((c) => c.content)
    ).toEqual(
      pending.kind === "add_worker"
        ? pending.proposal.files.map((f) => f.content)
        : []
    );
    expect((await organization(s.org.id)).stage).toBe("researching");
    expect(workerDecisions(s.agents.of(s.org.lead.id))).toEqual([
      expect.objectContaining({
        approvalId,
        decision: "approve",
        note: null,
      }),
    ]);
    const decidedEvent = (await eventsOf(s.org.id)).find(
      (e) =>
        e.type === "approval.decided" && e.payload.approvalId === approvalId
    );
    expect(decidedEvent?.payload).toMatchObject({
      kind: "add_worker",
      decision: "approve",
      stage: "researching",
      createdAgentIds: [added.id],
      wokenAgentId: s.org.lead.id,
    });
    expect(await inbox()).toEqual([]);
    const kept = (await fullInbox()).find(
      (i) => i.kind === "approval" && i.approval.id === approvalId
    )!;
    expect(kept).toMatchObject({
      read: true,
      archived: false,
      approval: { status: "approved" },
    });
    expect(needsAttention(kept)).toBe(false);
  });

  it("rejecting creates no worker and wakes the Lead with the reason; a worker addition has no change request", async () => {
    const s = await leadSession("반려 조직");
    const { setPolicy, workersOf, decide, organization, t } = s;
    answered(
      await setPolicy(s.org.id, { addWorker: true }),
      200,
      organizationSchema
    );
    const before = await workersOf(s.org.id);
    const approvalId = pendingApprovalId(await s.addWorker());
    await s.finish();

    const changes = await decide(s.org.id, approvalId, {
      decision: "request_changes",
      note: "다른 Role로",
    });
    expect({ status: changes.status, body: changes.body }).toEqual({
      status: 422,
      body: { error: { code: "decision_not_allowed" } },
    });
    const rejectWithoutNote = await decide(s.org.id, approvalId, {
      decision: "reject",
    });
    expect(rejectWithoutNote).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });

    const rejected = await decide(s.org.id, approvalId, {
      decision: "reject",
      note: "지금은 인원이 충분합니다",
    });
    expect(answered(rejected, 200, approvalSchema)).toMatchObject({
      status: "rejected",
      decisionNote: "지금은 인원이 충분합니다",
    });
    await t.drain();

    expect(await workersOf(s.org.id)).toEqual(before);
    expect((await organization(s.org.id)).stage).toBe("researching");
    expect(workerDecisions(s.agents.of(s.org.lead.id))).toEqual([
      expect.objectContaining({
        approvalId,
        decision: "reject",
        note: "지금은 인원이 충분합니다",
      }),
    ]);
    expect(await decide(s.org.id, approvalId, { decision: "approve" })).toEqual(
      {
        status: 409,
        body: { error: { code: "already_decided" } },
      }
    );
    expect(await workersOf(s.org.id)).toEqual(before);
  });

  it("still decides a waiting request after the research stage has moved on, keeping that stage", async () => {
    const s = await leadSession("단계 이동 조직");
    const { setPolicy, workersOf, organization, decide, t } = s;
    answered(
      await setPolicy(s.org.id, { addWorker: true }),
      200,
      organizationSchema
    );
    const before = await workersOf(s.org.id);
    const approvalId = pendingApprovalId(await s.addWorker());
    // 요청이 기다리는 사이 Lead가 결과를 제출해 결과 검토 중이 된다.
    const lead = s.capture.tokenOf(s.org.lead.id);
    const task = answered(
      await t.tool(lead, "POST", orgTools.create_task.path, {
        title: "정리",
        assigneeAgentId: s.org.lead.id,
      }),
      201,
      orgTools.create_task.output
    );
    const artifact = answered(
      await t.tool(lead, "POST", orgTools.record_artifact.path, {
        taskId: task.id,
        title: "메모",
        format: "markdown",
        content: "# 메모",
      }),
      201,
      orgTools.record_artifact.output
    );
    answered(
      await t.tool(lead, "POST", orgTools.submit_result.path, {
        summary: "정리했다",
        artifactIds: [artifact.id],
      }),
      201,
      orgTools.submit_result.output
    );
    await s.finish();
    expect((await organization(s.org.id)).stage).toBe("result_review");

    const decided = await decide(s.org.id, approvalId, {
      decision: "approve",
    });
    answered(decided, 200, approvalSchema);
    await t.drain();
    expect(await workersOf(s.org.id)).toHaveLength(before.length + 1);
    expect((await organization(s.org.id)).stage).toBe("result_review");
    expect(workerDecisions(s.agents.of(s.org.lead.id))).toEqual([
      expect.objectContaining({ approvalId, decision: "approve" }),
    ]);
  });

  it("decides a waiting request while the organization is paused without resuming it, and the Lead hears it after the resume", async () => {
    const s = await leadSession("일시정지 중 작업자 결정");
    const { setPolicy, workersOf, organization, decide, eventsOf, t } = s;
    answered(
      await setPolicy(s.org.id, { addWorker: true }),
      200,
      organizationSchema
    );
    const before = await workersOf(s.org.id);
    const approvalId = pendingApprovalId(await s.addWorker());
    await s.finish();
    answered(
      await t.request("POST", `/api/organizations/${s.org.id}/pause`, {}),
      200,
      organizationSchema
    );

    const decided = await decide(s.org.id, approvalId, {
      decision: "approve",
    });
    answered(decided, 200, approvalSchema);
    await t.drain();
    expect(await workersOf(s.org.id)).toHaveLength(before.length + 1);
    expect(await organization(s.org.id)).toMatchObject({
      stage: "paused",
      pausedFrom: "researching",
    });
    expect(
      (await eventsOf(s.org.id)).filter(
        (e) => e.type === "organization.resumed"
      )
    ).toEqual([]);
    expect(workerDecisions(s.agents.of(s.org.lead.id))).toEqual([]);

    answered(
      await t.request("POST", `/api/organizations/${s.org.id}/resume`, {}),
      200,
      organizationSchema
    );
    await t.drain();
    expect(workerDecisions(s.agents.of(s.org.lead.id))).toEqual([
      expect.objectContaining({ approvalId, decision: "approve" }),
    ]);
  });

  it("keeps each call a separate request, and leaves waiting requests in place when the policy is turned off", async () => {
    const s = await leadSession("여러 요청 조직");
    const { setPolicy, workersOf, inbox, decide, t } = s;
    answered(
      await setPolicy(s.org.id, { addWorker: true }),
      200,
      organizationSchema
    );
    const first = pendingApprovalId(await s.addWorker());
    const second = pendingApprovalId(await s.addWorker());
    expect(first).not.toBe(second);

    answered(
      await setPolicy(s.org.id, { addWorker: false }),
      200,
      organizationSchema
    );
    answered(await s.addWorker(), 201, orgTools.add_worker.output);
    await s.finish();

    expect(
      (await inbox()).map((i) => i.kind === "approval" && i.approval.id)
    ).toEqual([first, second]);
    for (const id of [first, second])
      answered(
        await decide(s.org.id, id, { decision: "approve" }),
        200,
        approvalSchema
      );
    await t.drain();
    expect((await workersOf(s.org.id)).map((w) => w.name)).toEqual([
      "연구원 1",
      "연구원 2",
      "연구원 3",
      "연구원 4",
      "연구원 5",
    ]);
  });

  it("applies one of several concurrent decisions once, creating at most one worker and one Lead wake", async () => {
    const s = await leadSession("동시 결정 조직");
    const { setPolicy, workersOf, decide, eventsOf, t } = s;
    answered(
      await setPolicy(s.org.id, { addWorker: true }),
      200,
      organizationSchema
    );
    const before = await workersOf(s.org.id);
    const approvalId = pendingApprovalId(await s.addWorker());
    await s.finish();

    const results = await allOwned([
      decide(s.org.id, approvalId, { decision: "approve" }),
      decide(s.org.id, approvalId, { decision: "reject", note: "아니오" }),
      decide(s.org.id, approvalId, { decision: "approve" }),
    ]);
    expect(
      results
        .filter((r) => r.status !== 200)
        .map((r) => ({ status: r.status, body: r.body }))
    ).toEqual([
      { status: 409, body: { error: { code: "already_decided" } } },
      { status: 409, body: { error: { code: "already_decided" } } },
    ]);
    const winners = results.filter((r) => r.status === 200);
    expect(winners).toHaveLength(1);
    await t.drain();
    const winner = answered(winners[0]!, 200, approvalSchema);
    expect(await workersOf(s.org.id)).toHaveLength(
      before.length + addedWorkers(winner.status)
    );
    expect(workerDecisions(s.agents.of(s.org.lead.id))).toHaveLength(1);
    expect(
      (await eventsOf(s.org.id)).filter((e) => e.type === "approval.decided")
    ).toHaveLength(2); // 초기 연구 승인 하나와 이 요청 하나
  });

  it("decides each call by the policy at the moment it is stored, even when a policy change races it", async () => {
    const s = await leadSession("정책 경합 조직");
    const { setPolicy, eventsOf } = s;
    const results = await allOwned([
      s.addWorker(),
      setPolicy(s.org.id, { addWorker: true }),
      s.addWorker(),
    ]);
    await s.finish();
    const [first, policy, last] = results;
    answered(policy!, 200, organizationSchema);
    const events = await eventsOf(s.org.id);
    const changedAt = events.find(
      (e) => e.type === "organization.approval_policy_changed"
    )!.id;
    for (const res of [first!, last!]) {
      // 201과 202 가운데 어느 쪽이어야 하는지는 아래에서 Event의 차례로 가린다.
      const outcome = answered(
        res,
        res.status === 202 ? 202 : 201,
        orgTools.add_worker.output
      );
      const id =
        outcome.status === "added" ? outcome.agent.id : outcome.approval.id;
      const event = events.find((e) =>
        e.type === "worker.added"
          ? e.payload.workerAgentId === id
          : e.type === "approval.requested" && e.payload.approvalId === id
      )!;
      expect(res.status).toBe(event.id < changedAt ? 201 : 202);
      expect(event.type).toBe(
        event.id < changedAt ? "worker.added" : "approval.requested"
      );
    }
  });

  it("changes the policy only by the owner's control command, recording each change as an Event", async () => {
    const s = await leadSession("정책 변경 조직");
    const { setPolicy, organization, eventsOf, t } = s;
    const stream = await t.subscribe({
      kind: "organization",
      organizationId: s.org.id,
    });

    expect(orgToolNames.some((name) => /polic/.test(name))).toBe(false);
    const lead = s.capture.tokenOf(s.org.lead.id);
    for (const method of ["GET", "PUT", "POST", "PATCH"])
      expect(
        await t.tool(
          lead,
          method,
          "/approval-policy",
          method === "GET" ? undefined : { addWorker: true }
        )
      ).toEqual({ status: 404, body: { error: { code: "not_found" } } });
    expect(await s.addWorker({ role: "researcher", addWorker: true })).toEqual({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
    expect(
      await s.addWorker({ role: "researcher", organizationId: s.org.id })
    ).toEqual({ status: 422, body: { error: { code: "invalid_input" } } });

    const notBoolean = await setPolicy(s.org.id, { addWorker: "yes" });
    expect(notBoolean).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
    const extraField = await setPolicy(s.org.id, {
      addWorker: true,
      other: true,
    });
    expect(extraField).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
    expect(
      await setPolicy("00000000-0000-4000-8000-000000000000", {
        addWorker: true,
      })
    ).toEqual({ status: 404, body: { error: { code: "not_found" } } });
    expect((await organization(s.org.id)).approvalPolicy).toEqual({
      addWorker: false,
      publishToGitHub: false,
    });

    const on = await setPolicy(s.org.id, { addWorker: true });
    expect(answered(on, 200, organizationSchema)).toMatchObject({
      id: s.org.id,
      approvalPolicy: { addWorker: true },
    });
    const changed = await stream.next();
    expect(changed).toMatchObject({
      organizationId: s.org.id,
      type: "organization.approval_policy_changed",
      payload: {
        by: "owner",
        previous: { addWorker: false, publishToGitHub: false },
        policy: { addWorker: true, publishToGitHub: false },
      },
    });
    await owner.end(stream);
    // 같은 값은 아무것도 남기지 않는다.
    answered(
      await setPolicy(s.org.id, { addWorker: true }),
      200,
      organizationSchema
    );
    await s.finish();
    const policyEvents = (await eventsOf(s.org.id)).filter(
      (e) => e.type === "organization.approval_policy_changed"
    );
    expect(policyEvents).toHaveLength(1);
  });

  it("stores the GitHub publishing item per organization by the owner's command only, records it, and shows it to the Lead", async () => {
    const s = await leadSession("GitHub 정책 조직");
    const { setPolicy, eventsOf, t } = s;
    // 정책 항목은 에이전트 지침으로 지키므로 GitHub 올리기를 막는 조직 도구나 정책을 바꾸는 조직 도구가 없다.
    expect(orgToolNames.some((name) => /polic|github/i.test(name))).toBe(false);
    expect(
      await t.tool(
        s.capture.tokenOf(s.org.lead.id),
        "PUT",
        "/approval-policy",
        {
          publishToGitHub: true,
        }
      )
    ).toEqual({ status: 404, body: { error: { code: "not_found" } } });
    const empty = await setPolicy(s.org.id, {});
    expect(empty).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
    const notBoolean = await setPolicy(s.org.id, { publishToGitHub: "yes" });
    expect(notBoolean).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });

    const on = await setPolicy(s.org.id, { publishToGitHub: true });
    // 적지 않은 항목은 그대로다.
    expect(answered(on, 200, organizationSchema).approvalPolicy).toEqual({
      addWorker: false,
      publishToGitHub: true,
    });
    const other = answered(
      await t.request("POST", "/api/organizations", {
        name: "GitHub 정책 다른 조직",
        ...goal,
      }),
      201,
      organizationDetailSchema
    );
    expect(other.approvalPolicy).toEqual({
      addWorker: false,
      publishToGitHub: false,
    });
    // Lead는 실행 맥락 조회로 지금의 정책을 읽는다(실행 중에 바뀐 값도).
    const { context } = answered(
      await t.tool(
        s.capture.tokenOf(s.org.lead.id),
        "GET",
        orgTools.get_run_context.path
      ),
      200,
      orgTools.get_run_context.output
    );
    expect(context.organization.approvalPolicy).toEqual({
      addWorker: false,
      publishToGitHub: true,
    });
    await s.finish();

    const changes = (await eventsOf(s.org.id)).filter(
      (e) => e.type === "organization.approval_policy_changed"
    );
    expect(changes.map((e) => e.payload)).toEqual([
      {
        by: "owner",
        previous: { addWorker: false, publishToGitHub: false },
        policy: { addWorker: false, publishToGitHub: true },
      },
    ]);
  });

  it("keeps the policy and worker approvals inside their organization", async () => {
    const s = await leadSession("경계 조직 A");
    const { setPolicy, organization, decide, eventsOf, t } = s;
    const other = answered(
      await t.request("POST", "/api/organizations", {
        name: "경계 조직 B",
        ...goal,
      }),
      201,
      organizationDetailSchema
    );
    answered(
      await setPolicy(s.org.id, { addWorker: true }),
      200,
      organizationSchema
    );
    expect((await organization(other.id)).approvalPolicy).toEqual({
      addWorker: false,
      publishToGitHub: false,
    });
    const approvalId = pendingApprovalId(await s.addWorker());
    await s.finish();

    expect(await decide(other.id, approvalId, { decision: "approve" })).toEqual(
      { status: 404, body: { error: { code: "not_found" } } }
    );
    expect(
      await t.request(
        "GET",
        `/api/organizations/${other.id}/approvals/${approvalId}`
      )
    ).toEqual({ status: 404, body: { error: { code: "not_found" } } });
    expect((await organization(other.id)).agents).toHaveLength(1);
    const otherEvents = await eventsOf(other.id);
    expect(otherEvents.map((e) => e.type)).not.toContain(
      "organization.approval_policy_changed"
    );
    // 다른 조직의 Event는 종류와 상관없이 어디에도 이 승인을 담지 않는다.
    const logged = await wholeBody(
      t.request("GET", `/api/organizations/${other.id}/events`),
      eventListSchema
    );
    expect(JSON.stringify(logged)).not.toContain(approvalId);
  });

  it("lets the demo Lead add a worker when the owner asks, following the policy", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching, workersOf, say, setPolicy, inbox } = helpers(t);
    const org = await researching(agents, "데모 작업자 추가");
    const before = await workersOf(org.id);
    await say(org.id, "작업자 추가: researcher");
    await t.drain();
    expect(await workersOf(org.id)).toHaveLength(before.length + 1);

    answered(
      await setPolicy(org.id, { addWorker: true }),
      200,
      organizationSchema
    );
    await say(org.id, "작업자 추가: researcher");
    await t.drain();
    expect(await workersOf(org.id)).toHaveLength(before.length + 1);
    const [item] = await inbox();
    expect(item).toMatchObject({
      kind: "approval",
      approval: { kind: "add_worker", organizationId: org.id },
    });
    const replies = (await chatMessages(t, org.id)).filter(
      (m) => m.author === "agent"
    );
    expect(replies.at(-1)?.body).toBe(
      "(가짜 프로바이더) 작업자 추가 승인 정책이 켜져 있어 승인을 요청했습니다. Inbox에서 결정해 주세요."
    );
  });
});
