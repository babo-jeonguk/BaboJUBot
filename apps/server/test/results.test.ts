import { answered } from "@babojubot/contracts/testing";
import {
  inboxSchema,
  needsAttention,
  orgToolNames,
  orgTools,
  organizationDetailSchema,
  resultSubmissionSchema,
  resultSubmissionSummaryListSchema,
  runSummaryListSchema,
  type Event,
  type OrganizationCommand,
  type OrgToolMethod,
  type ResultSubmissionStatus,
  type RuntimeAdapter,
  type WakeReason,
  apiFailureSchema,
  organizationSchema,
  taskCommentSchema,
} from "@babojubot/contracts";
import { listRuns } from "@babojubot/db";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";

import {
  chatMessages,
  calls,
  idle,
  ok,
  reasons,
  scriptedAgents,
  serverHelpers,
  toolCallOutcome,
} from "./scenarios.ts";
import { allOwned, serveTest, type ServedTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 결과 검토 Lead의 실행 시도가 시험의 붙잡기에 닿기까지. */
    RESULTS_LEAD_HELD: Record<string, never>;
    /** 결과 시험이 저장된 실행 시도 목록을 DB에서 읽기까지. */
    RESULTS_RUNS_READ: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

function resultEffects(status: ResultSubmissionStatus): {
  stage: "completed" | "researching";
  changes: number;
} {
  switch (status) {
    case "completed":
      return { stage: "completed", changes: 0 };
    case "pending":
      return { stage: "researching", changes: 0 };
    case "changes_requested":
      return { stage: "researching", changes: 1 };
  }
}
function requestBody(method: OrgToolMethod, body: unknown) {
  switch (method) {
    case "GET":
      return undefined;
    case "POST":
    case "PATCH":
      return body;
  }
}
const changesRequested = (runs: { request: { wakeReasons: WakeReason[] } }[]) =>
  reasons(runs).filter((r) => r.kind === "result_changes_requested");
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

function helpers(t: ServedTest) {
  const { get, say, taskDetail, tasksOf, eventsOf, researching } =
    serverHelpers(() => t);

  const organization = (orgId: string) =>
    get(`/api/organizations/${orgId}`, organizationDetailSchema);
  const submissions = (orgId: string) =>
    get(
      `/api/organizations/${orgId}/results`,
      resultSubmissionSummaryListSchema
    );
  const submission = (orgId: string, submissionId: string) =>
    get(
      `/api/organizations/${orgId}/results/${submissionId}`,
      resultSubmissionSchema
    );
  const runsOf = (orgId: string) =>
    get(`/api/organizations/${orgId}/runs`, runSummaryListSchema);
  /** 앞서 결정한 초기 연구 승인 요청도 결정 기록으로 Inbox에 남아 있어 결과 제출 항목만 고른다. */
  const inbox = async () =>
    (await get("/api/inbox", inboxSchema)).filter(
      (i) => i.kind === "result_submission"
    );
  async function expectKeptDecided(submissionId: string, status: string) {
    const items = await inbox();
    expect(items).toEqual([
      expect.objectContaining({
        read: true,
        archived: false,
        submission: expect.objectContaining({ id: submissionId, status }),
      }),
    ]);
    expect(needsAttention(items[0]!)).toBe(false);
  }
  const decide = (
    orgId: string,
    submissionId: string,
    body: Record<string, unknown>
  ) =>
    t.request(
      "POST",
      `/api/organizations/${orgId}/results/${submissionId}/decision`,
      body
    );
  const resultEvents = async (orgId: string) =>
    (await eventsOf(orgId)).filter((e) => e.type.startsWith("result."));

  /** 연구 진행 중이고, 작업자 하나가 기본 시나리오로 작업을 끝내 산출물 하나를 남긴 조직. */
  async function withArtifact(
    agents: ReturnType<typeof scriptedAgents>,
    name: string
  ) {
    const org = await researching(agents, name);
    agents.queue(
      org.lead.id,
      calls({
        tool: "create_task",
        input: { title: "오류 유형 분류", assigneeAgentId: org.workers[0]!.id },
      })
    );
    await say(org.id, "작업을 맡겨 주세요");
    await t.drain();
    const [task] = await tasksOf(org.id);
    const [artifact] = (await taskDetail(org.id, task!.id)).artifacts;
    return { ...org, task: task!, artifact: artifact! };
  }

  /** Lead가 근거 산출물과 함께 결과를 제출해 결과 검토 중인 조직. */
  async function submitted(
    agents: ReturnType<typeof scriptedAgents>,
    name: string
  ) {
    const org = await withArtifact(agents, name);
    agents.queue(
      org.lead.id,
      calls({
        tool: "submit_result",
        input: {
          summary: "오류 유형 세 가지를 정리했다",
          artifactIds: [org.artifact.id],
        },
      })
    );
    await say(org.id, "결과를 정리해 주세요");
    await t.drain();
    const [pending] = await submissions(org.id);
    expect(pending).toMatchObject({ status: "pending" });
    return { ...org, submissionId: pending!.id };
  }

  return {
    get,
    say,
    taskDetail,
    tasksOf,
    eventsOf,
    researching,
    organization,
    submissions,
    submission,
    runsOf,
    inbox,
    expectKeptDecided,
    decide,
    resultEvents,
    withArtifact,
    submitted,
  };
}

describe("result submission and final completion", () => {
  it("submitting a result puts the organization in result review with a fixed review target and lists it in the Inbox", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const {
      withArtifact,
      organization,
      say,
      submission,
      submissions,
      inbox,
      resultEvents,
    } = helpers(t);
    const org = await withArtifact(agents, "결과 제출 조직");
    const before = await organization(org.id);
    const stream = await t.subscribe({ kind: "all" });

    agents.queue(
      org.lead.id,
      calls({
        tool: "submit_result",
        input: {
          summary: "  오류 유형 세 가지를 정리했다  ",
          artifactIds: [org.artifact.id],
        },
      })
    );
    await say(org.id, "결과를 정리해 주세요");
    await t.drain();

    const leadRun = agents.of(org.lead.id).at(-1)!;
    const output = resultSubmissionSchema.parse(ok(leadRun.state.calls[0]));
    expect((await organization(org.id)).stage).toBe("result_review");
    const detail = await submission(org.id, output.id);
    expect(detail).toEqual(output);
    expect(detail).toMatchObject({
      organizationId: org.id,
      status: "pending",
      submittedByAgentId: org.lead.id,
      submittedByRunId: leadRun.request.identity.runId,
      previousSubmissionId: null,
      summary: "오류 유형 세 가지를 정리했다",
      goal: before.goal,
      completionCriteria: before.completionCriteria,
      decisionNote: null,
      decidedAt: null,
      artifacts: [
        {
          id: org.artifact.id,
          organizationId: org.id,
          taskId: org.task.id,
          title: org.artifact.title,
          format: "markdown",
          createdByAgentId: org.workers[0]!.id,
          createdByRunId: org.artifact.createdByRunId,
          createdAt: org.artifact.createdAt,
        },
      ],
    });
    expect(await submissions(org.id)).toEqual([
      expect.objectContaining({ id: output.id, status: "pending" }),
    ]);
    expect(await inbox()).toEqual([
      {
        kind: "result_submission",
        organizationName: "결과 제출 조직",
        read: false,
        archived: false,
        submission: expect.objectContaining({
          id: output.id,
          organizationId: org.id,
          status: "pending",
        }),
      },
    ]);
    const submittedEvent = (await resultEvents(org.id))[0];
    expect(submittedEvent).toMatchObject({
      type: "result.submitted",
      payload: {
        submissionId: output.id,
        runId: leadRun.request.identity.runId,
        agentId: org.lead.id,
        artifactIds: [org.artifact.id],
        stage: "result_review",
      },
    });
    // 구독을 연 뒤 result.submitted까지 오는 Event는 보낸 메시지의 message.created·run.started·result.submitted 셋이다.
    // 다른 조직·제출의 같은 이름 Event는 이 제출의 도착이 아니다.
    let received: Event | undefined;
    for (;;) {
      const event = await stream.next();
      if (event.type !== "result.submitted") continue;
      if (
        event.organizationId === org.id &&
        event.payload.submissionId === output.id &&
        event.payload.runId === leadRun.request.identity.runId
      ) {
        received = event;
        break;
      }
    }
    expect(received).toEqual(submittedEvent);
  });

  it("requesting changes returns to researching and wakes the Lead with the note; a resubmission is a new submission and the earlier decision stays", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const {
      submitted,
      decide,
      organization,
      expectKeptDecided,
      resultEvents,
      say,
      submissions,
      submission,
    } = helpers(t);
    const org = await submitted(agents, "수정 요청 조직");
    const leadRunsBefore = agents.of(org.lead.id).length;

    const missingNote = await decide(org.id, org.submissionId, {
      decision: "request_changes",
    });
    expect(missingNote).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
    const blankNote = await decide(org.id, org.submissionId, {
      decision: "request_changes",
      note: "   ",
    });
    expect(blankNote).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });

    agents.queue(org.lead.id, idle);
    expect(
      answered(
        await decide(org.id, org.submissionId, {
          decision: "request_changes",
          note: "평가셋 근거를 더 붙여 주세요",
        }),
        200,
        resultSubmissionSchema
      )
    ).toMatchObject({
      id: org.submissionId,
      status: "changes_requested",
      decisionNote: "평가셋 근거를 더 붙여 주세요",
      decidedAt: expect.any(String),
    });
    expect((await organization(org.id)).stage).toBe("researching");
    await expectKeptDecided(org.submissionId, "changes_requested");
    await t.drain();

    const woken = agents.of(org.lead.id).slice(leadRunsBefore);
    expect(changesRequested(woken)).toEqual([
      {
        kind: "result_changes_requested",
        wakeId: expect.any(String),
        submissionId: org.submissionId,
        note: "평가셋 근거를 더 붙여 주세요",
      },
    ]);
    expect((await resultEvents(org.id)).at(-1)).toMatchObject({
      type: "result.decided",
      payload: {
        submissionId: org.submissionId,
        by: "owner",
        decision: "request_changes",
        note: "평가셋 근거를 더 붙여 주세요",
        stage: "researching",
        wokenAgentId: org.lead.id,
      },
    });

    agents.queue(
      org.lead.id,
      calls({
        tool: "submit_result",
        input: { summary: "근거를 보강했다", artifactIds: [org.artifact.id] },
      })
    );
    await say(org.id, "다시 제출해 주세요");
    await t.drain();
    const [latest, earlier] = await submissions(org.id);
    expect(latest).toMatchObject({
      status: "pending",
      previousSubmissionId: org.submissionId,
    });
    expect(earlier).toMatchObject({
      id: org.submissionId,
      status: "changes_requested",
    });
    expect((await submission(org.id, org.submissionId)).decisionNote).toBe(
      "평가셋 근거를 더 붙여 주세요"
    );
    expect((await organization(org.id)).stage).toBe("result_review");

    const stale = await decide(org.id, org.submissionId, {
      decision: "complete",
    });
    expect(stale).toEqual({
      status: 409,
      body: { error: { code: "already_decided" } },
    });
    expect((await submission(org.id, latest!.id)).status).toBe("pending");
    expect((await organization(org.id)).stage).toBe("result_review");
  });

  it("after final completion a new wake never starts a run, even across a server restart", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const {
      submitted,
      decide,
      organization,
      expectKeptDecided,
      resultEvents,
      runsOf,
    } = helpers(t);
    const org = await submitted(agents, "최종 완료 조직");

    expect(
      answered(
        await decide(org.id, org.submissionId, {
          decision: "complete",
          note: "기준을 충족했습니다",
        }),
        200,
        resultSubmissionSchema
      )
    ).toMatchObject({
      status: "completed",
      decisionNote: "기준을 충족했습니다",
    });
    expect((await organization(org.id)).stage).toBe("completed");
    await expectKeptDecided(org.submissionId, "completed");
    expect((await resultEvents(org.id)).at(-1)).toMatchObject({
      type: "result.decided",
      payload: {
        decision: "complete",
        stage: "completed",
        wokenAgentId: null,
      },
    });
    await t.drain();
    const runsAfterCompletion = await runsOf(org.id);

    const late = await t.request(
      "POST",
      `/api/organizations/${org.id}/messages`,
      { body: "완료 뒤 메시지" }
    );
    expect(late).toEqual({
      status: 409,
      body: { error: { code: "organization_closed" } },
    });
    answered(
      await t.request(
        "POST",
        `/api/organizations/${org.id}/tasks/${org.task.id}/comments`,
        { body: "완료 뒤 댓글" }
      ),
      201,
      taskCommentSchema
    );
    await t.drain();
    expect(await runsOf(org.id)).toEqual(runsAfterCompletion);
    expect((await chatMessages(t, org.id)).map((m) => m.body)).not.toContain(
      "완료 뒤 메시지"
    );
    expect(
      await decide(org.id, org.submissionId, { decision: "complete" })
    ).toEqual({
      status: 409,
      body: { error: { code: "already_decided" } },
    });

    // 서버를 다시 시작해 남은 깨우기를 다시 확인해도 실행 시도는 없다.
    await t.stopServer();
    const restarted = await serveTest(owner, {
      db: t.db,
      dataDir: t.dataDir,
      runtime: agents.runtime,
    });
    await restarted.drain();
    expect(
      await owner.step("RESULTS_RUNS_READ", () => listRuns(t.db, org.id))
    ).toEqual(runsAfterCompletion);
  });

  it("lets a run admitted before final completion finish on its own while its research writes are refused, and starts no run afterwards", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { submitted, say, decide, runsOf, tasksOf } = helpers(t);
    const org = await submitted(agents, "진행 중 완료 조직");
    const gate = owner.gate();
    agents.queue(org.lead.id, {
      steps: [
        { do: "hold", until: gate.wait },
        {
          do: "call",
          tool: "create_task",
          input: () => ({
            title: "늦은 작업",
            assigneeAgentId: org.workers[0]!.id,
          }),
          allowRefusal: true,
        },
        { do: "send_message", body: () => "검토 중에 받은 질문에 답합니다" },
      ],
    });
    // 결과 검토 중에도 사용자 메시지로 Lead가 깨어나 답할 수 있다.
    await say(org.id, "3번 근거는 어떤 데이터로 만들었나요?");
    await owner.wait(gate.arrived, "RESULTS_LEAD_HELD");

    answered(
      await decide(org.id, org.submissionId, { decision: "complete" }),
      200,
      resultSubmissionSchema
    );
    expect(
      await t.request("POST", `/api/organizations/${org.id}/messages`, {
        body: "완료 뒤 메시지",
      })
    ).toEqual({
      status: 409,
      body: { error: { code: "organization_closed" } },
    });
    gate.open();
    await t.drain();

    const held = agents.of(org.lead.id).at(-1)!;
    expect(held.state.calls).toEqual([
      { tool: "create_task", ok: false, status: 409, code: "stage_closed" },
    ]);
    expect(held.state.sent).toHaveLength(1);
    const runs = await runsOf(org.id);
    expect(runs[0]).toMatchObject({
      id: held.request.identity.runId,
      status: "completed",
    });
    expect(agents.of(org.lead.id).at(-1)).toBe(held);
    expect(await tasksOf(org.id)).toHaveLength(1);
  });

  it("has no organization tool that completes the organization or changes the approval policy, and refuses result submission outside the Lead in researching", async () => {
    const agents = scriptedAgents();
    const capture = capturingTokens(agents.runtime);
    const t = await serveTest(owner, { runtime: capture.runtime });
    const {
      withArtifact,
      say,
      submissions,
      organization,
      submission,
      resultEvents,
    } = helpers(t);
    const org = await withArtifact(agents, "도구 경계 조직");
    const [w1] = org.workers;

    agents.queue(
      w1!.id,
      calls({
        tool: "submit_result",
        input: { summary: "작업자 제출", artifactIds: [org.artifact.id] },
      })
    );
    agents.queue(
      org.lead.id,
      calls(
        {
          tool: "submit_result",
          input: {
            summary: "단계를 바꿔 제출",
            artifactIds: [org.artifact.id],
            stage: "completed",
          },
        },
        {
          tool: "submit_result",
          input: {
            summary: "중복 근거",
            artifactIds: [org.artifact.id, org.artifact.id],
          },
        },
        {
          tool: "submit_result",
          input: { summary: "근거 없음", artifactIds: [] },
        },
        {
          tool: "message_agent",
          input: { recipientAgentId: w1!.id, body: "제출을 시도해 보세요" },
        }
      )
    );
    await say(org.id, "결과 제출을 시도해 주세요");
    await t.drain();
    expect(
      agents.of(org.lead.id).at(-1)!.state.calls.map(toolCallOutcome)
    ).toEqual([
      {
        tool: "submit_result",
        ok: false,
        status: 422,
        code: "invalid_input",
      },
      {
        tool: "submit_result",
        ok: false,
        status: 422,
        code: "invalid_input",
      },
      {
        tool: "submit_result",
        ok: false,
        status: 422,
        code: "invalid_input",
      },
      { tool: "message_agent", ok: true },
    ]);
    expect(agents.of(w1!.id).at(-1)!.state.calls.map(toolCallOutcome)).toEqual([
      { tool: "submit_result", ok: false, status: 403, code: "forbidden" },
    ]);
    expect(await submissions(org.id)).toEqual([]);
    expect((await organization(org.id)).stage).toBe("researching");

    // 제출 뒤 결과 검토 중인 Lead가 조직 도구 전체를 완료·정책 변경 시도 입력으로 불러도 아무것도 완료되지 않는다.
    agents.queue(
      org.lead.id,
      calls({
        tool: "submit_result",
        input: { summary: "결과", artifactIds: [org.artifact.id] },
      })
    );
    await say(org.id, "제출해 주세요");
    await t.drain();
    const [pending] = await submissions(org.id);
    const gate = owner.gate();
    agents.queue(org.lead.id, { steps: [{ do: "hold", until: gate.wait }] });
    await say(org.id, "잠시 기다려 주세요");
    await owner.wait(gate.arrived, "RESULTS_LEAD_HELD");
    // 조직 도구 목록에는 결과 제출까지만 있고 최종 완료·승인 결정·승인 정책 변경 도구가 없다.
    expect(orgToolNames).toContain("submit_result");
    expect(
      orgToolNames.filter((n) =>
        /(complete|finish|close)_(org|organization|research)|stage|polic|decide|decision|approve/.test(
          n
        )
      )
    ).toEqual([]);
    const token = capture.tokenOf(org.lead.id);
    const attempt = {
      decision: "complete",
      status: "completed",
      stage: "completed",
      approvalPolicy: {},
    };
    const id = pending!.id;
    // 아래 두 확인 묶음은 도구마다·경로마다 서로 독립이다(차례는 시험의 주제가 아니다). 묶음마다 소유한 요청을 함께 보내고 한 단계로
    // 기다리며, 답마다 도구 이름이나 메서드·경로를 붙여 비교한다.
    const toolAnswers = await allOwned(
      orgToolNames.map(async (name) => {
        const { method } = orgTools[name];
        const path = orgTools[name].path.replace(/:\w+/g, id);
        const res = await t.tool(
          token,
          method,
          path,
          requestBody(method, attempt)
        );
        // 성공한 답은 그 도구의 계약으로, 나머지는 실패 계약으로 읽는다. 상태는 아래 표가 견준다.
        if (res.status === 200) {
          answered(res, 200, orgTools[name].output);
          return { name, status: res.status, code: undefined };
        }
        const { error } = answered(res, res.status, apiFailureSchema);
        return { name, status: res.status, code: error.code };
      })
    );
    expect(toolAnswers.filter(({ status }) => status === 500)).toEqual([]);
    // 도구 목록의 선언 순서는 계약이 아니다: 양쪽을 이름으로 줄 세워 전체와 개수를 견준다.
    const byName = (a: { name: string }, b: { name: string }) =>
      a.name.localeCompare(b.name);
    expect(toolAnswers.toSorted(byName)).toEqual(
      [
        { name: "get_run_context", status: 200, code: undefined },
        { name: "send_message", status: 422, code: "invalid_input" },
        { name: "get_message", status: 404, code: "not_found" },
        { name: "get_harness_library", status: 200, code: undefined },
        { name: "list_providers", status: 200, code: undefined },
        { name: "record_goal", status: 409, code: "stage_closed" },
        { name: "request_initial_approval", status: 409, code: "stage_closed" },
        { name: "create_task", status: 409, code: "stage_closed" },
        { name: "list_tasks", status: 200, code: undefined },
        { name: "get_task", status: 404, code: "not_found" },
        { name: "start_task", status: 409, code: "stage_closed" },
        { name: "complete_task", status: 409, code: "stage_closed" },
        { name: "comment_task", status: 409, code: "stage_closed" },
        { name: "record_artifact", status: 409, code: "stage_closed" },
        { name: "get_artifact", status: 404, code: "not_found" },
        { name: "message_agent", status: 409, code: "stage_closed" },
        { name: "add_worker", status: 409, code: "stage_closed" },
        { name: "get_research_map", status: 200, code: undefined },
        { name: "get_research_node", status: 404, code: "not_found" },
        { name: "create_research_node", status: 409, code: "stage_closed" },
        { name: "update_research_node", status: 409, code: "stage_closed" },
        {
          name: "assign_research_node_parent",
          status: 409,
          code: "stage_closed",
        },
        {
          name: "change_research_node_parent",
          status: 409,
          code: "stage_closed",
        },
        { name: "add_research_link", status: 409, code: "stage_closed" },
        { name: "discard_research_node", status: 409, code: "stage_closed" },
        { name: "restore_research_node", status: 409, code: "stage_closed" },
        { name: "link_task_research_node", status: 409, code: "stage_closed" },
        {
          name: "relink_task_research_node",
          status: 409,
          code: "stage_closed",
        },
        {
          name: "unlink_task_research_node",
          status: 409,
          code: "stage_closed",
        },
        { name: "submit_result", status: 409, code: "stage_closed" },
        { name: "write_memory", status: 422, code: "invalid_input" },
        { name: "recall_memory", status: 422, code: "invalid_input" },
      ].toSorted(byName)
    );
    const routes = [
      `/results/${id}/decision`,
      `/results/${id}/complete`,
      "/organization",
      "/organization/stage",
      "/complete",
      "/approval-policy",
      "/approvals/decision",
    ].flatMap((path) =>
      ["POST", "PATCH", "PUT"].map((method) => ({ method, path }))
    );
    const routeAnswers = await allOwned(
      routes.map(async ({ method, path }) => {
        const res = await t.tool(token, method, path, attempt);
        return { method, path, status: res.status, body: res.body };
      })
    );
    expect(routeAnswers).toEqual(
      routes.map(({ method, path }) => ({
        method,
        path,
        status: 404,
        body: { error: { code: "not_found" } },
      }))
    );
    gate.open();
    await t.drain();
    expect((await organization(org.id)).stage).toBe("result_review");
    expect((await submission(org.id, id)).status).toBe("pending");
    expect((await resultEvents(org.id)).map((e) => e.type)).toEqual([
      "result.submitted",
    ]);
    agents.queue(
      org.lead.id,
      calls({
        tool: "submit_result",
        input: { summary: "또 제출", artifactIds: [org.artifact.id] },
      })
    );
    await say(org.id, "또 제출해 주세요");
    await t.drain();
    expect(agents.of(org.lead.id).at(-1)!.state.calls[0]).toEqual({
      tool: "submit_result",
      ok: false,
      status: 409,
      code: "stage_closed",
    });
    expect(await submissions(org.id)).toHaveLength(1);
  });

  it("resumes a paused organization on a decision, completing it at once, and refuses decisions once stopped", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { submitted, decide, organization, eventsOf, submission, inbox } =
      helpers(t);
    const control = (orgId: string, command: OrganizationCommand) =>
      t.request("POST", `/api/organizations/${orgId}/${command}`, {});

    // 세 조직의 준비는 차례로 한다: 준비마다 서버 전체를 기다리는 `drain`을 부르므로 함께 돌리면 서로의 실행 시도를 기다려 독립이 아니다.
    const changing = await submitted(agents, "멈춘 채 수정 요청");
    answered(await control(changing.id, "pause"), 200, organizationSchema);
    answered(
      await decide(changing.id, changing.submissionId, {
        decision: "request_changes",
        note: "근거를 더 모아 주세요",
      }),
      200,
      resultSubmissionSchema
    );
    expect(await organization(changing.id)).toMatchObject({
      stage: "researching",
      pausedFrom: null,
    });
    const events = await eventsOf(changing.id);
    const resumedAt = events.findIndex(
      (e) => e.type === "organization.resumed"
    );
    expect(events.slice(resumedAt, resumedAt + 2)).toMatchObject([
      { type: "organization.resumed", payload: { stage: "result_review" } },
      { type: "result.decided", payload: { stage: "researching" } },
    ]);
    await t.drain();
    expect(changesRequested(agents.of(changing.lead.id))).toHaveLength(1);

    const completing = await submitted(agents, "멈춘 채 최종 완료");

    answered(await control(completing.id, "pause"), 200, organizationSchema);
    answered(
      await decide(completing.id, completing.submissionId, {
        decision: "complete",
      }),
      200,
      resultSubmissionSchema
    );
    expect(await organization(completing.id)).toMatchObject({
      stage: "completed",
      pausedFrom: null,
    });
    for (const command of ["pause", "stop"] as const) {
      const res = await control(completing.id, command);
      expect(res, command).toEqual({
        status: 409,
        body: { error: { code: "organization_closed" } },
      });
    }

    const stopped = await submitted(agents, "중단 뒤 결정");
    answered(await control(stopped.id, "stop"), 200, organizationSchema);
    const refused = await decide(stopped.id, stopped.submissionId, {
      decision: "complete",
    });
    expect(refused).toEqual({
      status: 409,
      body: { error: { code: "organization_closed" } },
    });
    expect((await submission(stopped.id, stopped.submissionId)).status).toBe(
      "pending"
    );
    expect(
      (await inbox()).filter(
        (item) =>
          item.kind === "result_submission" &&
          item.submission.id === stopped.submissionId
      )
    ).toEqual([]);
  });

  it("applies one of concurrent decisions once", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { submitted, decide, resultEvents, submission, organization } =
      helpers(t);
    const org = await submitted(agents, "동시 결정 조직");
    agents.queue(org.lead.id, idle);

    const results = await allOwned([
      decide(org.id, org.submissionId, {
        decision: "request_changes",
        note: "보강",
      }),
      decide(org.id, org.submissionId, { decision: "complete" }),
      decide(org.id, org.submissionId, { decision: "complete" }),
    ]);
    expect(
      results
        .filter((r) => r.status !== 200)
        .map((r) => ({
          status: r.status,
          body: r.body,
        }))
    ).toEqual([
      { status: 409, body: { error: { code: "already_decided" } } },
      { status: 409, body: { error: { code: "already_decided" } } },
    ]);
    const winners = results.filter((r) => r.status === 200);
    expect(winners).toHaveLength(1);
    await t.drain();
    const winner = answered(winners[0]!, 200, resultSubmissionSchema);
    const decided = (await resultEvents(org.id)).filter(
      (e) => e.type === "result.decided"
    );
    expect(decided).toHaveLength(1);
    expect((await submission(org.id, org.submissionId)).status).toBe(
      winner.status
    );
    expect((await organization(org.id)).stage).toBe(
      resultEffects(winner.status).stage
    );
    expect(changesRequested(agents.of(org.lead.id))).toHaveLength(
      resultEffects(winner.status).changes
    );
  });

  it("keeps submissions and their evidence inside their organization", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const {
      withArtifact,
      submitted,
      say,
      submissions,
      organization,
      submission,
      eventsOf,
    } = helpers(t);
    const a = await withArtifact(agents, "조직 A");
    const b = await submitted(agents, "조직 B");

    agents.queue(
      a.lead.id,
      calls(
        {
          tool: "submit_result",
          input: { summary: "남의 근거", artifactIds: [b.artifact.id] },
        },
        {
          tool: "submit_result",
          input: {
            summary: "섞인 근거",
            artifactIds: [a.artifact.id, b.artifact.id],
          },
        },
        {
          tool: "submit_result",
          input: { summary: "없는 근거", artifactIds: [crypto.randomUUID()] },
        }
      )
    );
    await say(a.id, "제출해 주세요");
    await t.drain();
    const aLeadCalls = agents.of(a.lead.id).at(-1)!.state.calls;
    expect(aLeadCalls.map(toolCallOutcome)).toEqual([
      { tool: "submit_result", ok: false, status: 404, code: "not_found" },
      { tool: "submit_result", ok: false, status: 404, code: "not_found" },
      { tool: "submit_result", ok: false, status: 404, code: "not_found" },
    ]);
    expect(await submissions(a.id)).toEqual([]);
    expect((await organization(a.id)).stage).toBe("researching");

    const viaA = `/api/organizations/${a.id}/results/${b.submissionId}`;
    expect(await t.request("GET", viaA)).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    expect(
      await t.request("POST", `${viaA}/decision`, { decision: "complete" })
    ).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    expect(
      await t.request(
        "POST",
        `/api/organizations/${a.id}/results/not-a-uuid/decision`,
        { decision: "complete" }
      )
    ).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    expect((await submission(b.id, b.submissionId)).status).toBe("pending");
    expect((await organization(b.id)).stage).toBe("result_review");
    expect(await submissions(a.id)).toEqual([]);
    const bEvents: Event[] = await eventsOf(b.id);
    expect(bEvents.filter((e) => e.type === "result.decided")).toEqual([]);
    expect(
      await t.request(
        "GET",
        `/api/organizations/${crypto.randomUUID()}/results`
      )
    ).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
  });
});

describe("demo Lead result submission", () => {
  it("submits the completed tasks' artifacts when asked and resubmits with the owner's note after a change request", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { withArtifact, say, submissions, submission, decide, organization } =
      helpers(t);
    const org = await withArtifact(agents, "데모 결과 조직");

    await say(org.id, "결과 제출 부탁해요");
    await t.drain();
    const [first] = await submissions(org.id);
    const detail = await submission(org.id, first!.id);
    expect(detail.artifacts.map((x) => x.id)).toEqual([org.artifact.id]);
    expect(detail.summary).toContain("오류 유형 분류");

    answered(
      await decide(org.id, first!.id, {
        decision: "request_changes",
        note: "한계도 적어 주세요",
      }),
      200,
      resultSubmissionSchema
    );
    await t.drain();
    const [second] = await submissions(org.id);
    expect(second).toMatchObject({
      status: "pending",
      previousSubmissionId: first!.id,
    });
    expect((await submission(org.id, second!.id)).summary).toContain(
      "한계도 적어 주세요"
    );
    expect((await organization(org.id)).stage).toBe("result_review");
  });

  it("does not submit without evidence artifacts", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching, say, submissions, organization } = helpers(t);
    const org = await researching(agents, "근거 없는 조직");
    await say(org.id, "결과를 제출해 주세요");
    await t.drain();
    expect(await submissions(org.id)).toEqual([]);
    expect((await organization(org.id)).stage).toBe("researching");
    expect(agents.of(org.lead.id).at(-1)!.state.sent).toEqual([
      expect.objectContaining({
        body: expect.stringContaining("산출물이 없어"),
      }),
    ]);
  });
});
