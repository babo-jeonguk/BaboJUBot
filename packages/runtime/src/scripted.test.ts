import { present, TestEvidenceFailure } from "@babojubot/contracts/testing";
import {
  defaultApprovalPolicy,
  orgTools,
  resultArtifactsMax,
  resultSummaryMaxLength,
  resultSubmissionSchema,
  submitResultInputSchema,
  taskReportMaxLength,
  type RunRequest,
  type TaskDetail,
} from "@babojubot/contracts";
import { describe, expect, it } from "vitest";
import {
  createScriptedRuntime,
  defaultFakeUsage,
  defaultScriptSelector,
  demoLeadScript,
  demoWorkerScript,
  leadReplyScript,
  parseGoalMessage,
  type Script,
  type ScriptState,
  type ScriptStep,
  type ToolCallRecord,
} from "./scripted.ts";
import { testFolders } from "@babojubot/process/testing";
import { stageTierMs } from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** The scripted run reached its held step. */
    SCRIPTED_HELD: Record<string, never>;
  }
}

const folders = testFolders({ tier: "quick" });
const runResult = (
  stopReason: "completed" | "cancelled" | "failed",
  fields: { summary?: string | null; error?: string | null } = {}
) => ({
  stopReason,
  error: null,
  summary: null,
  usage: defaultFakeUsage,
  nextSession: { turns: 1, notes: [] },
  ...fields,
});

const ids = {
  organizationId: crypto.randomUUID(),
  agentId: crypto.randomUUID(),
  runId: crypto.randomUUID(),
};
const defaultConversationId = crypto.randomUUID();
const request: RunRequest = {
  identity: ids,
  access: { toolsBaseUrl: "http://tools.test", token: "secret-token" },
  wakeReasons: [
    {
      kind: "owner_message",
      wakeId: crypto.randomUUID(),
      messageId: crypto.randomUUID(),
      conversationId: defaultConversationId,
      body: "목표를 정하자",
    },
  ],
  context: {
    organization: {
      id: ids.organizationId,
      name: "조직",
      stage: "goal_setting",
      goal: null,
      completionCriteria: null,
      approvalPolicy: defaultApprovalPolicy,
    },
    agent: { id: ids.agentId, role: "lead", name: "Research Lead" },
    team: [{ id: ids.agentId, role: "lead", name: "Research Lead" }],
    conversations: [
      {
        id: defaultConversationId,
        title: "기본 대화",
        isDefault: true,
        createdAt: new Date().toISOString(),
      },
    ],
    conversation: [],
    researchFlow: null,
  },
  instructionsBundleVersion: null,
  instructions: [],
  workspace: null,
  model: null,
  previousSession: null,
  execution: "host",
};

function toolServer(status = 200) {
  const calls: {
    method: string;
    url: string;
    auth: string | null;
    body: unknown;
  }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const bodyText = init?.body ? String(init.body) : undefined;
    const body = bodyText ? JSON.parse(bodyText) : undefined;
    init?.signal?.throwIfAborted();
    calls.push({
      method,
      url: url.href,
      auth: new Headers(init?.headers).get("authorization"),
      body,
    });
    if (url.origin !== "http://tools.test")
      throw new TestEvidenceFailure({
        code: "UNEXPECTED_CALL",
        what: `the tools origin ${url.origin}`,
      });
    if (method === "GET" && url.pathname === "/api/tools/run-context") {
      if (status !== 200)
        return Response.json({ error: { code: "invalid_token" } }, { status });
      return Response.json({
        identity: request.identity,
        wakeReasons: request.wakeReasons,
        context: request.context,
      });
    }
    if (method === "POST" && url.pathname === "/api/tools/messages") {
      if (status !== 200)
        throw new TestEvidenceFailure({
          code: "UNEXPECTED_CALL",
          what: `the message tool of a server that answers ${status}`,
        });
      const message = orgTools.send_message.input.parse(body);
      return Response.json(
        {
          id: crypto.randomUUID(),
          organizationId: ids.organizationId,
          agentId: ids.agentId,
          conversationId: message.conversationId ?? defaultConversationId,
          author: "agent",
          body: message.body,
          delivery: null,
          sentByRunId: ids.runId,
          deliveredToRunId: null,
          deliveredAt: null,
          createdAt: new Date().toISOString(),
        },
        { status: 201 }
      );
    }
    throw new TestEvidenceFailure({
      code: "UNEXPECTED_CALL",
      what: `the tool request ${method} ${url.href}`,
    });
  };
  return { calls, fetch };
}

const control = () => {
  const emitted: unknown[] = [];
  return {
    emitted,
    controller: new AbortController(),
    emit: async (activity: unknown) => {
      emitted.push(activity);
    },
  };
};

describe("scripted runtime", () => {
  it("answers the Lead conversation through the organization tools with the run token", async () => {
    const tools = toolServer();
    const runtime = createScriptedRuntime({ fetch: tools.fetch });
    const c = control();

    const result = await folders.step(
      "PROVIDER_EXECUTE",
      (signal) =>
        runtime.execute(request, {
          signal: AbortSignal.any([c.controller.signal, signal]),
          emit: c.emit,
        }),
      { cancel: { endMs: stageTierMs.step } }
    );

    expect(result).toEqual(
      runResult("completed", {
        summary: "깨우기 1개에 답장 1개를 보냈습니다.",
      })
    );
    expect(tools.calls.map((x) => [x.method, x.url, x.auth])).toEqual([
      ["GET", "http://tools.test/api/tools/run-context", "Bearer secret-token"],
      ["POST", "http://tools.test/api/tools/messages", "Bearer secret-token"],
    ]);
    expect(tools.calls.map(({ body }) => body)).toEqual([
      undefined,
      {
        body: [
          "(가짜 프로바이더) 메시지 1개를 받았습니다.",
          "- “목표를 정하자”",
          "목표가 정해지면 `목표: …`와 `완료 기준: …` 줄로 보내 주세요. 기록하고 초기 연구 승인을 요청합니다.",
        ].join("\n"),
        conversationId: defaultConversationId,
      },
    ]);
    expect(c.emitted).toEqual([
      { type: "progress", text: "받은 메시지를 읽었습니다." },
    ]);
  });

  it("stops at a held step when cancelled and settles as cancelled without further tool calls", async () => {
    const tools = toolServer();
    const gate = folders.gate();
    const runtime = createScriptedRuntime({
      fetch: tools.fetch,
      select: () => ({
        steps: [
          { do: "read_context" },
          { do: "hold", until: gate.wait },
          { do: "send_message", body: () => "늦은 답장" },
        ],
      }),
    });
    const c = control();

    const done = folders.acquire(
      (signal) =>
        runtime.execute(request, {
          signal: AbortSignal.any([c.controller.signal, signal]),
          emit: c.emit,
        }),
      "ends by itself",
      "the scripted run",
      { cap: stageTierMs.step, cancel: { endMs: stageTierMs.step } }
    );
    await folders.wait(gate.arrived, "SCRIPTED_HELD", { unless: done });
    c.controller.abort();

    expect(await folders.within(done, "PROVIDER_EXECUTE")).toEqual(
      runResult("cancelled")
    );
    expect(tools.calls.map((x) => [x.method, x.url, x.auth])).toEqual([
      ["GET", "http://tools.test/api/tools/run-context", "Bearer secret-token"],
    ]);
  });

  it("fails the run when an organization tool refuses the token", async () => {
    const tools = toolServer(401);
    const runtime = createScriptedRuntime({ fetch: tools.fetch });
    const c = control();

    const result = await folders.step(
      "PROVIDER_EXECUTE",
      (signal) =>
        runtime.execute(request, {
          signal: AbortSignal.any([c.controller.signal, signal]),
          emit: c.emit,
        }),
      { cancel: { endMs: stageTierMs.step } }
    );

    expect(result.stopReason).toBe("failed");
    expect(result.summary).toBeNull();
    expect(result.usage).toEqual(defaultFakeUsage);
    expect(result.nextSession).toEqual({ turns: 1, notes: [] });
    expect(result.error).toContain("401");
    expect(JSON.stringify(result)).not.toContain("secret-token");
    expect(tools.calls.map((x) => [x.method, x.url, x.auth])).toEqual([
      ["GET", "http://tools.test/api/tools/run-context", "Bearer secret-token"],
    ]);
  });

  it("fails when no scenario matches the agent and wake", async () => {
    const tools = toolServer();
    const runtime = createScriptedRuntime({
      fetch: tools.fetch,
      select: () => undefined,
    });
    const c = control();
    const result = await folders.step(
      "PROVIDER_EXECUTE",
      (signal) =>
        runtime.execute(
          {
            ...request,
            context: {
              ...request.context,
              agent: { ...request.context.agent, role: "worker" },
            },
          },
          {
            signal: AbortSignal.any([c.controller.signal, signal]),
            emit: c.emit,
          }
        ),
      { cancel: { endMs: stageTierMs.step } }
    );
    expect(result.stopReason).toBe("failed");
    expect(result.summary).toBeNull();
    expect(result.usage).toEqual(defaultFakeUsage);
    expect(result.nextSession).toEqual({ turns: 1, notes: [] });
    expect(tools.calls).toEqual([]);
  });
});

describe("demo Lead scenario", () => {
  const calls = (script: Script) =>
    script.steps.flatMap((s) => (s.do === "call" ? [s.tool] : []));
  const at = (
    stage: RunRequest["context"]["organization"]["stage"],
    wakeReasons: RunRequest["wakeReasons"],
    goal: string | null = null,
    completionCriteria: string | null = goal && "기준"
  ): RunRequest => ({
    ...request,
    wakeReasons,
    context: {
      ...request.context,
      organization: {
        ...request.context.organization,
        stage,
        goal,
        completionCriteria,
      },
    },
  });
  const inputOf = (script: Script) => {
    const step = present(
      script.steps.find((s) => s.do === "call"),
      "the script's tool call"
    );
    return step.input?.({
      request,
      context: undefined,
      sent: [],
      calls: [],
      steered: [],
      notes: [],
    });
  };
  const proposalPlan = (goal: string, feedback?: string) =>
    [
      "# 초기 연구 계획",
      "",
      `목표: ${goal}`,
      "",
      "1. 연구 문제를 목록화한다.",
      "2. 문제마다 가설·아이디어와 검증 방법을 세운다.",
      "3. 연구원 두 명이 실험·검증을 나눠 수행하고 결과를 평가한다.",
      ...(feedback ? ["", `반영한 사용자 의견: ${feedback}`] : []),
    ].join("\n");
  const proposalEnvironment = [
    "# 연구 환경 명세",
    "",
    "- compute: 로컬 CPU",
    "- 데이터: 사용자가 지정할 공개 데이터셋",
    "",
    "## 환경 점검 결과",
    "",
    "| 항목 | 요구사항 | 결과 | 확인한 환경 | 확인 방법·근거 | 후속 조치 |",
    "| --- | --- | --- | --- | --- | --- |",
    "| python3 | 3.10 이상 | 확인 불가 | Lead 실행 환경 | 가짜 프로바이더는 명령을 실행하지 않음 | 승인 후 첫 작업에서 확인 |",
    "",
    "## 사용자만 준비할 일",
    "",
    "- 공개 데이터셋 지정",
    "",
    "(가짜 프로바이더가 만든 예시입니다.)",
  ].join("\n");
  const proposedCriteria =
    "“오류 절반”을 달성했음을 보여 주는 결과 요약과 근거 산출물이 있다. (가짜 프로바이더가 목표에서 만든 예시 기준입니다.)";
  const expectedProposal = (
    goal: string,
    completionCriteria: string | null,
    feedback?: string
  ) => ({
    plan: proposalPlan(goal, feedback),
    ...(completionCriteria === null
      ? { completionCriteria: proposedCriteria }
      : {}),
    environment: proposalEnvironment,
    template: "basic-research",
    team: [{ role: "researcher", count: 2 }],
  });
  const created = () => ({
    kind: "organization_created" as const,
    wakeId: crypto.randomUUID(),
  });
  const message = (body: string, conversationId = defaultConversationId) => ({
    kind: "owner_message" as const,
    wakeId: crypto.randomUUID(),
    messageId: crypto.randomUUID(),
    conversationId,
    body,
  });

  it("requests the initial approval right after the owner creates the organization, proposing criteria only when the owner left them empty", () => {
    const withCriteria = demoLeadScript(
      at("planning", [created()], "오류 절반", "WER 10%")
    );
    expect(calls(withCriteria)).toEqual(["request_initial_approval"]);
    expect(inputOf(withCriteria)).toEqual(
      expectedProposal("오류 절반", "WER 10%")
    );

    const without = demoLeadScript(
      at("planning", [created()], "오류 절반", null)
    );
    expect(calls(without)).toEqual(["request_initial_approval"]);
    expect(inputOf(without)).toEqual(expectedProposal("오류 절반", null));
    expect(inputOf(without)).toMatchObject({
      completionCriteria: expect.stringContaining("오류 절반"),
    });
    expect(
      without.steps.some(
        (s) =>
          s.do === "send_message" &&
          s
            .body({
              request,
              context: undefined,
              sent: [],
              calls: [],
              steered: [],
              notes: [],
            })
            .includes("제안한 완료 기준")
      )
    ).toBe(true);

    // 요청 뒤 서버가 멈춰 같은 깨우기를 다시 받으면 이미 한 요청은 건너뛴다.
    const resumedRequest = at(
      "awaiting_approval",
      [created()],
      "오류 절반",
      null
    );
    const resumed = demoLeadScript(resumedRequest);
    const step = resumed.steps.find((s) => s.do === "call");
    expect(
      step?.do === "call" &&
        step.when?.({
          request: resumedRequest,
          context: undefined,
          sent: [],
          calls: [],
          steered: [],
          notes: [],
        })
    ).toBe(false);
  });

  it("proposes criteria again when resubmitting for an organization still without any", () => {
    const sentBack = {
      kind: "approval_decision" as const,
      wakeId: crypto.randomUUID(),
      approvalId: crypto.randomUUID(),
      approvalKind: "initial_research" as const,
      decision: "request_changes" as const,
      note: "기준을 구체적으로",
    };
    const resubmit = demoLeadScript(
      at("planning", [sentBack], "오류 절반", null)
    );
    expect(inputOf(resubmit)).toEqual(
      expectedProposal("오류 절반", null, "기준을 구체적으로")
    );
    expect(inputOf(resubmit)).toMatchObject({
      completionCriteria: expect.stringContaining("오류 절반"),
    });
  });

  it("reads a goal only from both `목표:` and `완료 기준:` lines", () => {
    expect(parseGoalMessage("목표: 오류 절반\n완료 기준：WER 10%")).toEqual({
      goal: "오류 절반",
      completionCriteria: "WER 10%",
    });
    expect(parseGoalMessage("오류를 줄이는 것이 목표입니다")).toBeUndefined();
    expect(parseGoalMessage("목표: 오류 절반")).toBeUndefined();
  });

  it("records the goal of an organization created without one and requests approval, resubmits after changes are requested, and otherwise replies", () => {
    expect(
      calls(
        demoLeadScript(
          at("goal_setting", [message("목표: 오류 절반\n완료 기준: WER 10%")])
        )
      )
    ).toEqual(["record_goal", "request_initial_approval"]);
    expect(
      calls(demoLeadScript(at("goal_setting", [message("안녕")])))
    ).toEqual([]);
    const sentBack = {
      kind: "approval_decision" as const,
      wakeId: crypto.randomUUID(),
      approvalId: crypto.randomUUID(),
      approvalKind: "initial_research" as const,
      decision: "request_changes" as const,
      note: "줄여 주세요",
    };
    const resubmit = demoLeadScript(at("planning", [sentBack], "오류 절반"));
    expect(calls(resubmit)).toEqual(["request_initial_approval"]);
    expect(inputOf(resubmit)).toEqual(
      expectedProposal("오류 절반", "기준", "줄여 주세요")
    );
    expect(demoLeadScript(at("researching", [message("진행 상황은?")]))).toBe(
      leadReplyScript
    );
  });

  it("replies in the conversation each owner message came from and sends what it does on its own to the default conversation", () => {
    const other = crypto.randomUUID();
    // `then` 단계를 펼친 답장들. 앞 단계의 도구 결과에 기대지 않는 시나리오만 펼친다.
    const replies = (script: Script, r: RunRequest) => {
      const state = {
        request: r,
        context: undefined,
        sent: [],
        calls: [],
        steered: [],
        notes: [],
      };
      return script.steps
        .flatMap((s) => (s.do === "then" ? s.steps(state) : [s]))
        .flatMap((s) =>
          s.do === "send_message"
            ? [{ conversationId: s.conversationId, body: s.body(state) }]
            : []
        );
    };
    const sentTo = (r: RunRequest) =>
      replies(demoLeadScript(r), r).map((m) => m.conversationId);
    const decision = {
      kind: "approval_decision" as const,
      wakeId: crypto.randomUUID(),
      approvalId: crypto.randomUUID(),
      approvalKind: "add_worker" as const,
      decision: "approve" as const,
      note: null,
    };
    const mixed = at(
      "researching",
      [message("진행 상황은?", other), message("안녕"), decision],
      "오류 절반"
    );
    expect(sentTo(mixed)).toEqual([other, defaultConversationId]);
    const bodies = replies(demoLeadScript(mixed), mixed).map((m) => m.body);
    expect(bodies).toEqual([
      "(가짜 프로바이더) 메시지 1개를 받았습니다.\n- “진행 상황은?”",
      "(가짜 프로바이더) 메시지 2개를 받았습니다.\n- “안녕”\n- 작업자 추가 승인 요청 승인",
    ]);
    // 부탁받은 일은 부탁한 대화로, 승인 직후의 분담은 기본 대화로 알린다.
    expect(sentTo(at("researching", [message("작업자 추가", other)]))).toEqual([
      other,
    ]);
    expect(
      sentTo(
        at("goal_setting", [
          message("목표: 오류 절반\n완료 기준: WER 10%", other),
        ])
      )
    ).toEqual([other]);
    expect(
      sentTo(
        at("researching", [{ ...decision, approvalKind: "initial_research" }])
      )
    ).toEqual([defaultConversationId]);
  });

  it("hands one task to each worker after the initial research approval", () => {
    const workers = [crypto.randomUUID(), crypto.randomUUID()];
    const approved = at(
      "researching",
      [
        {
          kind: "approval_decision",
          wakeId: crypto.randomUUID(),
          approvalId: crypto.randomUUID(),
          approvalKind: "initial_research",
          decision: "approve",
          note: null,
        },
      ],
      "오류 절반"
    );
    approved.context.team = [
      ...request.context.team,
      ...workers.map((id, i) => ({
        id,
        role: "worker" as const,
        name: `연구원 ${i + 1}`,
      })),
    ];
    const script = demoLeadScript(approved);
    const state = {
      request: approved,
      context: undefined,
      sent: [],
      calls: [],
      steered: [],
      notes: [],
    };
    expect(
      script.steps.flatMap((s) =>
        s.do === "call" ? [{ tool: s.tool, input: s.input?.(state) }] : []
      )
    ).toEqual(
      workers.map((id) => ({
        tool: "create_task",
        input: expect.objectContaining({ assigneeAgentId: id }),
      }))
    );
  });

  it("adds a worker when the owner asks, and only replies to a worker addition's decision", () => {
    const state = (r: RunRequest) => ({
      request: r,
      context: undefined,
      sent: [],
      calls: [],
      steered: [],
      notes: [],
    });
    const asked = at("researching", [message("작업자 추가: researcher")]);
    const script = demoLeadScript(asked);
    expect(calls(script)).toEqual(["add_worker"]);
    const step = script.steps.find((s) => s.do === "call");
    expect(step?.do === "call" && step.input?.(state(asked))).toEqual({
      role: "researcher",
    });
    const plain = demoLeadScript(
      at("researching", [message("작업자 추가해 주세요")])
    );
    const plainStep = plain.steps.find((s) => s.do === "call");
    expect(
      plainStep?.do === "call" &&
        plainStep.input?.(state(at("researching", [])))
    ).toEqual({ role: "researcher" });
    // 부정문·단순 언급은 부탁이 아니다.
    for (const body of [
      "작업자 추가하지 마세요",
      "작업자 추가는 나중에 합시다",
      "작업자 추가\n하지 마세요",
    ])
      expect(demoLeadScript(at("researching", [message(body)]))).toBe(
        leadReplyScript
      );
    // 작업자 추가는 연구 진행에서만 연다.
    expect(
      calls(demoLeadScript(at("result_review", [message("작업자 추가")])))
    ).toEqual([]);

    for (const decision of ["approve", "reject"] as const)
      expect(
        demoLeadScript(
          at(
            "researching",
            [
              {
                kind: "approval_decision",
                wakeId: crypto.randomUUID(),
                approvalId: crypto.randomUUID(),
                approvalKind: "add_worker",
                decision,
                note: decision === "reject" ? "충분합니다" : null,
              },
            ],
            "오류 절반"
          )
        )
      ).toBe(leadReplyScript);
  });

  it("fails the run when the owner asks for a failure drill in any stage, not when it is merely mentioned", () => {
    for (const stage of ["goal_setting", "researching"] as const)
      expect(
        demoLeadScript(at(stage, [message("실패 연습 해 주세요")])).steps
      ).toEqual([
        {
          do: "fail",
          error: "(가짜 프로바이더) 사용자가 부탁한 실패 연습입니다.",
        },
      ]);
    expect(
      demoLeadScript(at("researching", [message("실패 연습은 하지 마세요")]))
    ).toBe(leadReplyScript);
  });

  it("reads its context, then holds the run until it is cancelled when the owner asks for a hold drill in any stage", async () => {
    for (const stage of ["goal_setting", "researching"] as const) {
      const { steps } = demoLeadScript(
        at(stage, [message("실행 유지 연습 해 주세요")])
      );
      expect(steps).toEqual([
        { do: "read_context" },
        { do: "hold", until: expect.any(Function) },
      ]);
      const hold = present(
        steps.find((step) => step.do === "hold"),
        "the step that holds"
      );
      const controller = new AbortController();
      const reason = new Error("cancel");
      const held = folders.acquire(
        (signal) => hold.until(AbortSignal.any([controller.signal, signal])),
        "ends by itself",
        "the held scenario run",
        { cap: stageTierMs.step, cancel: { endMs: stageTierMs.step } }
      );
      controller.abort(reason);
      expect(await folders.rejection(held, "PROVIDER_EXECUTE")).toBe(reason);
    }
    expect(
      demoLeadScript(
        at("researching", [message("실행 유지 연습은 하지 마세요")])
      )
    ).toBe(leadReplyScript);
  });

  it("submits a result only when the owner asks for it, not when the message merely mentions it", () => {
    for (const body of [
      "결과 제출 부탁해요",
      "결과를 제출해 주세요",
      "결과 제출을 시도해 주세요",
    ])
      expect(demoLeadScript(at("researching", [message(body)]))).not.toBe(
        leadReplyScript
      );
    for (const body of [
      "결과 제출하지 마세요",
      "결과 제출은 나중에 합시다",
      "결과 제출\n하지 마세요",
    ])
      expect(demoLeadScript(at("researching", [message(body)]))).toBe(
        leadReplyScript
      );
  });

  it("keeps the demo Lead's result submission within the contract's evidence and summary limits and says what it left out", async () => {
    const now = new Date().toISOString();
    const lead = ids.agentId;
    const researching: RunRequest = {
      ...request,
      wakeReasons: [
        {
          kind: "owner_message",
          wakeId: crypto.randomUUID(),
          messageId: crypto.randomUUID(),
          conversationId: defaultConversationId,
          body: "결과 제출 부탁해요",
        },
      ],
      context: {
        ...request.context,
        organization: {
          ...request.context.organization,
          stage: "researching",
          goal: "오류 유형을 정리한다",
          completionCriteria: "유형 목록",
        },
      },
    };
    // 상한보다 많은 완료 작업. 작업마다 산출물 하나와 가장 긴 자기 보고를 남겼다.
    const tasks: TaskDetail[] = Array.from(
      { length: resultArtifactsMax + 10 },
      (_, i) => ({
        id: crypto.randomUUID(),
        organizationId: ids.organizationId,
        title: `작업 ${i + 1}`,
        description: "",
        status: "completed",
        assigneeAgentId: lead,
        parentTaskId: null,
        researchNodeId: null,
        createdByAgentId: lead,
        createdByRunId: ids.runId,
        startedAt: now,
        report: {
          summary: "보".repeat(taskReportMaxLength),
          agentId: lead,
          runId: ids.runId,
          completedAt: now,
        },
        createdAt: now,
        comments: [],
        artifacts: [
          {
            id: crypto.randomUUID(),
            organizationId: ids.organizationId,
            taskId: crypto.randomUUID(),
            title: `메모 ${i + 1}`,
            format: "markdown",
            createdByAgentId: lead,
            createdByRunId: ids.runId,
            createdAt: now,
          },
        ],
      })
    );
    const submitted: unknown[] = [];
    const sent: string[] = [];
    const requests: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const path = url.pathname.replace("/api/tools", "");
      const bodyText = init?.body ? String(init.body) : undefined;
      const body = bodyText ? JSON.parse(bodyText) : undefined;
      init?.signal?.throwIfAborted();
      requests.push(`${method} ${path}`);
      if (method === "GET" && path === "/run-context")
        return Response.json({
          identity: researching.identity,
          wakeReasons: researching.wakeReasons,
          context: researching.context,
        });
      if (method === "GET" && path === "/tasks")
        return Response.json(
          tasks.map(({ comments: _c, artifacts: _a, ...task }) => task)
        );
      if (method === "GET" && path.startsWith("/tasks/")) {
        return Response.json(
          present(
            tasks.find((t) => t.id === path.slice("/tasks/".length)),
            `the fixture's task for ${path}`
          )
        );
      }
      if (method === "POST" && path === "/results") {
        submitted.push(body);
        // 서버처럼 계약 밖 입력은 422로 거부한다.
        const parsed = submitResultInputSchema.safeParse(body);
        if (!parsed.success)
          return Response.json(
            { error: { code: "invalid_input" } },
            { status: 422 }
          );
        return Response.json(
          resultSubmissionSchema.parse({
            id: crypto.randomUUID(),
            organizationId: ids.organizationId,
            status: "pending",
            submittedByAgentId: lead,
            submittedByRunId: ids.runId,
            previousSubmissionId: null,
            createdAt: now,
            decidedAt: null,
            summary: parsed.data.summary,
            goal: "오류 유형을 정리한다",
            completionCriteria: "유형 목록",
            artifacts: [],
            decisionNote: null,
          }),
          { status: 201 }
        );
      }
      if (method === "POST" && path === "/messages") {
        const message = orgTools.send_message.input.parse(body);
        sent.push(message.body);
        return Response.json(
          {
            id: crypto.randomUUID(),
            organizationId: ids.organizationId,
            agentId: lead,
            conversationId: message.conversationId ?? defaultConversationId,
            author: "agent",
            body: message.body,
            delivery: null,
            sentByRunId: ids.runId,
            deliveredToRunId: null,
            deliveredAt: null,
            createdAt: now,
          },
          { status: 201 }
        );
      }
      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    };
    const c = control();

    const result = await folders.step(
      "PROVIDER_EXECUTE",
      (signal) =>
        createScriptedRuntime({ fetch }).execute(researching, {
          signal: AbortSignal.any([c.controller.signal, signal]),
          emit: c.emit,
        }),
      { cancel: { endMs: stageTierMs.step } }
    );

    expect(result).toEqual(
      runResult("completed", { summary: "결과를 제출했습니다." })
    );
    const reports = tasks.map(
      (t) => `- ${t.title}: ${t.report?.summary ?? ""}`
    );
    const summaryLines = (n: number) =>
      [
        "# 결과 요약",
        "",
        "목표: 오류 유형을 정리한다",
        "",
        `완료한 작업 ${tasks.length}개의 자기 보고:`,
        ...reports.slice(0, n),
        ...(n < reports.length
          ? [
              `- 작업 ${reports.length - n}개의 자기 보고는 길이 제한으로 생략했습니다.`,
            ]
          : []),
        "",
        "(가짜 프로바이더가 만든 예시 요약입니다. 완료 기준 충족을 판단하지 않았습니다.)",
      ].join("\n");
    let kept = tasks.length;
    while (kept > 0 && summaryLines(kept).length > resultSummaryMaxLength)
      kept--;
    expect(kept).toBeLessThan(tasks.length);
    const expectedSummary = summaryLines(kept);
    expect(
      submitted.map((given) => submitResultInputSchema.parse(given))
    ).toEqual([
      {
        summary: expectedSummary,
        artifactIds: tasks
          .slice(0, resultArtifactsMax)
          .flatMap((t) => t.artifacts.map(({ id }) => id)),
      },
    ]);
    expect(sent).toEqual([
      `(가짜 프로바이더) 결과를 근거 산출물 ${tasks.length}개 중 ${resultArtifactsMax}개(제출 상한)와 함께 제출했습니다. Inbox에서 검토하고 수정 요청 또는 최종 완료를 결정해 주세요.`,
    ]);
    expect(requests).toEqual([
      "GET /run-context",
      "GET /tasks",
      ...tasks.map((t) => `GET /tasks/${t.id}`),
      "POST /results",
      "POST /messages",
    ]);
  });
});

describe("demo worker scenario", () => {
  const worker = (wakeReasons: RunRequest["wakeReasons"]): RunRequest => ({
    ...request,
    wakeReasons,
    context: {
      ...request.context,
      organization: { ...request.context.organization, stage: "researching" },
      agent: { ...request.context.agent, role: "worker", name: "연구원 1" },
      researchFlow: {
        nodeKinds: [{ name: "problem", label: "연구 문제" }],
        linkKinds: [],
      },
    },
  });

  it("fails or holds the run when the owner asks for a drill in a task comment, and only replies when the drill is merely mentioned", async () => {
    const comment = (body: string) =>
      worker([
        {
          kind: "task_comment",
          wakeId: crypto.randomUUID(),
          taskId: crypto.randomUUID(),
          commentId: crypto.randomUUID(),
          body,
        },
      ]);
    expect(demoWorkerScript(comment("실패 연습 해 주세요")).steps).toEqual([
      {
        do: "fail",
        error: "(가짜 프로바이더) 사용자가 부탁한 실패 연습입니다.",
      },
    ]);
    const { steps } = demoWorkerScript(comment("실행 유지 연습"));
    expect(steps).toEqual([
      { do: "read_context" },
      { do: "hold", until: expect.any(Function) },
    ]);
    const hold = present(
      steps.find((step) => step.do === "hold"),
      "the step that holds"
    );
    const controller = new AbortController();
    const reason = new Error("cancel");
    const held = folders.acquire(
      (signal) => hold.until(AbortSignal.any([controller.signal, signal])),
      "ends by itself",
      "the held scenario run",
      { cap: stageTierMs.step, cancel: { endMs: stageTierMs.step } }
    );
    controller.abort(reason);
    expect(await folders.rejection(held, "PROVIDER_EXECUTE")).toBe(reason);
    expect(
      demoWorkerScript(comment("실행 유지 연습은 하지 마세요")).steps.map(
        (s) => s.do
      )
    ).toEqual(["read_context", "call"]);
  });

  it("starts an assigned task, records an artifact and a research node linked to the task, and completes it with a self-report, replying to comments on the task", () => {
    const taskId = crypto.randomUUID();
    const script = defaultScriptSelector(
      worker([
        {
          kind: "task_assigned",
          wakeId: crypto.randomUUID(),
          taskId,
          title: "자료 조사",
        },
        {
          kind: "task_comment",
          wakeId: crypto.randomUUID(),
          taskId,
          commentId: crypto.randomUUID(),
          body: "근거를 보강해 주세요",
        },
      ])
    )!;
    const state: ScriptState = {
      request,
      context: undefined,
      sent: [],
      calls: [],
      steered: [],
      notes: [],
    };
    /** 그 상태에서 부를 도구와 입력, 차례대로. */
    const callsIn = (
      at: ScriptState,
      steps: ScriptStep[] = script.steps
    ): { tool: string; input: unknown }[] =>
      steps.flatMap((s) => {
        switch (s.do) {
          case "then":
            return callsIn(at, s.steps(at));
          case "call":
            return s.when && !s.when(at)
              ? []
              : [{ tool: s.tool, input: s.input?.(at) }];
          case "read_context":
          case "emit":
          case "send_message":
          case "read_message":
          case "hold":
          case "until_steered":
          case "note":
          case "fail":
            return [];
        }
      });
    const comment = {
      tool: "comment_task",
      input: {
        taskId,
        body: "(가짜 프로바이더) 댓글을 받았습니다: “근거를 보강해 주세요” 다음 작업에 반영하겠습니다.",
      },
    };
    // 착수하지 못한 작업에는 산출물·노드·완료를 남기지 않는다.
    expect(callsIn(state)).toEqual([
      { tool: "get_task", input: { taskId } },
      { tool: "start_task", input: { taskId } },
      comment,
    ]);
    // 착수했으면 템플릿의 첫 종류로 작업 제목의 노드를 만들고, 만든 노드에 작업을 연결한다.
    const { organizationId, agentId, runId } = request.identity;
    const createdAt = "2026-01-01T00:00:00.000Z";
    const nodeId = crypto.randomUUID();
    const startedCall: ToolCallRecord = {
      tool: "start_task",
      ok: true,
      output: {
        id: taskId,
        organizationId,
        title: "자료 조사",
        description: "",
        status: "in_progress",
        assigneeAgentId: agentId,
        createdByAgentId: agentId,
        createdByRunId: runId,
        parentTaskId: null,
        researchNodeId: null,
        report: null,
        createdAt,
        startedAt: createdAt,
      },
    };
    const created: ToolCallRecord = {
      tool: "create_research_node",
      ok: true,
      output: {
        id: nodeId,
        organizationId,
        kind: "problem",
        title: "자료 조사",
        body: "",
        status: "proposed",
        statusBeforeDiscard: null,
        parentNodeId: null,
        createdBy: { author: "agent", agentId, runId },
        createdAt,
        updatedAt: createdAt,
      },
    };
    const before = [
      { tool: "get_task", input: { taskId } },
      { tool: "start_task", input: { taskId } },
      {
        tool: "record_artifact",
        input: expect.objectContaining({ taskId, format: "markdown" }),
      },
      {
        tool: "create_research_node",
        input: {
          kind: "problem",
          title: "자료 조사",
          body: "작업 “자료 조사”에서 정리한 연구 문제 후보. 근거는 이 작업의 산출물에 있습니다. (가짜 프로바이더가 만든 예시입니다.)",
        },
      },
    ];
    const completed = {
      tool: "complete_task",
      input: expect.objectContaining({ taskId }),
    };
    expect(callsIn({ ...state, calls: [startedCall] })).toEqual([
      ...before,
      completed,
      comment,
    ]);
    expect(callsIn({ ...state, calls: [startedCall, created] })).toEqual([
      ...before,
      {
        tool: "link_task_research_node",
        input: { taskId, researchNodeId: nodeId },
      },
      completed,
      comment,
    ]);
  });
});
