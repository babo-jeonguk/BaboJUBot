import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  type ChannelInlet,
  type NotificationChannel,
  approvalSummaryListSchema,
  fakeChannelMessagesSchema,
  inboxSchema,
  needsAttention,
  organizationDetailSchema,
  outboxSchema,
  resultSubmissionSummaryListSchema,
  runSummaryListSchema,
  type Notification,
  type WakeReason,
} from "@babojubot/contracts";
import { leadReplyScript } from "@babojubot/runtime";
import { acquireTestDatabase } from "@babojubot/db/testing";
import { describe, expect, it, vi } from "vitest";
import {
  chatMessages,
  chatMessagesSteps,
  calls,
  createSteps,
  goal,
  proposeScript,
  researchingSteps,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import {
  acquireServer,
  drivenWorkspace,
  fakeClock,
  serverStartMs,
  serverStopMs,
  serverTestMs,
  servedReleaseMs,
  serveTest,
  serverCalls,
  confirmPortRefuses,
  type ServedTest,
} from "./support.ts";
import { FailedStartCleanup } from "../src/index.ts";
import {
  TestResourceFailure,
  failureOf,
  testFolders,
  ownedSpy,
} from "@babojubot/process/testing";

/** 이 파일의 시험 자원(DB·작업 폴더·서버·엿보기) 소유자. */
const owner = testFolders();

/** 시험 서버 하나에 묶은 조회·변경 helper. 시험마다 그 시험의 서버로 만든다. 하나마다 서버 작업 하나다. */
function helpers(t: ServedTest) {
  const served = serverHelpers(() => t);
  const { get } = served;

  const outboxOf = async (orgId: string) =>
    outboxSchema
      .parse(await get("/api/notifications"))
      .filter((e) => e.organizationId === orgId);
  const channelOf = async (orgId: string) =>
    fakeChannelMessagesSchema
      .parse(await get("/api/channels/fake/messages"))
      .filter((m) => m.organizationId === orgId);
  const inboxOf = async (orgId: string) =>
    inboxSchema
      .parse(await get("/api/inbox"))
      .filter(
        (i) =>
          (i.kind === "approval"
            ? i.approval.organizationId
            : i.kind === "result_submission"
              ? i.submission.organizationId
              : i.run.organizationId) === orgId
      );
  const organization = async (orgId: string) =>
    organizationDetailSchema.parse(await get(`/api/organizations/${orgId}`));
  const approvalsOf = async (orgId: string) =>
    approvalSummaryListSchema.parse(
      await get(`/api/organizations/${orgId}/approvals`)
    );
  const runsOf = async (orgId: string) =>
    runSummaryListSchema.parse(await get(`/api/organizations/${orgId}/runs`));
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
    const lead = org.agents.find((a) => a.role === "lead")!;
    agents.queue(lead.id, leadReplyScript);
    const [approval] = await approvalsOf(org.id);
    return { id: org.id, lead, approvalId: approval!.id };
  }

  return {
    ...served,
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

/** `awaitingApproval`이 차례로 기다리는 서버 작업 수: `create`와 승인 목록 조회. */
const awaitingApprovalSteps = createSteps + 1;

describe("notification outbox and fake channel", () => {
  it(
    "queues Lead messages, both kinds of approval request, result submissions and failed runs, and the fake channel records each once",
    async () => {
      const agents = scriptedAgents();
      const t = await serveTest(owner, { runtime: agents.runtime });
      const {
        get,
        say,
        tasksOf,
        taskDetail,
        researching,
        outboxOf,
        channelOf,
        approvalsOf,
        runsOf,
        tidy,
      } = helpers(t);
      // 초기 연구 승인 요청 → 승인 → Lead 답장(Lead 메시지).
      const org = await researching(agents, "알림 조직");
      // 작업자 추가 승인 요청.
      expect(
        (
          await t.request(
            "PUT",
            `/api/organizations/${org.id}/approval-policy`,
            {
              addWorker: true,
            }
          )
        ).status
      ).toBe(200);
      agents.queue(
        org.lead.id,
        calls({ tool: "add_worker", input: { role: "researcher" } })
      );
      await say(org.id, "작업자를 더 두세요");
      await t.drain();
      // 실패한 실행 시도.
      agents.queue(org.lead.id, failing("가짜 프로바이더 사고"));
      await say(org.id, "실패해 보세요");
      await t.drain();
      // 결과 제출(근거 산출물을 남긴 작업 뒤).
      agents.queue(
        org.lead.id,
        calls({
          tool: "create_task",
          input: { title: "오류 분류", assigneeAgentId: org.workers[0]!.id },
        })
      );
      await say(org.id, "작업을 맡겨 주세요");
      await t.drain();
      const [task] = await tasksOf(org.id);
      const [artifact] = (await taskDetail(org.id, task!.id)).artifacts;
      agents.queue(
        org.lead.id,
        calls({
          tool: "submit_result",
          input: { summary: "오류 유형 세 가지", artifactIds: [artifact!.id] },
        })
      );
      await say(org.id, "결과를 정리해 주세요");
      await t.drain();
      await t.deliverNotifications();

      const approvals = await approvalsOf(org.id);
      const [submission] = resultSubmissionSummaryListSchema.parse(
        await get(`/api/organizations/${org.id}/results`)
      );
      // 결정을 기다리는 결과 제출도 보관할 수 없다.
      expect(
        await tidy(org.id, "result_submission", submission!.id, {
          archived: true,
        })
      ).toMatchObject({
        status: 422,
        body: { error: { code: "archive_not_allowed" } },
      });
      const failed = (await runsOf(org.id)).filter(
        (r) => r.status === "failed"
      );
      const leadMessages = (await chatMessages(t, org.id)).filter(
        (m) => m.author === "agent"
      );
      expect(failed).toHaveLength(1);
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
      expect(sourcesOf("result_submission")).toEqual([submission!.id]);
      expect(sourcesOf("run_failure")).toEqual([failed[0]!.id]);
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
      const recordOf = (kind: string) => channel.find((m) => m.kind === kind)!;
      expect(recordOf("run_failure")).toMatchObject({
        organizationName: "알림 조직",
        title: "실행 시도 실패",
        body: "Research Lead: 가짜 프로바이더 사고",
        link: `/inbox/${org.id}/run_failure/${failed[0]!.id}`,
      });
      expect(recordOf("result_submission")).toMatchObject({
        body: "오류 유형 세 가지",
        link: `/inbox/${org.id}/result_submission/${submission!.id}`,
      });
      expect(
        channel
          .filter((m) => m.kind === "approval_request")
          .map((m) => m.title)
          .sort()
      ).toEqual(["작업자 추가 승인 요청", "초기 연구 승인 요청"]);
      // 알림을 누르면 Inbox 상세(요약)가 열린다. Lead 메시지는 Inbox 항목이 아니라 대화로 간다.
      for (const m of channel.filter((m) => m.kind === "approval_request"))
        expect(m.link).toBe(`/inbox/${org.id}/approval/${m.sourceId}`);
      // 이 조직의 Lead 메시지는 모두 기본 대화에 있다.
      const [chat] = (await get(
        `/api/organizations/${org.id}/conversations`
      )) as {
        id: string;
      }[];
      expect(recordOf("lead_message").link).toBe(
        `/orgs/${org.id}/chat/${chat!.id}`
      );

      // 다시 보내도 전송 기록은 늘지 않는다.
      await t.deliverNotifications();
      expect(await channelOf(org.id)).toHaveLength(channel.length);
    },
    serverTestMs(researchingSteps + chatMessagesSteps + 21)
  );

  it(
    "keeps an undelivered notification and retries it after the delay, recording it once",
    async () => {
      let now = new Date("2026-10-23T09:00:00.000Z");
      let down = true;
      const delivered: Notification[] = [];
      const flaky: NotificationChannel = {
        name: "flaky",
        async deliver(notification) {
          if (down) throw new Error("채널 연결 끊김");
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
      const org = await awaitingApproval(agents, "재시도 조직");
      await t.deliverNotifications();
      const [entry] = await outboxOf(org.id);
      expect(entry).toMatchObject({
        kind: "approval_request",
        sourceId: org.approvalId,
        delivery: {
          status: "pending",
          attempts: 1,
          nextAttemptAt: new Date(now.getTime() + 1_000).toISOString(),
          lastError: "채널 연결 끊김",
        },
      });

      down = false;
      await t.deliverNotifications();
      expect(delivered).toEqual([]);
      now = new Date(now.getTime() + 1_000);
      await t.deliverNotifications();
      expect(delivered.map((n) => n.id)).toEqual([entry!.id]);
      expect((await outboxOf(org.id))[0]!.delivery).toMatchObject({
        status: "sent",
        attempts: 2,
        sentAt: now.toISOString(),
      });
    },
    serverTestMs(awaitingApprovalSteps + 5)
  );

  it(
    "delivers after a restart what was stored but never sent",
    async () => {
      const agents = scriptedAgents({ created: proposeScript });
      const t = await serveTest(owner, {
        runtime: agents.runtime,
        notificationChannels: [
          {
            name: "off",
            deliver: () => Promise.reject(new Error("꺼짐")),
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
      // 다시 띄운 서버는 시험 서버의 DB와 작업 폴더를 쓴다. 소유자는 늦게 얻은 이 서버를 먼저 끄고, 둘 다 끈 것을 확인한 뒤에만 DB와 폴더를 지운다.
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
        serverStartMs,
        "the restarted server did not start"
      );
      await restarted.deliverNotifications();
      const { body } = await serverCalls(owner, () => restarted.url).request(
        "GET",
        "/api/channels/fake/messages"
      );
      const records = fakeChannelMessagesSchema
        .parse(body)
        .filter((m) => m.organizationId === org.id);
      expect(records.map((m) => [m.kind, m.sourceId])).toEqual([
        ["approval_request", org.approvalId],
      ]);
    },
    serverTestMs(awaitingApprovalSteps + 3) + serverStopMs + serverStartMs
  );

  it(
    "an approval decision through the fake channel has the same effect as the dashboard's",
    async () => {
      const agents = scriptedAgents();
      const t = await serveTest(owner, { runtime: agents.runtime });
      const { awaitingApproval, channelOf, reply, organization, eventsOf } =
        helpers(t);
      const viaDashboard = await awaitingApproval(agents, "대시보드 조직");
      const viaChannel = await awaitingApproval(agents, "채널 조직");
      await t.deliverNotifications();

      expect(
        (
          await t.request(
            "POST",
            `/api/organizations/${viaDashboard.id}/approvals/${viaDashboard.approvalId}/decision`,
            { decision: "approve" }
          )
        ).status
      ).toBe(200);
      const message = (await channelOf(viaChannel.id)).find(
        (m) => m.kind === "approval_request"
      )!;
      const replied = await reply(message.id, { decision: "approve" });
      expect(replied.status).toBe(200);
      expect(replied.body).toMatchObject({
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

      // 이미 결정한 요청은 채널로도 대시보드로도 다시 결정되지 않는다.
      expect(
        await reply(message.id, { decision: "reject", note: "늦음" })
      ).toMatchObject({
        status: 409,
        body: { error: { code: "already_decided" } },
      });
      expect(
        (
          await t.request(
            "POST",
            `/api/organizations/${viaChannel.id}/approvals/${viaChannel.approvalId}/decision`,
            { decision: "reject", note: "늦음" }
          )
        ).status
      ).toBe(409);
      expect(await effects(viaChannel)).toEqual(expected);
    },
    serverTestMs(2 * awaitingApprovalSteps + 13)
  );

  it(
    "a worker request decided through the fake channel adds the worker and wakes the Lead like the dashboard, without changes requested",
    async () => {
      const agents = scriptedAgents();
      const t = await serveTest(owner, { runtime: agents.runtime });
      const {
        researching,
        say,
        approvalsOf,
        channelOf,
        reply,
        organization,
        eventsOf,
      } = helpers(t);
      const org = await researching(agents, "작업자 채널 조직");
      await t.request("PUT", `/api/organizations/${org.id}/approval-policy`, {
        addWorker: true,
      });
      agents.queue(
        org.lead.id,
        calls({ tool: "add_worker", input: { role: "researcher" } })
      );
      await say(org.id, "작업자를 더 두세요");
      await t.drain();
      await t.deliverNotifications();
      const request = (await approvalsOf(org.id)).find(
        (a) => a.kind === "add_worker"
      )!;
      const message = (await channelOf(org.id)).find(
        (m) => m.kind === "approval_request" && m.sourceId === request.id
      )!;

      // 작업자 추가에는 수정 요청이 없다는 대시보드 명령의 거부가 그대로 돌아온다.
      expect(
        await reply(message.id, { decision: "request_changes", note: "다시" })
      ).toMatchObject({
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
    },
    serverTestMs(researchingSteps + 11)
  );

  it(
    "refuses channel replies that are not an approval decision for a delivered approval request",
    async () => {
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
      const approvalMessage = records.find(
        (m) => m.kind === "approval_request"
      )!;
      const leadMessage = records.find((m) => m.kind === "lead_message")!;

      // 결정 입력 계약 그대로: 사유 없는 반려, 다른 조직을 가리키려는 추가 필드는 받지 않는다.
      expect(
        (await reply(approvalMessage.id, { decision: "reject" })).status
      ).toBe(422);
      expect(
        (
          await reply(approvalMessage.id, {
            decision: "approve",
            organizationId: org.id,
          })
        ).status
      ).toBe(422);
      expect(
        await reply(leadMessage.id, { decision: "approve" })
      ).toMatchObject({
        status: 422,
        body: { error: { code: "reply_not_allowed" } },
      });
      expect(
        (
          await reply("00000000-0000-4000-8000-000000000000", {
            decision: "approve",
          })
        ).status
      ).toBe(404);
      expect((await reply("not-a-uuid", { decision: "approve" })).status).toBe(
        404
      );
      expect((await organization(org.id)).stage).toBe("awaiting_approval");
      expect((await approvalsOf(org.id))[0]!.status).toBe("pending");
    },
    serverTestMs(awaitingApprovalSteps + 11)
  );
});

describe("channel replies", () => {
  /** `leadAnsweredInNewConversation`이 차례로 기다리는 서버 작업 수: `researching`, 새 대화 요청, `drain`, 알림 보내기, 채널 기록 조회. */
  const leadAnsweredInNewConversationSteps = researchingSteps + 4;
  /** 사용자가 새 대화로 말을 걸고 Lead가 그 대화에 답한 상태. 그 답의 가짜 채널 기록을 돌려준다. */
  async function leadAnsweredInNewConversation(
    t: ServedTest,
    agents: ReturnType<typeof scriptedAgents>,
    name: string
  ) {
    const { researching, channelOf } = helpers(t);
    const org = await researching(agents, name);
    const started = await t.request(
      "POST",
      `/api/organizations/${org.id}/conversations`,
      { body: "새 주제로 이야기해요" }
    );
    expect(started.status).toBe(201);
    const conversationId = (started.body as { conversation: { id: string } })
      .conversation.id;
    await t.drain();
    await t.deliverNotifications();
    const message = (await channelOf(org.id)).find(
      (m) =>
        m.kind === "lead_message" && m.link.endsWith(`/chat/${conversationId}`)
    )!;
    expect(message).toBeDefined();
    return { org, conversationId, message };
  }

  it(
    "puts a text reply to a Lead message into that message's conversation as a queued owner message",
    async () => {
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
      // 기본 대화에는 들어가지 않는다.
      expect(await chatMessages(t, org.id)).toEqual(before);
      expect(
        agents
          .of(org.lead.id)
          .flatMap((r) => r.request.wakeReasons)
          .filter((r) => r.kind === "owner_message")
          .map((r) => r.kind === "owner_message" && r.body)
      ).toContain("좋아, 진행해");

      // 대시보드처럼 중단하고 보내기도 고를 수 있다.
      expect(
        await reply(message.id, {
          body: "멈추고 이것부터",
          delivery: "interrupt",
        })
      ).toMatchObject({ status: 201, body: { delivery: "interrupt" } });
    },
    serverTestMs(leadAnsweredInNewConversationSteps + 3 * chatMessagesSteps + 3)
  );

  it(
    "decides a result submission like the dashboard and refuses a text reply to it",
    async () => {
      const agents = scriptedAgents();
      const t = await serveTest(owner, { runtime: agents.runtime });
      const {
        researching,
        say,
        tasksOf,
        taskDetail,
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
          input: { title: "오류 분류", assigneeAgentId: org.workers[0]!.id },
        })
      );
      await say(org.id, "작업을 맡겨 주세요");
      await t.drain();
      const [task] = await tasksOf(org.id);
      const [artifact] = (await taskDetail(org.id, task!.id)).artifacts;
      agents.queue(
        org.lead.id,
        calls({
          tool: "submit_result",
          input: { summary: "오류 유형 세 가지", artifactIds: [artifact!.id] },
        })
      );
      await say(org.id, "결과를 정리해 주세요");
      await t.drain();
      await t.deliverNotifications();
      const message = (await channelOf(org.id)).find(
        (m) => m.kind === "result_submission"
      )!;
      const eventCount = (await eventsOf(org.id)).length;

      expect(await reply(message.id, { body: "좋아요" })).toMatchObject({
        status: 422,
        body: { error: { code: "reply_not_allowed" } },
      });
      // 수정 요청의 의견 필수는 대시보드와 같다.
      expect(
        (await reply(message.id, { decision: "request_changes" })).status
      ).toBe(422);
      expect((await eventsOf(org.id)).length).toBe(eventCount);

      expect(await reply(message.id, { decision: "complete" })).toMatchObject({
        status: 200,
        body: { id: message.sourceId, status: "completed" },
      });
      expect((await organization(org.id)).stage).toBe("completed");
      // 이미 한 결정은 대시보드처럼 다시 하지 않는다.
      expect(await reply(message.id, { decision: "complete" })).toMatchObject({
        status: 409,
        body: { error: { code: "already_decided" } },
      });
    },
    serverTestMs(researchingSteps + 15)
  );

  it(
    "settles concurrent dashboard and channel decisions on a result submission once",
    async () => {
      const agents = scriptedAgents();
      const t = await serveTest(owner, { runtime: agents.runtime });
      const {
        researching,
        say,
        tasksOf,
        taskDetail,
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
          input: { title: "오류 분류", assigneeAgentId: org.workers[0]!.id },
        })
      );
      await say(org.id, "작업을 맡겨 주세요");
      await t.drain();
      const [task] = await tasksOf(org.id);
      const [artifact] = (await taskDetail(org.id, task!.id)).artifacts;
      agents.queue(
        org.lead.id,
        calls({
          tool: "submit_result",
          input: { summary: "오류 유형 세 가지", artifactIds: [artifact!.id] },
        })
      );
      await say(org.id, "결과를 정리해 주세요");
      await t.drain();
      await t.deliverNotifications();
      const message = (await channelOf(org.id)).find(
        (m) => m.kind === "result_submission"
      )!;
      const decideOnDashboard = (body: unknown) =>
        t.request(
          "POST",
          `/api/organizations/${org.id}/results/${message.sourceId}/decision`,
          body
        );
      const leadRuns = agents.of(org.lead.id).length;

      const results = await Promise.all([
        decideOnDashboard({ decision: "complete" }),
        reply(message.id, { decision: "request_changes", note: "보강" }),
        reply(message.id, { decision: "complete" }),
        decideOnDashboard({ decision: "request_changes", note: "다시" }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
      for (const r of results.filter((r) => r.status === 409))
        expect(r.body).toEqual({ error: { code: "already_decided" } });
      await t.drain();

      const winner = results.find((r) => r.status === 200)!.body as {
        status: string;
      };
      expect(
        (await eventsOf(org.id)).filter((e) => e.type === "result.decided")
      ).toHaveLength(1);
      // 최종 완료면 조직이 끝나 Lead가 깨지 않고, 수정 요청이면 Lead가 한 번 깬다.
      expect((await organization(org.id)).stage).toBe(
        winner.status === "completed" ? "completed" : "researching"
      );
      expect(agents.of(org.lead.id).length - leadRuns).toBe(
        winner.status === "completed" ? 0 : 1
      );
    },
    serverTestMs(researchingSteps + 12)
  );

  it(
    "refuses replies to failed runs, text replies to approval requests and replies in a closed organization, leaving nothing behind",
    async () => {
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
      const approvalMessage = records.find(
        (m) => m.kind === "approval_request"
      )!;
      const failureMessage = records.find((m) => m.kind === "run_failure")!;
      const leadMessage = records.find((m) => m.kind === "lead_message")!;
      const notAllowed = {
        status: 422,
        body: { error: { code: "reply_not_allowed" } },
      };

      expect(
        await reply(failureMessage.id, { body: "괜찮아요" })
      ).toMatchObject(notAllowed);
      expect(
        await reply(failureMessage.id, { decision: "approve" })
      ).toMatchObject(notAllowed);
      expect(
        await reply(approvalMessage.id, { body: "좋아, 진행해" })
      ).toMatchObject(notAllowed);
      expect((await approvalsOf(org.id))[0]!.status).toBe("pending");

      expect(
        (await t.request("POST", `/api/organizations/${org.id}/stop`)).status
      ).toBe(200);
      const events = (await eventsOf(org.id)).length;
      const messages = (await chatMessages(t, org.id)).length;
      expect(
        await reply(leadMessage.id, { body: "아직 있나요" })
      ).toMatchObject({
        status: 409,
        body: { error: { code: "organization_closed" } },
      });
      expect(
        await reply(approvalMessage.id, { decision: "approve" })
      ).toMatchObject({
        status: 409,
        body: { error: { code: "organization_closed" } },
      });
      expect((await eventsOf(org.id)).length).toBe(events);
      expect((await chatMessages(t, org.id)).length).toBe(messages);
    },
    serverTestMs(awaitingApprovalSteps + 2 * chatMessagesSteps + 15)
  );

  it(
    "follows the dashboard's rules in a closed organization: a pending worker request can still be decided",
    async () => {
      const agents = scriptedAgents();
      const t = await serveTest(owner, { runtime: agents.runtime });
      const { researching, say, approvalsOf, channelOf, reply, organization } =
        helpers(t);
      const org = await researching(agents, "멈춘 작업자 조직");
      await t.request("PUT", `/api/organizations/${org.id}/approval-policy`, {
        addWorker: true,
      });
      agents.queue(
        org.lead.id,
        calls({ tool: "add_worker", input: { role: "researcher" } })
      );
      await say(org.id, "작업자를 더 두세요");
      await t.drain();
      await t.deliverNotifications();
      const request = (await approvalsOf(org.id)).find(
        (a) => a.kind === "add_worker"
      )!;
      const message = (await channelOf(org.id)).find(
        (m) => m.kind === "approval_request" && m.sourceId === request.id
      )!;
      expect(
        (await t.request("POST", `/api/organizations/${org.id}/stop`)).status
      ).toBe(200);

      // 대시보드의 작업자 추가 결정은 단계와 상관없이 받으므로(#58) 채널도 같다.
      expect(await reply(message.id, { decision: "approve" })).toMatchObject({
        status: 200,
        body: { id: request.id, status: "approved" },
      });
      expect((await organization(org.id)).stage).toBe("stopped");
    },
    serverTestMs(researchingSteps + 9)
  );

  it(
    "hands the channel an inlet that takes button and text replies without calling the server over HTTP, and logs each reply without its text",
    async () => {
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
      const agents = scriptedAgents();
      const t = await serveTest(owner, {
        runtime: agents.runtime,
        notificationChannels: [phone],
      });
      const { awaitingApproval, say, organization } = helpers(t);
      const org = await awaitingApproval(agents, "입구 조직");
      await say(org.id, "진행 상황을 알려 주세요");
      await t.drain();
      await t.deliverNotifications();
      const approvalNotice = delivered.find(
        (n) => n.kind === "approval_request" && n.organizationId === org.id
      )!;
      const leadIndex = delivered.findIndex(
        (n) => n.kind === "lead_message" && n.organizationId === org.id
      );

      const fetched = ownedSpy(owner, () => vi.spyOn(globalThis, "fetch"));
      // 기록만 보는 엿보기다(출력을 바꾸지 않는다).
      const logged = ownedSpy(owner, () => vi.spyOn(console, "info"));
      // 어느 알림도 가리키지 않는 글은 받지 않는다.
      expect(
        await inlet!({
          to: null,
          answer: { kind: "text", input: { body: "아무에게나" } },
        })
      ).toEqual({ kind: "refused", reason: "reply_not_allowed" });
      // 다른 채널의 앱 메시지 번호처럼 모르는 번호도 받지 않는다.
      expect(
        await inlet!({
          to: { appMessageId: "m-없음" },
          answer: { kind: "text", input: { body: "누구세요" } },
        })
      ).toEqual({ kind: "refused", reason: "not_found" });
      // 버튼은 값에 넣은 알림 ID로 답한다.
      expect(
        await inlet!({
          to: { notificationId: approvalNotice.id },
          answer: { kind: "decision", input: { decision: "approve" } },
        })
      ).toMatchObject({
        kind: "ok",
        value: { id: approvalNotice.sourceId, status: "approved" },
      });
      // 글 답장은 adapter가 돌려준 앱 메시지 번호로 답한다.
      expect(
        await inlet!({
          to: { appMessageId: `m-${leadIndex + 1}` },
          answer: { kind: "text", input: { body: "비밀스러운 답장" } },
        })
      ).toMatchObject({ kind: "ok", value: { body: "비밀스러운 답장" } });
      expect(fetched).not.toHaveBeenCalled();

      const lines = logged.mock.calls.map((c) => String(c[0]));
      expect(lines).toEqual([
        "[channel] phone notification=- answer=text refused=reply_not_allowed",
        "[channel] phone notification=- answer=text refused=not_found",
        `[channel] phone notification=${approvalNotice.id} answer=decision accepted`,
        `[channel] phone notification=${delivered[leadIndex]!.id} answer=text accepted`,
      ]);
      expect(lines.join("\n")).not.toContain("비밀스러운");
      fetched.mockRestore();
      logged.mockRestore();
      await t.drain();
      expect((await organization(org.id)).stage).toBe("researching");
    },
    serverTestMs(awaitingApprovalSteps + 9)
  );

  it(
    "refuses to start with more than one channel",
    async () => {
      const quiet = (name: string): NotificationChannel => ({
        name,
        deliver: async () => {},
        listen: () => {},
        close: async () => {},
      });
      // 거절을 기대한다. 그 시작은 아무것도 열기 전에 거절한다. 듣기 전 실패라 정리는 끝을 확인하지 못하고 폴더를 남긴다(fail closed).
      const { driven, dataDir } = await drivenWorkspace(
        "babojubot-workspaces-",
        { kept: true }
      );
      await expect(
        serveTest(driven, {
          dataDir,
          notificationChannels: [quiet("a"), quiet("b")],
          startMayFail: true,
        })
      ).rejects.toThrow("exactly one notification channel");
      await expect(driven.cleanup()).rejects.toEqual(
        failureOf(TestResourceFailure, {
          detail: {
            code: "END_UNCONFIRMED",
            what: "the test server",
            after: "start",
          },
        })
      );
      expect(existsSync(dataDir)).toBe(true);
    },
    serverTestMs(0) + serverStopMs + servedReleaseMs
  );

  it(
    "stops everything it started and closes the channel when the channel fails to start",
    async () => {
      const agents = scriptedAgents({ created: proposeScript });
      const t = await serveTest(owner, {
        runtime: agents.runtime,
        notificationChannels: [
          {
            name: "off",
            deliver: () => Promise.reject(new Error("꺼짐")),
            listen: () => {},
            close: async () => {},
          },
        ],
      });
      const { awaitingApproval } = helpers(t);
      await awaitingApproval(agents, "시작 실패 조직");
      await t.stopServer();
      // 아래에서 시험 서버의 DB와 작업 폴더로 서버를 하나 더 시작한다. 소유자는 늦게 얻은 그 서버를 먼저 끈다.
      const first = t;

      // 시계가 부를 때마다 10초씩 가서, 멈추지 않은 relay라면 주기 확인마다 재시도 예정이 지난 알림을 다시 보낸다.
      let tick = 0;
      const base = Date.now();
      let attempts = 0;
      let closed = 0;
      const broken: NotificationChannel = {
        name: "broken",
        async deliver() {
          attempts++;
          throw new Error("꺼짐");
        },
        listen: () => {
          throw new Error("토큰 거부");
        },
        close: async () => {
          closed++;
        },
      };
      // 주기 확인(setInterval)을 시험이 돌린다.
      fakeClock(owner, { toFake: ["setInterval", "clearInterval"] });
      // 거절을 기대한다. 실패한 시작의 끝은 제품이 알린 끄기로 확인한다.
      const starting = owner.within(
        acquireServer(
          owner,
          {
            db: first.db,
            dataDir: first.dataDir,
            now: () => new Date(base + tick++ * 10_000),
            notificationChannels: [broken],
            notificationPollMs: 10,
            heartbeatPollMs: 10,
          },
          { what: "the server whose start should fail", startMayFail: true }
        ),
        serverStartMs + serverStopMs,
        "the failed start did not end"
      );
      await expect(starting).rejects.toThrow("토큰 거부");
      // 실패한 시작은 주기 확인을 하나도 남기지 않는다. 남았다면 시간을 옮길 때 재시도 예정이 지난 알림을 다시 보낸다.
      expect(vi.getTimerCount()).toBe(0);
      const seen = attempts;
      vi.advanceTimersByTime(200);
      expect(attempts).toBe(seen);
      vi.useRealTimers();
      expect(closed).toBe(1);
    },
    serverTestMs(awaitingApprovalSteps) +
      serverStopMs +
      serverStartMs +
      serverStopMs
  );

  // 끄기가 실패하면 시작은 원래 오류(원인)와 끄기의 실패를 함께 담아(`FailedStartCleanup`) 거절하고, 정리는 시작의 끝을 확인하지 못한
  // 것으로 둔다(fail closed). 포트가 비었는지는 본문이 들었던 주소의 연결 거부로 본다.
  it(
    "still frees the port and reports the start error when closing the failed channel also throws",
    async () => {
      const { driven, dataDir } = await drivenWorkspace(
        "babojubot-workspaces-",
        { kept: true }
      );
      const database = await acquireTestDatabase(driven);
      const refused = Object.assign(new Error("끊기 실패"), {
        code: "CHANNEL_CLOSE_FAILED",
      });
      let heard: string | undefined;
      const starting = driven.within(
        acquireServer(
          driven,
          {
            db: database.db,
            dataDir,
            onListening: (url) => {
              heard = url;
            },
            notificationChannels: [
              {
                name: "broken",
                deliver: async () => {},
                listen: () => {
                  throw new Error("토큰 거부");
                },
                close: () => Promise.reject(refused),
              },
            ],
          },
          { what: "the server whose start should fail", startMayFail: true }
        ),
        serverStartMs + serverStopMs,
        "the failed start did not end"
      );
      await expect(starting).rejects.toBeInstanceOf(FailedStartCleanup);
      // 이 파일의 거절 단언: 거절은 오류 인스턴스라(stack·형) 값 전체를 견줄 수 없어 문구와 담긴 원인만 본다. 원인 목록(`errors`)은 길이까지 견준다.
      await expect(starting).rejects.toMatchObject({
        cause: { message: "토큰 거부" },
        stopFailure: refused,
      });
      if (heard === undefined) throw new Error("the server did not listen");
      // 끈 서버의 포트는 연결을 거부한다(`ECONNREFUSED`).
      await confirmPortRefuses(driven, heard, "the failed start");
      const cleaning = driven.cleanup();
      await expect(cleaning).rejects.toEqual(
        failureOf(TestResourceFailure, {
          detail: {
            code: "END_UNCONFIRMED",
            what: "the server whose start should fail",
            after: "start",
          },
          cause: failureOf(AggregateError, {
            errors: [
              expect.any(FailedStartCleanup),
              expect.objectContaining({
                message:
                  "the server whose start should fail failed to stop what its failed start opened, so its end is not confirmed",
              }),
            ],
          }),
        })
      );
      expect(existsSync(dataDir)).toBe(true);
    },
    serverTestMs(1) + serverStopMs + servedReleaseMs
  );
});

describe("Inbox", () => {
  it(
    "lists every failed run, even after a later success, and keeps read and archive apart from the run",
    async () => {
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
      const first = failed[0]!.id;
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
      expect((await runsOf(org.id)).find((r) => r.id === first)!.status).toBe(
        "failed"
      );

      // 다른 조직의 실행 시도, 실패하지 않은 실행 시도, 없는 종류와 빈 명령은 받지 않는다.
      expect(
        (await tidy(other.id, "run_failure", first, { read: true })).status
      ).toBe(404);
      const completed = (await runsOf(org.id)).find(
        (r) => r.status === "completed"
      )!;
      expect(
        (await tidy(org.id, "run_failure", completed.id, { read: true })).status
      ).toBe(404);
      expect((await tidy(org.id, "task", first, { read: true })).status).toBe(
        404
      );
      expect((await tidy(org.id, "run_failure", first, {})).status).toBe(422);
      expect(
        (await tidy(org.id, "run_failure", first, { read: "yes" })).status
      ).toBe(422);
    },
    serverTestMs(2 * researchingSteps + 24)
  );

  it(
    "reading a pending approval request leaves the decision, the stage and the Lead alone, archiving it is refused until it is decided, and it stays after the decision",
    async () => {
      const agents = scriptedAgents();
      const t = await serveTest(owner, { runtime: agents.runtime });
      const { awaitingApproval, runsOf, tidy, inboxOf, organization } =
        helpers(t);
      const org = await awaitingApproval(agents, "보관 조직");
      const runsBefore = (await runsOf(org.id)).length;

      // 다른 조직의 원본과 없는 원본은 보관 여부를 따지기 전에 찾을 수 없다.
      const other = organizationDetailSchema.parse(
        (
          await t.request("POST", "/api/organizations", {
            name: "다른 보관 조직",
            ...goal,
          })
        ).body
      );
      expect(
        (await tidy(other.id, "approval", org.approvalId, { archived: true }))
          .status
      ).toBe(404);
      expect(
        (await tidy(org.id, "approval", randomUUID(), { archived: true }))
          .status
      ).toBe(404);

      // 결정을 기다리는 항목은 보관할 수 없다. 함께 보낸 읽음도 반영하지 않는다.
      expect(
        await tidy(org.id, "approval", org.approvalId, {
          read: true,
          archived: true,
        })
      ).toMatchObject({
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

      // 결정해도 Inbox에 결정 상태와 함께 남고, 주의 필요에서만 빠진다. 사용자가 붙인 읽음은 그대로다.
      expect(
        (
          await t.request(
            "POST",
            `/api/organizations/${org.id}/approvals/${org.approvalId}/decision`,
            { decision: "approve" }
          )
        ).status
      ).toBe(200);
      const [decided] = await inboxOf(org.id);
      expect(decided).toMatchObject({
        kind: "approval",
        read: true,
        archived: false,
        approval: { id: org.approvalId, status: "approved" },
      });
      expect(needsAttention(decided!)).toBe(false);

      // 결정한 항목은 보관하고 되돌릴 수 있으며, 결정은 그대로다.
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

      // 중단된 조직의 결정한 항목도 기록으로 남는다.
      expect(
        (await t.request("POST", `/api/organizations/${org.id}/stop`, {}))
          .status
      ).toBe(200);
      expect(await inboxOf(org.id)).toEqual([
        expect.objectContaining({
          approval: expect.objectContaining({
            id: org.approvalId,
            status: "approved",
          }),
        }),
      ]);
    },
    serverTestMs(awaitingApprovalSteps + 18)
  );

  it(
    "shows a decided item nobody organized as read, and archiving it keeps it read",
    async () => {
      const agents = scriptedAgents();
      const t = await serveTest(owner, { runtime: agents.runtime });
      const { awaitingApproval, inboxOf, tidy } = helpers(t);
      const org = await awaitingApproval(agents, "정리하지 않은 조직");
      expect(
        (
          await t.request(
            "POST",
            `/api/organizations/${org.id}/approvals/${org.approvalId}/decision`,
            { decision: "reject", note: "범위를 줄여 주세요" }
          )
        ).status
      ).toBe(200);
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
    },
    serverTestMs(awaitingApprovalSteps + 4)
  );
});
