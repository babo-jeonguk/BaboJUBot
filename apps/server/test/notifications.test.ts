import { only, present, answered } from "@babojubot/contracts/testing";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { entryState } from "@babojubot/process/test-support";
import {
  type ChannelInlet,
  type NotificationChannel,
  approvalSummaryListSchema,
  fakeChannelMessageSchema,
  inboxSchema,
  needsAttention,
  organizationDetailSchema,
  outboxEntrySchema,
  resultSubmissionSummaryListSchema,
  runSummaryListSchema,
  type Notification,
  type WakeReason,
  approvalSchema,
  conversationSummaryListSchema,
  organizationSchema,
  resultSubmissionSchema,
  startConversationResultSchema,
} from "@babojubot/contracts";
import { leadReplyScript } from "@babojubot/runtime";
import { acquireTestDatabase, queuedOn } from "@babojubot/db/testing";
import { realClock } from "@babojubot/process";
import { describe, expect, it, vi } from "vitest";
import {
  leadOf,
  chatMessages,
  calls,
  goal,
  proposeScript,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import {
  acquireServer,
  drivenWorkspace,
  FailedStartEndFailure,
  fakeClock,
  serveTest,
  serverCalls,
  confirmPortRefuses,
  type ServedTest,
  listeningUrl,
} from "./support.ts";
import { FailedStartCleanup, ServerStartRefused } from "../src/index.ts";
import {
  TestResourceFailure,
  failureOf,
  sameAs,
  testFolders,
} from "@babojubot/process/testing";
import { watchDiagnostics } from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 채널 입구에 들어온 답장 콜백 하나가 끝나기까지. */
    NOTIFICATIONS_INLET_REPLY: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

/** 채널에 남은 그 종류(와 그 기록)의 알림. */
const messageIn = <M extends { kind: string; sourceId: string }>(
  messages: readonly M[],
  kind: string,
  sourceId?: string
) =>
  present(
    messages.find(
      (m) =>
        m.kind === kind && (sourceId === undefined || m.sourceId === sourceId)
    ),
    `the ${kind} message of the channel`
  );

function helpers(t: ServedTest) {
  const served = serverHelpers(() => t);
  const { get } = served;

  const outboxOf = async (orgId: string) =>
    (await get("/api/notifications", outboxEntrySchema.array())).filter(
      (e) => e.organizationId === orgId
    );
  const channelOf = async (orgId: string) =>
    (
      await get("/api/channels/fake/messages", fakeChannelMessageSchema.array())
    ).filter((m) => m.organizationId === orgId);
  const inboxOf = async (orgId: string) =>
    (await get("/api/inbox", inboxSchema)).filter(
      (i) =>
        (i.kind === "approval"
          ? i.approval.organizationId
          : i.kind === "result_submission"
            ? i.submission.organizationId
            : i.run.organizationId) === orgId
    );
  const organization = (orgId: string) =>
    get(`/api/organizations/${orgId}`, organizationDetailSchema);
  const approvalsOf = (orgId: string) =>
    get(`/api/organizations/${orgId}/approvals`, approvalSummaryListSchema);
  const runsOf = (orgId: string) =>
    get(`/api/organizations/${orgId}/runs`, runSummaryListSchema);
  const reply = (messageId: string, body: unknown) =>
    t.request("POST", `/api/channels/fake/messages/${messageId}/reply`, body);
  const tidy = (orgId: string, kind: string, sourceId: string, body: unknown) =>
    t.request(
      "PUT",
      `/api/organizations/${orgId}/inbox/${kind}/${sourceId}`,
      body
    );
  /** 사용자가 목표를 적어 조직을 만들고, 생성으로 깨어난 Lead가 초기 연구 승인을 요청한 상태. 결정에는 Lead가 답장만 한다. */
  async function awaitingApproval(
    agents: ReturnType<typeof scriptedAgents>,
    name: string
  ) {
    const org = await served.create(name);
    const lead = leadOf(org);
    agents.queue(lead.id, leadReplyScript);
    const approval = only(await approvalsOf(org.id), "the initial approval");
    return { id: org.id, lead, approvalId: approval.id };
  }

  /** 하나뿐인 작업이 남긴 하나뿐인 산출물. */
  const artifactOf = async (orgId: string) => {
    const task = only(await served.tasksOf(orgId), "the created task");
    const { artifacts } = await served.taskDetail(orgId, task.id);
    return only(artifacts, "the recorded artifact");
  };
  const addWorkerRequest = async (orgId: string) =>
    only(
      (await approvalsOf(orgId)).filter((a) => a.kind === "add_worker"),
      "the request to add a Worker"
    );

  return {
    ...served,
    artifactOf,
    addWorkerRequest,
    outboxOf,
    channelOf,
    inboxOf,
    organization,
    approvalsOf,
    runsOf,
    reply,
    tidy,
    awaitingApproval,
  };
}

const failing = (error: string) => ({
  steps: [{ do: "fail" as const, error }],
});

describe("notification outbox and fake channel", () => {
  it("queues Lead messages, both kinds of approval request, result submissions and failed runs, and the fake channel records each once", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const {
      get,
      say,
      artifactOf,
      researching,
      outboxOf,
      channelOf,
      approvalsOf,
      runsOf,
      tidy,
    } = helpers(t);
    // 초기 연구 승인 요청 → 승인 → Lead 답장(Lead 메시지).
    const org = await researching(agents, "알림 조직");
    answered(
      await t.request("PUT", `/api/organizations/${org.id}/approval-policy`, {
        addWorker: true,
      }),
      200,
      organizationSchema
    );
    agents.queue(
      org.lead.id,
      calls({ tool: "add_worker", input: { role: "researcher" } })
    );
    await say(org.id, "작업자를 더 두세요");
    await t.drain();
    agents.queue(org.lead.id, failing("가짜 프로바이더 사고"));
    await say(org.id, "실패해 보세요");
    await t.drain();
    agents.queue(
      org.lead.id,
      calls({
        tool: "create_task",
        input: { title: "오류 분류", assigneeAgentId: org.workers[0].id },
      })
    );
    await say(org.id, "작업을 맡겨 주세요");
    await t.drain();
    const artifact = await artifactOf(org.id);
    agents.queue(
      org.lead.id,
      calls({
        tool: "submit_result",
        input: { summary: "오류 유형 세 가지", artifactIds: [artifact.id] },
      })
    );
    await say(org.id, "결과를 정리해 주세요");
    await t.drain();
    await t.deliverNotifications();

    const approvals = await approvalsOf(org.id);
    const submission = only(
      await get(
        `/api/organizations/${org.id}/results`,
        resultSubmissionSummaryListSchema
      ),
      "the submitted result"
    );
    const archived = await tidy(org.id, "result_submission", submission.id, {
      archived: true,
    });
    expect({ status: archived.status, body: archived.body }).toEqual({
      status: 422,
      body: { error: { code: "archive_not_allowed" } },
    });
    const failed = (await runsOf(org.id)).filter((r) => r.status === "failed");
    const failure = only(failed, "the failed run");
    const leadMessages = (await chatMessages(t, org.id)).filter(
      (m) => m.author === "agent"
    );
    expect(leadMessages.length).toBeGreaterThan(0);

    const outbox = await outboxOf(org.id);
    const sourcesOf = (kind: string) =>
      outbox.filter((e) => e.kind === kind).map((e) => e.sourceId);
    expect(sourcesOf("approval_request").sort()).toEqual(
      approvals.map((a) => a.id).sort()
    );
    expect(approvals.map((a) => a.kind).sort()).toEqual([
      "add_worker",
      "initial_research",
    ]);
    expect(sourcesOf("result_submission")).toEqual([submission.id]);
    expect(sourcesOf("run_failure")).toEqual([failure.id]);
    // 사용자 메시지는 알리지 않는다.
    expect(sourcesOf("lead_message").sort()).toEqual(
      leadMessages.map((m) => m.id).sort()
    );
    for (const entry of outbox)
      expect(entry.delivery).toMatchObject({
        status: "sent",
        attempts: 1,
        lastError: null,
      });

    const channel = await channelOf(org.id);
    expect(channel.map((m) => m.notificationId).sort()).toEqual(
      outbox.map((e) => e.id).sort()
    );
    const recordOf = (kind: string) =>
      present(
        channel.find((m) => m.kind === kind),
        `the ${kind} message of the channel`
      );
    const failureRecord = recordOf("run_failure");
    expect(failureRecord.organizationName).toBe("알림 조직");
    expect(failureRecord.title).toBe("실행 시도 실패");
    expect(failureRecord.body).toBe("Research Lead: 가짜 프로바이더 사고");
    expect(failureRecord.link).toBe(
      `/inbox/${org.id}/run_failure/${failure.id}`
    );
    expect(recordOf("result_submission")).toMatchObject({
      body: "오류 유형 세 가지",
      link: `/inbox/${org.id}/result_submission/${submission.id}`,
    });
    expect(
      channel
        .filter((m) => m.kind === "approval_request")
        .map((m) => m.title)
        .sort()
    ).toEqual(["작업자 추가 승인 요청", "초기 연구 승인 요청"]);
    for (const request of channel.filter((m) => m.kind === "approval_request"))
      expect(request.link).toBe(
        `/inbox/${org.id}/approval/${request.sourceId}`
      );
    const chat = only(
      await get(
        `/api/organizations/${org.id}/conversations`,
        conversationSummaryListSchema
      ),
      "the default conversation"
    );
    expect(recordOf("lead_message").link).toBe(
      `/orgs/${org.id}/chat/${chat.id}`
    );

    await t.deliverNotifications();
    expect(await channelOf(org.id)).toHaveLength(channel.length);
  });

  it("keeps an undelivered notification and retries it after the delay, recording it once", async () => {
    let now = new Date("2026-10-23T09:00:00.000Z");
    const disconnected = Object.assign(new Error("채널 연결 끊김"), {
      code: "ECONNRESET",
    });
    let down = true;
    const delivered: Notification[] = [];
    const flaky: NotificationChannel = {
      name: "flaky",
      async deliver(notification) {
        if (down) throw disconnected;
        delivered.push(notification);
      },
      // 보내기만 확인하는 채널이라 받을 답이 없다.
      listen: () => {},
      close: async () => {},
    };
    // 생성으로 깨어난 Lead는 Lead 대화 답장 없이 요청만 해, 알림은 승인 요청 하나다.
    const agents = scriptedAgents({ created: proposeScript });
    const t = await serveTest(owner, {
      runtime: agents.runtime,
      now: () => now,
      notificationChannels: [flaky],
    });
    const { awaitingApproval, outboxOf } = helpers(t);
    const warned = watchDiagnostics(owner, "warn");
    const org = await awaitingApproval(agents, "재시도 조직");
    await t.deliverNotifications();
    // 채널이 낸 글은 로그에도 남기지 않는다.
    const entry = only(await outboxOf(org.id), "the undelivered notification");
    expect(warned.seen()).toEqual([
      {
        event: "notifications.delivery-failed",
        fields: { notificationId: entry.id },
        cause: "ECONNRESET",
      },
    ]);
    expect(warned.text()).not.toContain("채널 연결 끊김");
    expect(entry).toMatchObject({
      kind: "approval_request",
      sourceId: org.approvalId,
      delivery: {
        status: "pending",
        attempts: 1,
        nextAttemptAt: new Date(now.getTime() + 1_000).toISOString(),
        lastError: "ECONNRESET",
      },
    });

    down = false;
    await t.deliverNotifications();
    expect(delivered).toEqual([]);
    now = new Date(now.getTime() + 1_000);
    await t.deliverNotifications();
    expect(delivered.map((n) => n.id)).toEqual([entry.id]);
    expect((await outboxOf(org.id))[0]?.delivery).toMatchObject({
      status: "sent",
      attempts: 2,
      sentAt: now.toISOString(),
    });
  });

  it("delivers after a restart what was stored but never sent", async () => {
    const off = new Error("꺼짐");
    const agents = scriptedAgents({ created: proposeScript });
    const t = await serveTest(owner, {
      runtime: agents.runtime,
      notificationChannels: [
        {
          name: "off",
          deliver: () => Promise.reject(off),
          listen: () => {},
          close: async () => {},
        },
      ],
    });
    const { awaitingApproval } = helpers(t);
    const org = await awaitingApproval(agents, "재시작 조직");
    await t.deliverNotifications();
    await t.stopServer();

    const first = t;
    const restarted = await owner.within(
      acquireServer(
        owner,
        {
          db: first.db,
          dataDir: first.dataDir,
          now: () => new Date(Date.now() + 60_000),
        },
        { what: "the restarted server" }
      ),
      "SERVER_START"
    );
    await restarted.deliverNotifications();
    const records = answered(
      await serverCalls(owner, () => restarted.url).request(
        "GET",
        "/api/channels/fake/messages"
      ),
      200,
      fakeChannelMessageSchema.array()
    ).filter((m) => m.organizationId === org.id);
    expect(records.map((m) => [m.kind, m.sourceId])).toEqual([
      ["approval_request", org.approvalId],
    ]);
  });

  it("an approval decision through the fake channel has the same effect as the dashboard's", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { awaitingApproval, channelOf, reply, organization, eventsOf } =
      helpers(t);
    const viaDashboard = await awaitingApproval(agents, "대시보드 조직");
    const viaChannel = await awaitingApproval(agents, "채널 조직");
    await t.deliverNotifications();

    answered(
      await t.request(
        "POST",
        `/api/organizations/${viaDashboard.id}/approvals/${viaDashboard.approvalId}/decision`,
        { decision: "approve" }
      ),
      200,
      approvalSchema
    );
    const message = messageIn(
      await channelOf(viaChannel.id),
      "approval_request"
    );
    expect(
      answered(
        await reply(message.id, { decision: "approve" }),
        200,
        approvalSchema
      )
    ).toMatchObject({
      id: viaChannel.approvalId,
      status: "approved",
    });
    await t.drain();

    const effects = async (org: { id: string; lead: { id: string } }) => {
      const detail = await organization(org.id);
      const decided = (await eventsOf(org.id)).filter(
        (e) => e.type === "approval.decided"
      );
      const wakes = agents
        .of(org.lead.id)
        .flatMap((r) => r.request.wakeReasons)
        .filter(
          (r): r is Extract<WakeReason, { kind: "approval_decision" }> =>
            r.kind === "approval_decision"
        );
      return {
        stage: detail.stage,
        roles: detail.agents.map((a) => a.role).sort(),
        decided: decided.map((e) => ({
          by: e.type === "approval.decided" && e.payload.by,
          decision: e.type === "approval.decided" && e.payload.decision,
        })),
        wakes: wakes.map((w) => w.decision),
      };
    };
    const expected = {
      stage: "researching",
      roles: ["lead", "worker", "worker"],
      decided: [{ by: "owner", decision: "approve" }],
      wakes: ["approve"],
    };
    expect(await effects(viaDashboard)).toEqual(expected);
    expect(await effects(viaChannel)).toEqual(expected);

    const lateReply = await reply(message.id, {
      decision: "reject",
      note: "늦음",
    });
    expect({ status: lateReply.status, body: lateReply.body }).toEqual({
      status: 409,
      body: { error: { code: "already_decided" } },
    });
    const lateDecision = await t.request(
      "POST",
      `/api/organizations/${viaChannel.id}/approvals/${viaChannel.approvalId}/decision`,
      { decision: "reject", note: "늦음" }
    );
    expect({ status: lateDecision.status, body: lateDecision.body }).toEqual({
      status: 409,
      body: { error: { code: "already_decided" } },
    });
    expect(await effects(viaChannel)).toEqual(expected);
  });

  it("a worker request decided through the fake channel adds the worker and wakes the Lead like the dashboard, without changes requested", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const {
      researching,
      say,
      addWorkerRequest,
      channelOf,
      reply,
      organization,
      eventsOf,
    } = helpers(t);
    const org = await researching(agents, "작업자 채널 조직");
    answered(
      await t.request("PUT", `/api/organizations/${org.id}/approval-policy`, {
        addWorker: true,
      }),
      200,
      organizationSchema
    );
    agents.queue(
      org.lead.id,
      calls({ tool: "add_worker", input: { role: "researcher" } })
    );
    await say(org.id, "작업자를 더 두세요");
    await t.drain();
    await t.deliverNotifications();
    const request = await addWorkerRequest(org.id);
    const message = messageIn(
      await channelOf(org.id),
      "approval_request",
      request.id
    );

    const notAllowedDecision = await reply(message.id, {
      decision: "request_changes",
      note: "다시",
    });
    expect({
      status: notAllowedDecision.status,
      body: notAllowedDecision.body,
    }).toEqual({
      status: 422,
      body: { error: { code: "decision_not_allowed" } },
    });
    expect(await reply(message.id, { decision: "approve" })).toMatchObject({
      status: 200,
      body: { id: request.id, status: "approved" },
    });
    await t.drain();
    const detail = await organization(org.id);
    expect(detail.stage).toBe("researching");
    expect(detail.agents.filter((a) => a.role === "worker")).toHaveLength(3);
    expect(
      (await eventsOf(org.id)).filter(
        (e) =>
          e.type === "approval.decided" &&
          e.payload.approvalId === request.id &&
          e.payload.by === "owner"
      )
    ).toHaveLength(1);
    expect(
      agents
        .of(org.lead.id)
        .flatMap((r) => r.request.wakeReasons)
        .filter(
          (r) =>
            r.kind === "approval_decision" && r.approvalKind === "add_worker"
        )
        .map((r) => r.kind === "approval_decision" && r.decision)
    ).toEqual(["approve"]);
  });

  it("refuses channel replies that are not an approval decision for a delivered approval request", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const {
      awaitingApproval,
      say,
      channelOf,
      reply,
      organization,
      approvalsOf,
    } = helpers(t);
    const org = await awaitingApproval(agents, "거부 조직");
    // 승인 대기 중에도 Lead는 대화에 답한다(Lead 메시지 알림).
    await say(org.id, "진행 상황을 알려 주세요");
    await t.drain();
    await t.deliverNotifications();
    const records = await channelOf(org.id);
    const approvalMessage = messageIn(records, "approval_request");
    const leadMessage = messageIn(records, "lead_message");

    const missingNote = await reply(approvalMessage.id, {
      decision: "reject",
    });
    expect(missingNote).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
    const extraField = await reply(approvalMessage.id, {
      decision: "approve",
      organizationId: org.id,
    });
    expect(extraField).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
    const wrongKind = await reply(leadMessage.id, { decision: "approve" });
    expect({ status: wrongKind.status, body: wrongKind.body }).toEqual({
      status: 422,
      body: { error: { code: "reply_not_allowed" } },
    });
    const noMessage = await reply("00000000-0000-4000-8000-000000000000", {
      decision: "approve",
    });
    expect({ status: noMessage.status, body: noMessage.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    const badId = await reply("not-a-uuid", { decision: "approve" });
    expect({ status: badId.status, body: badId.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    expect((await organization(org.id)).stage).toBe("awaiting_approval");
    expect((await approvalsOf(org.id))[0]?.status).toBe("pending");
  });
});

describe("channel replies", () => {
  /** 사용자가 새 대화로 말을 걸고 Lead가 그 대화에 답한 상태. 그 답의 가짜 채널 기록을 돌려준다. */
  async function leadAnsweredInNewConversation(
    t: ServedTest,
    agents: ReturnType<typeof scriptedAgents>,
    name: string
  ) {
    const { researching, channelOf } = helpers(t);
    const org = await researching(agents, name);
    const conversationId = answered(
      await t.request("POST", `/api/organizations/${org.id}/conversations`, {
        body: "새 주제로 이야기해요",
      }),
      201,
      startConversationResultSchema
    ).conversation.id;
    await t.drain();
    await t.deliverNotifications();
    const message = present(
      (await channelOf(org.id)).find(
        (m) =>
          m.kind === "lead_message" &&
          m.link.endsWith(`/chat/${conversationId}`)
      ),
      "the Lead's message of the new conversation"
    );
    return { org, conversationId, message };
  }

  it("puts a text reply to a Lead message into that message's conversation as a queued owner message", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { reply } = helpers(t);
    const { org, conversationId, message } =
      await leadAnsweredInNewConversation(t, agents, "답장 조직");
    const before = await chatMessages(t, org.id);

    const replied = await reply(message.id, { body: "좋아, 진행해" });
    expect(replied).toMatchObject({
      status: 201,
      body: {
        organizationId: org.id,
        conversationId,
        author: "owner",
        body: "좋아, 진행해",
        delivery: "next_run",
      },
    });
    await t.drain();
    expect(
      (await chatMessages(t, org.id, conversationId)).map((m) => m.body)
    ).toContain("좋아, 진행해");
    expect(await chatMessages(t, org.id)).toEqual(before);
    expect(
      agents
        .of(org.lead.id)
        .flatMap((r) => r.request.wakeReasons)
        .filter((r) => r.kind === "owner_message")
        .map((r) => r.kind === "owner_message" && r.body)
    ).toContain("좋아, 진행해");

    expect(
      await reply(message.id, {
        body: "멈추고 이것부터",
        delivery: "interrupt",
      })
    ).toMatchObject({ status: 201, body: { delivery: "interrupt" } });
  });

  it("decides a result submission like the dashboard and refuses a text reply to it", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const {
      researching,
      say,
      artifactOf,
      eventsOf,
      channelOf,
      reply,
      organization,
    } = helpers(t);
    const org = await researching(agents, "결과 채널 조직");
    agents.queue(
      org.lead.id,
      calls({
        tool: "create_task",
        input: { title: "오류 분류", assigneeAgentId: org.workers[0].id },
      })
    );
    await say(org.id, "작업을 맡겨 주세요");
    await t.drain();
    const artifact = await artifactOf(org.id);
    agents.queue(
      org.lead.id,
      calls({
        tool: "submit_result",
        input: { summary: "오류 유형 세 가지", artifactIds: [artifact.id] },
      })
    );
    await say(org.id, "결과를 정리해 주세요");
    await t.drain();
    await t.deliverNotifications();
    const message = messageIn(await channelOf(org.id), "result_submission");
    const eventCount = (await eventsOf(org.id)).length;

    const textReply = await reply(message.id, { body: "좋아요" });
    expect({ status: textReply.status, body: textReply.body }).toEqual({
      status: 422,
      body: { error: { code: "reply_not_allowed" } },
    });
    const missingNote = await reply(message.id, {
      decision: "request_changes",
    });
    expect(missingNote).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
    expect((await eventsOf(org.id)).length).toBe(eventCount);

    expect(await reply(message.id, { decision: "complete" })).toMatchObject({
      status: 200,
      body: { id: message.sourceId, status: "completed" },
    });
    expect((await organization(org.id)).stage).toBe("completed");
    const decided = await reply(message.id, { decision: "complete" });
    expect({ status: decided.status, body: decided.body }).toEqual({
      status: 409,
      body: { error: { code: "already_decided" } },
    });
  });

  it("settles concurrent dashboard and channel decisions on a result submission once", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const {
      researching,
      say,
      artifactOf,
      eventsOf,
      channelOf,
      reply,
      organization,
    } = helpers(t);
    const org = await researching(agents, "결과 동시 결정 조직");
    agents.queue(
      org.lead.id,
      calls({
        tool: "create_task",
        input: { title: "오류 분류", assigneeAgentId: org.workers[0].id },
      })
    );
    await say(org.id, "작업을 맡겨 주세요");
    await t.drain();
    const artifact = await artifactOf(org.id);
    agents.queue(
      org.lead.id,
      calls({
        tool: "submit_result",
        input: { summary: "오류 유형 세 가지", artifactIds: [artifact.id] },
      })
    );
    await say(org.id, "결과를 정리해 주세요");
    await t.drain();
    await t.deliverNotifications();
    const message = messageIn(await channelOf(org.id), "result_submission");
    const decideOnDashboard = (body: unknown) =>
      t.request(
        "POST",
        `/api/organizations/${org.id}/results/${message.sourceId}/decision`,
        body
      );
    const leadRuns = agents.of(org.lead.id).length;

    const results = await queuedOn(owner, t.db, { organization: org.id }, [
      () => decideOnDashboard({ decision: "complete" }),
      () => reply(message.id, { decision: "request_changes", note: "보강" }),
      () => reply(message.id, { decision: "complete" }),
      () => decideOnDashboard({ decision: "request_changes", note: "다시" }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 409, 409, 409]);
    for (const r of results.slice(1))
      expect({ status: r.status, body: r.body }).toEqual({
        status: 409,
        body: { error: { code: "already_decided" } },
      });
    await t.drain();

    expect(answered(results[0], 200, resultSubmissionSchema).status).toBe(
      "completed"
    );
    expect(
      (await eventsOf(org.id)).filter((e) => e.type === "result.decided")
    ).toHaveLength(1);
    expect((await organization(org.id)).stage).toBe("completed");
    expect(agents.of(org.lead.id)).toHaveLength(leadRuns);
  });

  it("refuses replies to failed runs, text replies to approval requests and replies in a closed organization, leaving nothing behind", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { awaitingApproval, say, channelOf, approvalsOf, eventsOf, reply } =
      helpers(t);
    const org = await awaitingApproval(agents, "거부 답 조직");
    await say(org.id, "진행 상황을 알려 주세요");
    await t.drain();
    agents.queue(org.lead.id, failing("가짜 프로바이더 사고"));
    await say(org.id, "실패해 보세요");
    await t.drain();
    await t.deliverNotifications();
    const records = await channelOf(org.id);
    const approvalMessage = messageIn(records, "approval_request");
    const failureMessage = messageIn(records, "run_failure");
    const leadMessage = messageIn(records, "lead_message");
    const notAllowed = {
      status: 422,
      body: { error: { code: "reply_not_allowed" } },
    };

    const refusedText = await reply(failureMessage.id, {
      body: "괜찮아요",
    });
    expect({ status: refusedText.status, body: refusedText.body }).toEqual(
      notAllowed
    );
    const refusedDecision = await reply(failureMessage.id, {
      decision: "approve",
    });
    expect({
      status: refusedDecision.status,
      body: refusedDecision.body,
    }).toEqual(notAllowed);
    const refusedApprovalText = await reply(approvalMessage.id, {
      body: "좋아, 진행해",
    });
    expect({
      status: refusedApprovalText.status,
      body: refusedApprovalText.body,
    }).toEqual(notAllowed);
    expect((await approvalsOf(org.id))[0]?.status).toBe("pending");

    answered(
      await t.request("POST", `/api/organizations/${org.id}/stop`),
      200,
      organizationSchema
    );
    const events = (await eventsOf(org.id)).length;
    const messages = (await chatMessages(t, org.id)).length;
    const closedText = await reply(leadMessage.id, {
      body: "아직 있나요",
    });
    expect({ status: closedText.status, body: closedText.body }).toEqual({
      status: 409,
      body: { error: { code: "organization_closed" } },
    });
    const closedDecision = await reply(approvalMessage.id, {
      decision: "approve",
    });
    expect({
      status: closedDecision.status,
      body: closedDecision.body,
    }).toEqual({
      status: 409,
      body: { error: { code: "organization_closed" } },
    });
    expect((await eventsOf(org.id)).length).toBe(events);
    expect((await chatMessages(t, org.id)).length).toBe(messages);
  });

  it("follows the dashboard's rules in a closed organization: a pending worker request can still be decided", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const {
      researching,
      say,
      addWorkerRequest,
      channelOf,
      reply,
      organization,
    } = helpers(t);
    const org = await researching(agents, "멈춘 작업자 조직");
    answered(
      await t.request("PUT", `/api/organizations/${org.id}/approval-policy`, {
        addWorker: true,
      }),
      200,
      organizationSchema
    );
    agents.queue(
      org.lead.id,
      calls({ tool: "add_worker", input: { role: "researcher" } })
    );
    await say(org.id, "작업자를 더 두세요");
    await t.drain();
    await t.deliverNotifications();
    const request = await addWorkerRequest(org.id);
    const message = messageIn(
      await channelOf(org.id),
      "approval_request",
      request.id
    );
    answered(
      await t.request("POST", `/api/organizations/${org.id}/stop`),
      200,
      organizationSchema
    );

    // 대시보드의 작업자 추가 결정은 단계와 상관없이 받으므로 채널도 같다.
    expect(await reply(message.id, { decision: "approve" })).toMatchObject({
      status: 200,
      body: { id: request.id, status: "approved" },
    });
    expect((await organization(org.id)).stage).toBe("stopped");
  });

  it("hands the channel an inlet that takes button and text replies without calling the server over HTTP, and logs each reply without its text", async () => {
    const delivered: Notification[] = [];
    let inlet: ChannelInlet | undefined;
    const phone: NotificationChannel = {
      name: "phone",
      async deliver(notification) {
        delivered.push(notification);
        return { appMessageId: `m-${delivered.length}` };
      },
      listen: (context) => {
        inlet = context.inlet;
      },
      close: async () => {},
    };
    const listener = http.createServer();
    const agents = scriptedAgents();
    const t = await serveTest(owner, {
      runtime: agents.runtime,
      notificationChannels: [phone],
      server: listener,
    });
    const { awaitingApproval, say, organization } = helpers(t);
    const org = await awaitingApproval(agents, "입구 조직");
    await say(org.id, "진행 상황을 알려 주세요");
    await t.drain();
    await t.deliverNotifications();
    const approvalNotice = present(
      delivered.find(
        (n) => n.kind === "approval_request" && n.organizationId === org.id
      ),
      "the delivered approval request"
    );
    const leadIndex = delivered.findIndex(
      (n) => n.kind === "lead_message" && n.organizationId === org.id
    );

    // 여기부터 서버가 받은 요청을 모두 적는다. 답장이 깨운 실행의 조직 도구 요청은 정상이다.
    const requested: string[] = [];
    listener.prependListener("request", (req) =>
      requested.push(`${req.method} ${req.url}`)
    );
    // 기록만 보는 엿보기다(출력을 바꾸지 않는다).
    const reply = present(inlet, "the inlet handed to the channel");
    const logged = watchDiagnostics(owner, "info");
    expect(
      await owner.step("NOTIFICATIONS_INLET_REPLY", () =>
        reply({
          to: null,
          answer: { kind: "text", input: { body: "아무에게나" } },
        })
      )
    ).toEqual({ kind: "refused", reason: "reply_not_allowed" });
    expect(
      await owner.step("NOTIFICATIONS_INLET_REPLY", () =>
        reply({
          to: { appMessageId: "m-없음" },
          answer: { kind: "text", input: { body: "누구세요" } },
        })
      )
    ).toEqual({ kind: "refused", reason: "not_found" });
    // 버튼은 값에 넣은 알림 ID로 답한다.
    expect(
      await owner.step("NOTIFICATIONS_INLET_REPLY", () =>
        reply({
          to: { notificationId: approvalNotice.id },
          answer: { kind: "decision", input: { decision: "approve" } },
        })
      )
    ).toMatchObject({
      kind: "ok",
      value: { id: approvalNotice.sourceId, status: "approved" },
    });
    // 글 답장은 adapter가 돌려준 앱 메시지 번호로 답한다.
    expect(
      await owner.step("NOTIFICATIONS_INLET_REPLY", () =>
        reply({
          to: { appMessageId: `m-${leadIndex + 1}` },
          answer: { kind: "text", input: { body: "비밀스러운 답장" } },
        })
      )
    ).toMatchObject({ kind: "ok", value: { body: "비밀스러운 답장" } });
    expect(logged.seen()).toEqual([
      {
        event: "channel.reply-handled",
        fields: {
          channel: "phone",
          notificationId: null,
          answer: "text",
          result: "refused",
          reason: "reply_not_allowed",
        },
      },
      {
        event: "channel.reply-handled",
        fields: {
          channel: "phone",
          notificationId: null,
          answer: "text",
          result: "refused",
          reason: "not_found",
        },
      },
      {
        event: "channel.reply-handled",
        fields: {
          channel: "phone",
          notificationId: approvalNotice.id,
          answer: "decision",
          result: "ok",
        },
      },
      {
        event: "channel.reply-handled",
        fields: {
          channel: "phone",
          notificationId: present(delivered[leadIndex], "the Lead's message")
            .id,
          answer: "text",
          result: "ok",
        },
      },
    ]);
    expect(logged.text()).not.toContain("비밀스러운");
    await t.drain();
    const isTool = (request: string) => request.includes(" /api/tools/");
    expect(requested.some(isTool)).toBe(true);
    expect(requested.filter((request) => !isTool(request))).toEqual([]);
    expect((await organization(org.id)).stage).toBe("researching");
  });

  it("refuses to start with more than one channel", async () => {
    const quiet = (name: string): NotificationChannel => ({
      name,
      deliver: async () => {},
      listen: () => {},
      close: async () => {},
    });
    // 듣기 전 실패라 정리는 끝을 확인하지 못하고 폴더를 남긴다(fail closed).
    const { driven, dataDir, cleanup } = await drivenWorkspace(
      owner,
      realClock,
      "process",
      "babojubot-workspaces-"
    );
    const database = await acquireTestDatabase(driven);
    const startFailure = await driven.rejection(
      acquireServer(
        driven,
        {
          db: database.db,
          dataDir,
          notificationChannels: [quiet("a"), quiet("b")],
        },
        { what: "the test server", startMayFail: true }
      ),
      "SERVER_START"
    );
    expect(startFailure).toEqual(
      failureOf(ServerStartRefused, {
        detail: { code: "NOTIFICATION_CHANNEL_COUNT", count: 2 },
      })
    );
    await expect(cleanup("passed")()).rejects.toEqual(
      failureOf(TestResourceFailure, {
        detail: {
          code: "END_UNCONFIRMED",
          what: "the test server",
          after: "start",
        },
        cause: failureOf(AggregateError, {
          errors: [
            sameAs(startFailure),
            failureOf(FailedStartEndFailure, {
              detail: {
                code: "NOT_LISTENED",
                what: "the test server",
              },
            }),
          ],
        }),
      })
    );
    // 정리의 실패가 일부러 낸 것뿐임을 확인했으니 남은 폴더를 이 파일의 소유자에 맡긴다.
    owner.adopt(dataDir);
    expect(entryState(dataDir)).toBe("present");
  });

  it("stops everything it started and closes the channel when the channel fails to start", async () => {
    const off = new Error("꺼짐");
    const agents = scriptedAgents({ created: proposeScript });
    const t = await serveTest(owner, {
      runtime: agents.runtime,
      notificationChannels: [
        {
          name: "off",
          deliver: () => Promise.reject(off),
          listen: () => {},
          close: async () => {},
        },
      ],
    });
    const { awaitingApproval } = helpers(t);
    await awaitingApproval(agents, "시작 실패 조직");
    await t.stopServer();
    const first = t;

    // 시계가 부를 때마다 10초씩 가서, 멈추지 않은 relay라면 주기 확인마다 재시도 예정이 지난 알림을 다시 보낸다.
    let tick = 0;
    const base = Date.now();
    let attempts = 0;
    let closed = 0;
    const tokenRefused = new Error("토큰 거부");
    const broken: NotificationChannel = {
      name: "broken",
      async deliver() {
        attempts++;
        throw off;
      },
      listen: () => {
        throw tokenRefused;
      },
      close: async () => {
        closed++;
      },
    };
    fakeClock(owner, { toFake: ["setInterval", "clearInterval"] });
    // 거절을 기대한다. 실패한 시작의 끝은 제품이 알린 끄기로 확인한다.
    const refusedStart = await owner.rejection(
      acquireServer(
        owner,
        {
          db: first.db,
          dataDir: first.dataDir,
          now: () => new Date(base + tick++ * 10_000),
          notificationChannels: [broken],
        },
        { what: "the server whose start should fail", startMayFail: true }
      ),
      "SERVER_START"
    );
    expect(refusedStart).toBe(tokenRefused);
    // 주기 확인이 남았다면 시간을 옮길 때 재시도 예정이 지난 알림을 다시 보낸다.
    expect(vi.getTimerCount()).toBe(0);
    const seen = attempts;
    vi.advanceTimersByTime(60_000);
    expect(attempts).toBe(seen);
    vi.useRealTimers();
    expect(closed).toBe(1);
  });

  // 끄기가 실패하면 시작은 원래 오류(원인)와 끄기의 실패를 함께 담아(`FailedStartCleanup`) 거절하고, 정리는 시작의 끝을 확인하지 못한
  // 것으로 둔다(fail closed). 포트가 비었는지는 본문이 들었던 주소의 연결 거부로 본다.
  it("still frees the port and reports the start error when closing the failed channel also throws", async () => {
    const { driven, dataDir, cleanup } = await drivenWorkspace(
      owner,
      realClock,
      "process",
      "babojubot-workspaces-"
    );
    const database = await acquireTestDatabase(driven);
    const refused = Object.assign(new Error("끊기 실패"), {
      code: "CHANNEL_CLOSE_FAILED",
    });
    const tokenRefused = new Error("토큰 거부");
    const listener = http.createServer();
    const heard: string[] = [];
    listener.once("listening", () => heard.push(listeningUrl(listener)));
    const failure = await driven.rejection(
      acquireServer(
        driven,
        {
          db: database.db,
          dataDir,
          server: listener,
          notificationChannels: [
            {
              name: "broken",
              deliver: async () => {},
              listen: () => {
                throw tokenRefused;
              },
              close: () => Promise.reject(refused),
            },
          ],
        },
        { what: "the server whose start should fail", startMayFail: true }
      ),
      "SERVER_START"
    );
    expect(failure).toEqual(
      failureOf(FailedStartCleanup, {
        cause: sameAs(tokenRefused),
        stopFailure: sameAs(refused),
      })
    );
    await confirmPortRefuses(
      driven,
      only(heard, "the address heard"),
      "the failed start"
    );
    await expect(cleanup("passed")()).rejects.toEqual(
      failureOf(TestResourceFailure, {
        detail: {
          code: "END_UNCONFIRMED",
          what: "the server whose start should fail",
          after: "start",
        },
        cause: failureOf(AggregateError, {
          errors: [
            sameAs(failure),
            failureOf(FailedStartEndFailure, {
              detail: {
                code: "CLEANUP_FAILED",
                what: "the server whose start should fail",
              },
            }),
          ],
        }),
      })
    );
    // 정리의 실패가 일부러 낸 것뿐임을 확인했으니 남은 폴더를 이 파일의 소유자에 맡긴다.
    owner.adopt(dataDir);
    expect(entryState(dataDir)).toBe("present");
  });
});

describe("Inbox", () => {
  it("lists every failed run, even after a later success, and keeps read and archive apart from the run", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching, say, runsOf, inboxOf, tidy } = helpers(t);
    const org = await researching(agents, "실패 조직");
    const other = await researching(agents, "다른 조직");
    agents.queue(
      org.lead.id,
      failing("첫 실패"),
      leadReplyScript,
      failing("두 번째 실패")
    );
    for (const body of ["하나", "둘", "셋"]) {
      await say(org.id, body);
      await t.drain();
    }
    const failed = (await runsOf(org.id))
      .filter((r) => r.status === "failed")
      .reverse();
    expect(failed).toHaveLength(2);

    const failures = (await inboxOf(org.id)).filter(
      (i) => i.kind === "run_failure"
    );
    expect(failures).toEqual(
      failed.map((run) => ({
        kind: "run_failure",
        organizationName: "실패 조직",
        agentName: "Research Lead",
        read: false,
        archived: false,
        run,
      }))
    );

    const stream = await t.subscribe({
      kind: "organization",
      organizationId: org.id,
    });
    const first = present(failed[0], "a failed run").id;
    expect(await tidy(org.id, "run_failure", first, { read: true })).toEqual({
      status: 200,
      body: { read: true, archived: false },
    });
    expect(await stream.next()).toMatchObject({
      type: "inbox_item.updated",
      payload: {
        by: "owner",
        kind: "run_failure",
        sourceId: first,
        read: true,
        archived: false,
      },
    });
    expect(
      await tidy(org.id, "run_failure", first, { archived: true })
    ).toMatchObject({ status: 200, body: { read: true, archived: true } });
    await stream.next();
    // 같은 값은 아무것도 남기지 않는다.
    expect(
      await tidy(org.id, "run_failure", first, { read: true, archived: true })
    ).toMatchObject({ status: 200, body: { read: true, archived: true } });
    // 앞의 두 변경이 남긴 Event 둘 뒤로 늘지 않았다.
    await stream.expectNoEvents(2);
    await owner.end(stream);

    const [archived, unread] = (await inboxOf(org.id)).filter(
      (i) => i.kind === "run_failure"
    );
    expect(archived).toMatchObject({ read: true, archived: true });
    expect(unread).toMatchObject({ read: false, archived: false });
    expect((await runsOf(org.id)).find((r) => r.id === first)?.status).toBe(
      "failed"
    );

    const foreign = await tidy(other.id, "run_failure", first, {
      read: true,
    });
    expect({ status: foreign.status, body: foreign.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    const completed = present(
      (await runsOf(org.id)).find((r) => r.status === "completed"),
      "a completed run"
    );
    const completedTidy = await tidy(org.id, "run_failure", completed.id, {
      read: true,
    });
    expect({
      status: completedTidy.status,
      body: completedTidy.body,
    }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    const wrongKind = await tidy(org.id, "task", first, { read: true });
    expect({ status: wrongKind.status, body: wrongKind.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    const emptyUpdate = await tidy(org.id, "run_failure", first, {});
    expect(emptyUpdate).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
    const wrongType = await tidy(org.id, "run_failure", first, {
      read: "yes",
    });
    expect(wrongType).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
  });

  it("reading a pending approval request leaves the decision, the stage and the Lead alone, archiving it is refused until it is decided, and it stays after the decision", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { awaitingApproval, runsOf, tidy, inboxOf, organization } =
      helpers(t);
    const org = await awaitingApproval(agents, "보관 조직");
    const runsBefore = (await runsOf(org.id)).length;

    // 다른 조직의 원본과 없는 원본은 보관 여부를 따지기 전에 찾을 수 없다.
    const other = answered(
      await t.request("POST", "/api/organizations", {
        name: "다른 보관 조직",
        ...goal,
      }),
      201,
      organizationDetailSchema
    );
    const foreign = await tidy(other.id, "approval", org.approvalId, {
      archived: true,
    });
    expect({ status: foreign.status, body: foreign.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    const missing = await tidy(org.id, "approval", randomUUID(), {
      archived: true,
    });
    expect({ status: missing.status, body: missing.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });

    const archiveRefused = await tidy(org.id, "approval", org.approvalId, {
      read: true,
      archived: true,
    });
    expect({
      status: archiveRefused.status,
      body: archiveRefused.body,
    }).toEqual({
      status: 422,
      body: { error: { code: "archive_not_allowed" } },
    });
    expect(await inboxOf(org.id)).toEqual([
      expect.objectContaining({
        kind: "approval",
        read: false,
        archived: false,
      }),
    ]);

    expect(
      await tidy(org.id, "approval", org.approvalId, { read: true })
    ).toMatchObject({ status: 200, body: { read: true, archived: false } });
    await t.drain();
    expect(await inboxOf(org.id)).toEqual([
      expect.objectContaining({
        kind: "approval",
        read: true,
        archived: false,
        approval: expect.objectContaining({
          id: org.approvalId,
          status: "pending",
        }),
      }),
    ]);
    expect((await organization(org.id)).stage).toBe("awaiting_approval");
    expect(await runsOf(org.id)).toHaveLength(runsBefore);

    answered(
      await t.request(
        "POST",
        `/api/organizations/${org.id}/approvals/${org.approvalId}/decision`,
        { decision: "approve" }
      ),
      200,
      approvalSchema
    );
    const [decided] = await inboxOf(org.id);
    expect(decided).toMatchObject({
      kind: "approval",
      read: true,
      archived: false,
      approval: { id: org.approvalId, status: "approved" },
    });
    expect(needsAttention(present(decided, "the decided item"))).toBe(false);

    expect(
      await tidy(org.id, "approval", org.approvalId, { archived: true })
    ).toMatchObject({ status: 200, body: { read: true, archived: true } });
    expect(await inboxOf(org.id)).toEqual([
      expect.objectContaining({
        archived: true,
        approval: expect.objectContaining({ status: "approved" }),
      }),
    ]);
    expect(
      await tidy(org.id, "approval", org.approvalId, { archived: false })
    ).toMatchObject({ status: 200, body: { read: true, archived: false } });

    answered(
      await t.request("POST", `/api/organizations/${org.id}/stop`, {}),
      200,
      organizationSchema
    );
    expect(await inboxOf(org.id)).toEqual([
      expect.objectContaining({
        approval: expect.objectContaining({
          id: org.approvalId,
          status: "approved",
        }),
      }),
    ]);
  });

  it("shows a decided item nobody organized as read, and archiving it keeps it read", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { awaitingApproval, inboxOf, tidy } = helpers(t);
    const org = await awaitingApproval(agents, "정리하지 않은 조직");
    answered(
      await t.request(
        "POST",
        `/api/organizations/${org.id}/approvals/${org.approvalId}/decision`,
        { decision: "reject", note: "범위를 줄여 주세요" }
      ),
      200,
      approvalSchema
    );
    await t.drain();
    const rejected = (await inboxOf(org.id)).find(
      (i) => i.kind === "approval" && i.approval.id === org.approvalId
    );
    expect(rejected).toMatchObject({
      read: true,
      archived: false,
      approval: { status: "rejected" },
    });
    expect(
      await tidy(org.id, "approval", org.approvalId, { archived: true })
    ).toMatchObject({ status: 200, body: { read: true, archived: true } });
  });
});
