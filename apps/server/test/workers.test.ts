import fs from "node:fs";
import path from "node:path";
import {
  agentInstructionsSchema,
  approvalSchema,
  awaitsDecision,
  inboxSchema,
  needsAttention,
  orgToolNames,
  orgTools,
  organizationDetailSchema,
  type ApprovalStatus,
  type RuntimeAdapter,
  type WakeReason,
} from "@babojubot/contracts";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import {
  chatMessages,
  chatMessagesSteps,
  goal,
  idle,
  reasons,
  researchingSteps,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import {
  eventuallyMs,
  serveTest,
  serverTestMs,
  type ServedTest,
} from "./support.ts";

/** 이 파일의 시험 자원(DB·작업 폴더·서버) 소유자. 시험마다 정리한다. */
const owner = testFolders();

const harnessDir = path.resolve(import.meta.dirname, "../../../harness");
const library = (file: string) =>
  fs.readFileSync(path.join(harnessDir, file), "utf8");

const workerDecisions = (runs: { request: { wakeReasons: WakeReason[] } }[]) =>
  reasons(runs).filter(
    (r) => r.kind === "approval_decision" && r.approvalKind === "add_worker"
  );

/** 승인 결과(`status`)마다 새로 고용하는 작업자 수를 정한다. */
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

/** 실행 시도마다 받은 토큰을 에이전트별로 모으는 프로바이더. */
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

/** 시험 서버 하나에 묶은 조회·변경 helper. 시험마다 그 시험의 서버로 만든다. 하나마다 서버 작업 하나다. */
function helpers(t: ServedTest) {
  const served = serverHelpers(() => t);
  const organization = async (orgId: string) =>
    organizationDetailSchema.parse(
      await served.get(`/api/organizations/${orgId}`)
    );
  const workersOf = async (orgId: string) =>
    (await organization(orgId)).agents.filter((a) => a.role === "worker");
  const fullInbox = async () =>
    inboxSchema.parse(await served.get("/api/inbox"));
  /** 결정을 기다리는 Inbox 항목. 앞서 결정한 초기 연구 승인 요청은 결정 기록으로 남아 있다. */
  const inbox = async () => (await fullInbox()).filter(awaitsDecision);
  const approval = async (orgId: string, approvalId: string) =>
    approvalSchema.parse(
      await served.get(`/api/organizations/${orgId}/approvals/${approvalId}`)
    );
  const instructions = async (orgId: string, agentId: string) =>
    agentInstructionsSchema.parse(
      await served.get(
        `/api/organizations/${orgId}/agents/${agentId}/instructions`
      )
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
  await gate.arrived(eventuallyMs, "the lead run did not reach its hold");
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
  it(
    "starts every organization with the policy off, so the Lead's call adds a worker with its own library copies right away",
    async () => {
      const s = await leadSession("정책 꺼짐 조직");
      const { organization, workersOf, instructions, eventsOf, inbox } = s;
      expect((await organization(s.org.id)).approvalPolicy).toEqual({
        addWorker: false,
        publishToGitHub: false,
      });
      const before = await workersOf(s.org.id);

      const res = await s.addWorker();
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        status: "added",
        agent: {
          organizationId: s.org.id,
          role: "worker",
          name: "연구원 3",
        },
      });
      const added = res.body.agent.id as string;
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
    },
    serverTestMs(researchingSteps + 11)
  );

  it(
    "with the policy on, files an approval request instead and creates the worker only when the owner approves, waking the Lead",
    async () => {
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
      expect((await setPolicy(s.org.id, { addWorker: true })).status).toBe(200);
      const before = await workersOf(s.org.id);

      const res = await s.addWorker();
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({
        status: "pending_approval",
        approval: {
          organizationId: s.org.id,
          kind: "add_worker",
          status: "pending",
          requestedByAgentId: s.org.lead.id,
        },
      });
      const approvalId = res.body.approval.id as string;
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
      expect(decided.status).toBe(200);
      expect(decided.body).toMatchObject({ status: "approved" });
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
      // 결정한 요청은 결정 상태와 함께 Inbox에 남고, 결정했으니 읽음이며 주의 필요가 아니다.
      const kept = (await fullInbox()).find(
        (i) => i.kind === "approval" && i.approval.id === approvalId
      )!;
      expect(kept).toMatchObject({
        read: true,
        archived: false,
        approval: { status: "approved" },
      });
      expect(needsAttention(kept)).toBe(false);
    },
    serverTestMs(researchingSteps + 18)
  );

  it(
    "rejecting creates no worker and wakes the Lead with the reason; a worker addition has no change request",
    async () => {
      const s = await leadSession("반려 조직");
      const { setPolicy, workersOf, decide, organization, t } = s;
      await setPolicy(s.org.id, { addWorker: true });
      const before = await workersOf(s.org.id);
      const res = await s.addWorker();
      const approvalId = res.body.approval.id as string;
      await s.finish();

      const changes = await decide(s.org.id, approvalId, {
        decision: "request_changes",
        note: "다른 Role로",
      });
      expect(changes.status).toBe(422);
      expect(changes.body).toMatchObject({
        error: { code: "decision_not_allowed" },
      });
      expect(
        (await decide(s.org.id, approvalId, { decision: "reject" })).status
      ).toBe(422);

      const rejected = await decide(s.org.id, approvalId, {
        decision: "reject",
        note: "지금은 인원이 충분합니다",
      });
      expect(rejected.status).toBe(200);
      expect(rejected.body).toMatchObject({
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
      expect(
        (await decide(s.org.id, approvalId, { decision: "approve" })).status
      ).toBe(409);
      expect(await workersOf(s.org.id)).toEqual(before);
    },
    serverTestMs(researchingSteps + 14)
  );

  it(
    "still decides a waiting request after the research stage has moved on, keeping that stage",
    async () => {
      const s = await leadSession("단계 이동 조직");
      const { setPolicy, workersOf, organization, decide, t } = s;
      await setPolicy(s.org.id, { addWorker: true });
      const before = await workersOf(s.org.id);
      const approvalId = (await s.addWorker()).body.approval.id as string;
      // 요청이 기다리는 사이 Lead가 결과를 제출해 결과 검토 중이 된다.
      const lead = s.capture.tokenOf(s.org.lead.id);
      const task = await t.tool(lead, "POST", orgTools.create_task.path, {
        title: "정리",
        assigneeAgentId: s.org.lead.id,
      });
      const artifact = await t.tool(
        lead,
        "POST",
        orgTools.record_artifact.path,
        {
          taskId: task.body.id,
          title: "메모",
          format: "markdown",
          content: "# 메모",
        }
      );
      const submitted = await t.tool(
        lead,
        "POST",
        orgTools.submit_result.path,
        {
          summary: "정리했다",
          artifactIds: [artifact.body.id],
        }
      );
      expect(submitted.status).toBe(201);
      await s.finish();
      expect((await organization(s.org.id)).stage).toBe("result_review");

      const decided = await decide(s.org.id, approvalId, {
        decision: "approve",
      });
      expect(decided.status).toBe(200);
      await t.drain();
      expect(await workersOf(s.org.id)).toHaveLength(before.length + 1);
      expect((await organization(s.org.id)).stage).toBe("result_review");
      expect(workerDecisions(s.agents.of(s.org.lead.id))).toEqual([
        expect.objectContaining({ approvalId, decision: "approve" }),
      ]);
    },
    serverTestMs(researchingSteps + 14)
  );

  it(
    "decides a waiting request while the organization is paused without resuming it, and the Lead hears it after the resume",
    async () => {
      const s = await leadSession("일시정지 중 작업자 결정");
      const { setPolicy, workersOf, organization, decide, eventsOf, t } = s;
      await setPolicy(s.org.id, { addWorker: true });
      const before = await workersOf(s.org.id);
      const approvalId = (await s.addWorker()).body.approval.id as string;
      await s.finish();
      expect(
        (await t.request("POST", `/api/organizations/${s.org.id}/pause`, {}))
          .status
      ).toBe(200);

      const decided = await decide(s.org.id, approvalId, {
        decision: "approve",
      });
      expect(decided.status).toBe(200);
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

      await t.request("POST", `/api/organizations/${s.org.id}/resume`, {});
      await t.drain();
      expect(workerDecisions(s.agents.of(s.org.lead.id))).toEqual([
        expect.objectContaining({ approvalId, decision: "approve" }),
      ]);
    },
    serverTestMs(researchingSteps + 14)
  );

  it(
    "keeps each call a separate request, and leaves waiting requests in place when the policy is turned off",
    async () => {
      const s = await leadSession("여러 요청 조직");
      const { setPolicy, workersOf, inbox, decide, t } = s;
      await setPolicy(s.org.id, { addWorker: true });
      const first = await s.addWorker();
      const second = await s.addWorker();
      expect([first.status, second.status]).toEqual([202, 202]);
      expect(first.body.approval.id).not.toBe(second.body.approval.id);

      expect((await setPolicy(s.org.id, { addWorker: false })).status).toBe(
        200
      );
      const third = await s.addWorker();
      expect(third.status).toBe(201);
      await s.finish();

      expect(
        (await inbox()).map((i) => i.kind === "approval" && i.approval.id)
      ).toEqual([first.body.approval.id, second.body.approval.id]);
      for (const id of [first.body.approval.id, second.body.approval.id])
        expect(
          (await decide(s.org.id, id, { decision: "approve" })).status
        ).toBe(200);
      await t.drain();
      expect((await workersOf(s.org.id)).map((w) => w.name)).toEqual([
        "연구원 1",
        "연구원 2",
        "연구원 3",
        "연구원 4",
        "연구원 5",
      ]);
    },
    serverTestMs(researchingSteps + 13)
  );

  it(
    "applies one of several concurrent decisions once, creating at most one worker and one Lead wake",
    async () => {
      const s = await leadSession("동시 결정 조직");
      const { setPolicy, workersOf, decide, eventsOf, t } = s;
      await setPolicy(s.org.id, { addWorker: true });
      const before = await workersOf(s.org.id);
      const approvalId = (await s.addWorker()).body.approval.id as string;
      await s.finish();

      const results = await Promise.all([
        decide(s.org.id, approvalId, { decision: "approve" }),
        decide(s.org.id, approvalId, { decision: "reject", note: "아니오" }),
        decide(s.org.id, approvalId, { decision: "approve" }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      await t.drain();
      const winner = approvalSchema.parse(
        results.find((r) => r.status === 200)!.body
      );
      expect(await workersOf(s.org.id)).toHaveLength(
        before.length + addedWorkers(winner.status)
      );
      expect(workerDecisions(s.agents.of(s.org.lead.id))).toHaveLength(1);
      expect(
        (await eventsOf(s.org.id)).filter((e) => e.type === "approval.decided")
      ).toHaveLength(2); // 초기 연구 승인 하나와 이 요청 하나
    },
    serverTestMs(researchingSteps + 10)
  );

  it(
    "decides each call by the policy at the moment it is stored, even when a policy change races it",
    async () => {
      const s = await leadSession("정책 경합 조직");
      const { setPolicy, eventsOf } = s;
      const results = await Promise.all([
        s.addWorker(),
        setPolicy(s.org.id, { addWorker: true }),
        s.addWorker(),
      ]);
      await s.finish();
      const [first, , last] = results;
      // 정책 Event 앞에 저장된 호출은 곧바로, 뒤에 저장된 호출은 승인 요청이 된다.
      const events = await eventsOf(s.org.id);
      const changedAt = events.find(
        (e) => e.type === "organization.approval_policy_changed"
      )!.id;
      for (const res of [first!, last!]) {
        const id =
          res.body.status === "added"
            ? res.body.agent.id
            : res.body.approval.id;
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
    },
    serverTestMs(researchingSteps + 5)
  );

  it(
    "changes the policy only by the owner's control command, recording each change as an Event",
    async () => {
      const s = await leadSession("정책 변경 조직");
      const { setPolicy, organization, eventsOf, t } = s;
      const stream = await t.subscribe({
        kind: "organization",
        organizationId: s.org.id,
      });

      // 정책을 바꾸는 조직 도구는 없다. 도구 입력으로 정책을 실어 보내도 받지 않는다.
      expect(orgToolNames.some((name) => /polic/.test(name))).toBe(false);
      const lead = s.capture.tokenOf(s.org.lead.id);
      for (const method of ["GET", "PUT", "POST", "PATCH"])
        expect(
          (
            await t.tool(
              lead,
              method,
              "/approval-policy",
              method === "GET" ? undefined : { addWorker: true }
            )
          ).status
        ).toBe(404);
      expect(
        (await s.addWorker({ role: "researcher", addWorker: true })).status
      ).toBe(422);
      expect(
        (await s.addWorker({ role: "researcher", organizationId: s.org.id }))
          .status
      ).toBe(422);

      expect((await setPolicy(s.org.id, { addWorker: "yes" })).status).toBe(
        422
      );
      expect(
        (await setPolicy(s.org.id, { addWorker: true, other: true })).status
      ).toBe(422);
      expect(
        (
          await setPolicy("00000000-0000-4000-8000-000000000000", {
            addWorker: true,
          })
        ).status
      ).toBe(404);
      expect((await organization(s.org.id)).approvalPolicy).toEqual({
        addWorker: false,
        publishToGitHub: false,
      });

      const on = await setPolicy(s.org.id, { addWorker: true });
      expect(on.status).toBe(200);
      expect(on.body).toMatchObject({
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
      // 같은 값은 아무것도 남기지 않는다.
      expect((await setPolicy(s.org.id, { addWorker: true })).status).toBe(200);
      await s.finish();
      const policyEvents = (await eventsOf(s.org.id)).filter(
        (e) => e.type === "organization.approval_policy_changed"
      );
      expect(policyEvents).toHaveLength(1);
    },
    serverTestMs(researchingSteps + 18)
  );

  it(
    "stores the GitHub publishing item per organization by the owner's command only, records it, and shows it to the Lead",
    async () => {
      const s = await leadSession("GitHub 정책 조직");
      const { setPolicy, eventsOf, t } = s;
      // 정책 항목은 에이전트 지침으로 지키므로 GitHub 올리기를 막는 조직 도구나 정책을 바꾸는 조직 도구가 없다.
      expect(orgToolNames.some((name) => /polic|github/i.test(name))).toBe(
        false
      );
      expect(
        (
          await t.tool(
            s.capture.tokenOf(s.org.lead.id),
            "PUT",
            "/approval-policy",
            {
              publishToGitHub: true,
            }
          )
        ).status
      ).toBe(404);
      expect((await setPolicy(s.org.id, {})).status).toBe(422);
      expect(
        (await setPolicy(s.org.id, { publishToGitHub: "yes" })).status
      ).toBe(422);

      const on = await setPolicy(s.org.id, { publishToGitHub: true });
      expect(on.status).toBe(200);
      // 적지 않은 항목은 그대로다.
      expect(on.body.approvalPolicy).toEqual({
        addWorker: false,
        publishToGitHub: true,
      });
      const other = await t.request("POST", "/api/organizations", {
        name: "GitHub 정책 다른 조직",
        ...goal,
      });
      expect(other.body.approvalPolicy).toEqual({
        addWorker: false,
        publishToGitHub: false,
      });
      // Lead는 실행 맥락 조회로 지금의 정책을 읽는다(실행 중에 바뀐 값도).
      const context = await t.tool(
        s.capture.tokenOf(s.org.lead.id),
        "GET",
        orgTools.get_run_context.path
      );
      expect(context.body.context.organization.approvalPolicy).toEqual({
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
    },
    serverTestMs(researchingSteps + 10)
  );

  it(
    "keeps the policy and worker approvals inside their organization",
    async () => {
      const s = await leadSession("경계 조직 A");
      const { setPolicy, organization, decide, eventsOf, t } = s;
      const other = organizationDetailSchema.parse(
        (
          await t.request("POST", "/api/organizations", {
            name: "경계 조직 B",
            ...goal,
          })
        ).body
      );
      await setPolicy(s.org.id, { addWorker: true });
      expect((await organization(other.id)).approvalPolicy).toEqual({
        addWorker: false,
        publishToGitHub: false,
      });
      const res = await s.addWorker();
      const approvalId = res.body.approval.id as string;
      await s.finish();

      expect(
        (await decide(other.id, approvalId, { decision: "approve" })).status
      ).toBe(404);
      expect(
        (
          await t.request(
            "GET",
            `/api/organizations/${other.id}/approvals/${approvalId}`
          )
        ).status
      ).toBe(404);
      expect((await organization(other.id)).agents).toHaveLength(1);
      // B에는 자기 생성·초기 연구 승인 요청 기록만 있고 A의 정책 변경·작업자 추가 요청은 없다.
      const otherEvents = await eventsOf(other.id);
      expect(otherEvents.map((e) => e.type)).not.toContain(
        "organization.approval_policy_changed"
      );
      expect(JSON.stringify(otherEvents)).not.toContain(approvalId);
    },
    serverTestMs(researchingSteps + 11)
  );

  it(
    "lets the demo Lead add a worker when the owner asks, following the policy",
    async () => {
      const agents = scriptedAgents();
      const t = await serveTest(owner, { runtime: agents.runtime });
      const { researching, workersOf, say, setPolicy, inbox } = helpers(t);
      const org = await researching(agents, "데모 작업자 추가");
      const before = await workersOf(org.id);
      await say(org.id, "작업자 추가: researcher");
      await t.drain();
      expect(await workersOf(org.id)).toHaveLength(before.length + 1);

      await setPolicy(org.id, { addWorker: true });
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
      expect(replies.at(-1)?.body).toContain("승인을 요청했습니다");
    },
    serverTestMs(researchingSteps + 9 + chatMessagesSteps)
  );
});
