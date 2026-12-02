import { createHash } from "node:crypto";
import {
  approves,
  isOrgToolRead,
  resultArtifactsMax,
  type AddWorkerResult,
  type ApprovalDecision,
  resultSummaryMaxLength,
  type ConversationMessage,
  type LifecycleStage,
  type OrgToolInput,
  type OrgToolName,
  type RequestInitialApprovalInput,
  type RunContextResponse,
  type ProviderCapabilities,
  type ProviderReadinessCheck,
  type RunRequest,
  type RunResult,
  type RuntimeAdapter,
  type SteerMessage,
  type SteerOutcome,
  type Usage,
  type Task,
  type TaskDetail,
  type WakeKind,
  type WakeReason,
} from "@babojubot/contracts";
import { z } from "zod";
import { createOrgToolClient, OrgToolError } from "./tools-client.ts";

// 가짜 프로바이더. 모델을 부르지 않고 에이전트(Role)와 깨우기 사유에 맞는 시나리오 단계를 실행한다.
// 각 단계는 실행 시도별 토큰으로 실제 조직 도구 HTTP 경로를 부르며 DB를 직접 쓰지 않는다.

/** 조직 도구 호출 하나의 결과. 거부를 허용한 단계는 거부도 결과로 남긴다. */
export type ToolCallRecord =
  | { tool: OrgToolName; ok: true; output: unknown }
  | { tool: OrgToolName; ok: false; status: number; code: string | undefined };

/** 시나리오가 진행하며 쌓는 상태. */
export type ScriptState = {
  request: RunRequest;
  context: RunContextResponse | undefined;
  sent: ConversationMessage[];
  calls: ToolCallRecord[];
  /** 이 실행 시도가 실행 중에 받은 끼워 넣은 메시지. 시나리오가 끝나면 받은 말을 반영해 답장한다. */
  steered: SteerMessage[];
  /** 세션 메모: 세션에 담아 다음 실행 시도로 이어 가는 말. 이어 간 세션의 메모로 시작한다(에이전트 기억과 다르다). */
  notes: string[];
};

export type ScriptStep =
  /** 내 실행 맥락 조회. */
  | { do: "read_context" }
  /** 공개 활동을 낸다. Control Plane이 허용하지 않는 값은 버려진다. */
  | { do: "emit"; activity: unknown }
  /** Lead 대화에 답장한다. `conversationId`가 없으면 서버가 받은 사용자 메시지의 대화(없으면 기본 대화)로 보낸다. */
  | {
      do: "send_message";
      body: (state: ScriptState) => string;
      conversationId?: string;
    }
  /** 조직 안의 메시지 하나를 조회한다. */
  | { do: "read_message"; messageId: (state: ScriptState) => string }
  /**
   * 조직 도구 하나를 부른다. 입력은 경로 변수(`taskId` 등)까지 담은 하나다.
   * `allowRefusal`이면 거부돼도 결과로 남기고 다음 단계로 간다. `when`이 거짓이면 부르지 않고 건너뛴다.
   */
  | {
      do: "call";
      tool: OrgToolName;
      input?: (state: ScriptState) => Record<string, unknown>;
      allowRefusal?: boolean;
      when?: (state: ScriptState) => boolean;
    }
  /** 앞 단계의 결과로 이어서 실행할 단계를 정한다. 정한 단계는 바로 다음에 실행한다. */
  | { do: "then"; steps: (state: ScriptState) => ScriptStep[] }
  /** 테스트가 정한 조건까지 멈춘다. 취소되면 reject해야 한다. */
  | { do: "hold"; until: (signal: AbortSignal) => Promise<void> }
  /** 끼워 넣은 메시지를 하나 받을 때까지 멈춘다(이미 받았으면 바로 지나간다). 취소되면 취소로 끝난다. */
  | { do: "until_steered" }
  /** 세션 메모에 말 하나를 더한다. 세션을 이어 가는 다음 실행 시도가 그 메모를 받는다. */
  | { do: "note"; note: string }
  /** 프로바이더 오류를 흉내 낸다. */
  | { do: "fail"; error: string };

export type Script = {
  steps: ScriptStep[];
  summary?: (state: ScriptState) => string;
};

export type ScriptSelector = (request: RunRequest) => Script | undefined;

const quote = (body: string) =>
  `“${body.length > 80 ? `${body.slice(0, 80)}…` : body}”`;

const decisionLabel = {
  approve: "승인",
  reject: "반려",
  request_changes: "수정 요청",
} as const;

const approvalKindLabel = {
  initial_research: "초기 연구 승인 요청",
  add_worker: "작업자 추가 승인 요청",
} as const;

/** 승인 결정이 승인한 계획을 되돌려 보내는지 갈래마다 여기서 정한다. */
function sendsBack(decision: ApprovalDecision): boolean {
  switch (decision) {
    case "approve":
      return false;
    case "reject":
    case "request_changes":
      return true;
  }
}

/** 깨우기 사유 한 줄. */
export function describeWakeReason(reason: WakeReason): string {
  switch (reason.kind) {
    case "owner_message":
      return quote(reason.body);
    case "approval_decision":
      return `${approvalKindLabel[reason.approvalKind]} ${decisionLabel[reason.decision]}${reason.note ? `: ${quote(reason.note)}` : ""}`;
    case "task_assigned":
      return `작업 ${quote(reason.title)}을 맡음`;
    case "task_completed":
      return `작업 ${quote(reason.title)} 완료, 자기 보고: ${quote(reason.summary)}`;
    case "task_comment":
      return `작업 댓글 ${quote(reason.body)}`;
    case "agent_to_agent_message":
      return `에이전트 메시지 ${quote(reason.body)}`;
    case "research_map_edit":
      return `사용자의 연구 지도 편집: ${reason.summary}`;
    case "instruction_edit":
      return `사용자가 지침 사본 ${reason.path}을 revision ${reason.revision}으로 저장함`;
    case "result_changes_requested":
      return `제출한 결과에 수정 요청: ${quote(reason.note)}`;
    case "organization_created":
      return "사용자가 연구 목표를 적어 조직을 만듦";
    case "heartbeat":
      return "heartbeat 간격이 지남";
    case "intent_recovery":
      return `서버 재시작으로 끝난 실행 시도의 쓰기 ${reason.intents.length}개 결과를 받음`;
  }
}

/** Lead의 기본 대화. 사용자 메시지 없이 스스로 보내는 메시지가 간다. Lead가 아니면 대화가 없다. */
export const defaultConversationOf = (request: RunRequest) =>
  request.context.conversations.find((c) => c.isDefault)?.id;

/** 깨우기 사유에 답장할 대화: 사용자 메시지는 그 메시지의 대화, 그 밖의 사유는 기본 대화. */
export const replyConversationOf = (
  request: RunRequest,
  reason: WakeReason
) => {
  switch (reason.kind) {
    case "owner_message":
      return reason.conversationId;
    case "approval_decision":
    case "task_assigned":
    case "task_completed":
    case "task_comment":
    case "agent_to_agent_message":
    case "research_map_edit":
    case "instruction_edit":
    case "result_changes_requested":
    case "organization_created":
    case "heartbeat":
    case "intent_recovery":
      return defaultConversationOf(request);
  }
};

/** 받은 깨우기 사유를 답장할 대화별로 나눈다. 대화는 처음 나온 순서대로다. */
function reasonsByConversation(request: RunRequest) {
  const groups = new Map<string | undefined, WakeReason[]>();
  for (const reason of request.wakeReasons) {
    const key = replyConversationOf(request, reason);
    groups.set(key, [...(groups.get(key) ?? []), reason]);
  }
  return [...groups];
}

/** 받은 깨우기 사유를 모두 짚는 답장. */
const replyToWakeReasons = (reasons: WakeReason[]) =>
  [
    `(가짜 프로바이더) 메시지 ${reasons.length}개를 받았습니다.`,
    ...reasons.map((r) => `- ${describeWakeReason(r)}`),
  ].join("\n");

/**
 * 받은 깨우기 사유에 대화마다 하나씩 답장한다. 사용자 메시지는 그 메시지의 대화로, 그 밖의 사유는 기본 대화로 간다.
 * `extra`는 사용자 메시지가 있는 대화의 답장 끝에 붙인다.
 */
const leadReplySteps = (extra?: string): ScriptStep[] => [
  { do: "read_context" },
  {
    do: "emit",
    activity: { type: "progress", text: "받은 메시지를 읽었습니다." },
  },
  {
    do: "then",
    steps: ({ request }) =>
      reasonsByConversation(request).map(
        ([conversationId, reasons]): ScriptStep => ({
          do: "send_message",
          conversationId,
          body: () =>
            [
              replyToWakeReasons(reasons),
              ...(extra && reasons.some((r) => r.kind === "owner_message")
                ? [extra]
                : []),
            ].join("\n"),
        })
      ),
  },
];

/** 사건 없이 heartbeat로만 깨어났을 때: 맥락을 읽고 활동만 남긴다. 사용자에게 답장하지 않는다. */
export const heartbeatScript: Script = {
  steps: [
    { do: "read_context" },
    {
      do: "emit",
      activity: {
        type: "progress",
        text: "heartbeat로 깨어나 맥락을 확인했습니다. 새 사건이 없어 할 일이 없습니다.",
      },
    },
  ],
  summary: () => "heartbeat: 새 사건이 없습니다.",
};

/**
 * 사용자 메시지에 대한 Lead의 기본 시나리오: 맥락을 읽고 받은 깨우기 사유를 모두 짚어 답장한다.
 * 여러 대화의 사용자 메시지를 받으면 대화마다 답장하고, 사용자 메시지가 아닌 사유는 기본 대화에서 짚는다.
 */
export const leadReplyScript: Script = {
  steps: leadReplySteps(),
  summary: ({ sent, request }) =>
    `깨우기 ${request.wakeReasons.length}개에 답장 ${sent.length}개를 보냈습니다.`,
};

/** 가짜 Lead가 목표에서 만드는 예시 완료 기준. 사용자가 완료 기준을 비워 둔 조직의 초기 연구 승인 요청에 낸다. */
export function demoCompletionCriteria(goal: string): string {
  return `“${goal}”을 달성했음을 보여 주는 결과 요약과 근거 산출물이 있다. (가짜 프로바이더가 목표에서 만든 예시 기준입니다.)`;
}

/**
 * 데모용 초기 연구 승인 요청. 목표를 그대로 옮긴 계획, 연구원 두 명, 기본 연구 흐름 템플릿.
 * 조직에 완료 기준이 없으면 목표에서 만든 완료 기준을 제안한다. 반려·수정 요청을 받았으면 그 사유를 계획에 적는다.
 */
export function demoProposal(
  organization: { goal: string; completionCriteria: string | null },
  feedback?: string | null
): RequestInitialApprovalInput {
  const { goal } = organization;
  return {
    plan: [
      `# 초기 연구 계획`,
      ``,
      `목표: ${goal}`,
      ``,
      `1. 연구 문제를 목록화한다.`,
      `2. 문제마다 가설·아이디어와 검증 방법을 세운다.`,
      `3. 연구원 두 명이 실험·검증을 나눠 수행하고 결과를 평가한다.`,
      ...(feedback ? [``, `반영한 사용자 의견: ${feedback}`] : []),
    ].join("\n"),
    ...(organization.completionCriteria
      ? {}
      : { completionCriteria: demoCompletionCriteria(goal) }),
    environment: [
      `# 연구 환경 명세`,
      ``,
      `- compute: 로컬 CPU`,
      `- 데이터: 사용자가 지정할 공개 데이터셋`,
      ``,
      `## 환경 점검 결과`,
      ``,
      `| 항목 | 요구사항 | 결과 | 확인한 환경 | 확인 방법·근거 | 후속 조치 |`,
      `| --- | --- | --- | --- | --- | --- |`,
      `| python3 | 3.10 이상 | 확인 불가 | Lead 실행 환경 | 가짜 프로바이더는 명령을 실행하지 않음 | 승인 후 첫 작업에서 확인 |`,
      ``,
      `## 사용자만 준비할 일`,
      ``,
      `- 공개 데이터셋 지정`,
      ``,
      `(가짜 프로바이더가 만든 예시입니다.)`,
    ].join("\n"),
    team: [{ role: "researcher", count: 2 }],
    template: "basic-research",
  };
}

/** 사용자 메시지에서 `목표:`·`완료 기준:` 줄을 읽는다. 둘 다 있을 때만 목표로 기록한다. */
export function parseGoalMessage(
  body: string
): { goal: string; completionCriteria: string } | undefined {
  const line = (label: string) =>
    new RegExp(`^\\s*${label}\\s*[:：]\\s*(.+)$`, "m").exec(body)?.[1]?.trim();
  const goal = line("목표");
  const completionCriteria = line("완료 기준");
  return goal && completionCriteria ? { goal, completionCriteria } : undefined;
}

/** 이 단계가 계획을 제안하는 흐름인지 갈래마다 여기서 정한다. */
function proposes(stage: LifecycleStage): boolean {
  switch (stage) {
    case "planning":
    case "awaiting_approval":
      return true;
    case "goal_setting":
    case "researching":
    case "paused":
    case "result_review":
    case "completed":
    case "stopped":
      return false;
  }
}

/** 이 단계에 초기 연구 승인 요청을 보내는지 갈래마다 여기서 정한다. */
function requestsApproval(stage: LifecycleStage): boolean {
  switch (stage) {
    case "awaiting_approval":
      return false;
    case "goal_setting":
    case "planning":
    case "researching":
    case "paused":
    case "result_review":
    case "completed":
    case "stopped":
      return true;
  }
}

/**
 * 가짜 Lead의 데모 흐름. 실제 판단 없이 단계와 깨우기 사유로 정한다.
 * - 계획 수립(조직 생성으로 깨어남): 사용자가 생성 때 적은 목표로 곧바로 초기 연구 승인을 요청한다.
 *   사용자가 완료 기준을 비워 두었으면 목표에서 만든 완료 기준을 함께 제안한다(`demoProposal`).
 * - 목표 설정(목표 없이 만든 예전 조직): `목표:`·`완료 기준:` 줄이 있는 메시지를 받으면 목표를 기록하고 곧바로 초기 연구 승인을 요청한다.
 * - 계획 수립(반려·수정 요청을 받음): 사유를 반영한 새 요청을 제출한다. 완료 기준이 아직 없으면 다시 제안한다.
 * - 연구 진행(초기 연구 승인을 받음): 작업자마다 작업을 하나씩 만들어 맡긴다.
 * - 부탁은 메시지 전체가 명령일 때만 인정한다(`requestMessage`). 부정문이나 단순 언급은 그 밖의 메시지로 답장만 한다.
 * - 연구 진행(사용자가 `작업자 추가`를 부탁함): `작업자 추가: <Role>` 줄의 Role(없으면 researcher)로 작업자를 추가한다.
 *   승인 정책이 켜져 있으면 승인 요청이 되었다고 알린다. 작업자 추가 요청의 결정에는 답장만 한다.
 * - 연구 진행(사용자가 `결과 제출`을 부탁하거나 제출한 결과에 수정을 요청함): 완료한 작업의 산출물을 근거로 결과를 제출한다.
 *   가짜 프로바이더는 완료 기준 충족을 판단하지 않으므로 사용자의 부탁이 제출 시점이다.
 * - 어느 단계든 사용자가 `실패 연습`을 부탁함: 아무것도 쓰지 않고 실행 시도를 실패로 끝낸다(Inbox·알림의 실패 항목 확인용).
 * - 어느 단계든 사용자가 `실행 유지 연습`을 부탁함: 맥락을 읽은 뒤(일을 시작했다는 신호) 아무것도 쓰지 않고 취소될 때까지 실행 시도를
 *   끝내지 않는다(대시보드의 실행 중 확인용).
 * - 어느 단계든 사용자가 `끼워 넣기 연습`을 부탁함: 맥락을 읽고 끼워 넣을 말을 기다린다는 진행 활동을 남긴 뒤, 실행 중에 끼워 넣은
 *   말을 받을 때까지 끝내지 않는다. 받은 말은 끝날 때 반영했다고 답한다(실행 중에 받은 말은 어느 시나리오든 이렇게 답한다).
 * - `메모해 주세요: <말>`: 그 말을 세션 메모에 담고 답한다. `세션 메모를 알려 주세요`: 이어 간 세션의 메모를 알린다(세션 이어가기 확인용).
 * - heartbeat로만 깨어남: 맥락만 읽고 답장하지 않는다(`heartbeatScript`).
 * - 그 밖(하위 작업 완료, 결과 검토 중의 메시지 등): 받은 깨우기 사유에 답장한다.
 *
 * 단계를 바꾸는 쓰기(목표 기록 → 계획 수립, 초기 연구 승인 요청 → 승인 대기, 결과 제출 → 결과 검토 중) 뒤에 서버가 멈추면,
 * 같은 깨우기를 다시 받은 실행 시도는 바뀐 단계에서 시작한다. 그때는 저장된 단계·목표로 이미 한 쓰기를 알아보고 건너뛰어
 * 그 흐름의 남은 단계부터 이어 간다. 단계 규칙은 그대로라 끝난 단계의 도구를 다시 부르지 않는다.
 */
export function demoLeadScript(request: RunRequest): Script {
  const {
    stage,
    goal: recorded,
    completionCriteria,
  } = request.context.organization;
  const ownerMessages = request.wakeReasons.filter(
    (r): r is Extract<WakeReason, { kind: "owner_message" }> =>
      r.kind === "owner_message"
  );
  const messages = ownerMessages.map((r) => r.body);
  const defaultConversation = defaultConversationOf(request);
  // 부탁한 사용자 메시지의 대화로 알린다. 사용자 메시지 없이 한 일은 기본 대화로 알린다.
  const conversationOfMessage = (body: string | undefined) =>
    ownerMessages.findLast((r) => r.body === body)?.conversationId ??
    defaultConversation;
  const goals = ownerMessages.flatMap((r) => {
    const parsed = parseGoalMessage(r.body);
    return parsed ? [{ ...parsed, conversationId: r.conversationId }] : [];
  });
  const sentBack = request.wakeReasons.findLast(
    (r): r is Extract<WakeReason, { kind: "approval_decision" }> =>
      r.kind === "approval_decision" && sendsBack(r.decision)
  );
  const proposing = proposes(stage);
  if (messages.some((m) => failureDrill.test(m)))
    return {
      steps: [
        {
          do: "fail",
          error: "(가짜 프로바이더) 사용자가 부탁한 실패 연습입니다.",
        },
      ],
    };
  if (messages.some((m) => holdDrill.test(m)))
    return {
      steps: [{ do: "read_context" }, { do: "hold", until: untilCancelled }],
    };
  if (messages.some((m) => steerDrill.test(m)))
    return {
      steps: [
        { do: "read_context" },
        {
          do: "emit",
          activity: { type: "progress", text: "끼워 넣을 말을 기다립니다." },
        },
        { do: "until_steered" },
      ],
      summary: () => "실행 중에 끼워 넣은 말을 받아 반영했습니다.",
    };
  const notes = messages.flatMap((m) => {
    const note = notePattern.exec(m)?.[1]?.trim();
    return note ? [{ note, message: m }] : [];
  });
  if (notes.length)
    return {
      steps: notes.flatMap(({ note, message }): ScriptStep[] => [
        { do: "note", note },
        {
          do: "send_message",
          body: () =>
            `(가짜 프로바이더) 세션 메모에 담았습니다: ${quote(note)}`,
          conversationId: conversationOfMessage(message),
        },
      ]),
      summary: () => `말 ${notes.length}개를 세션 메모에 담았습니다.`,
    };
  const recall = messages.find((m) => notesDrill.test(m));
  if (recall)
    return {
      steps: [
        {
          do: "send_message",
          body: ({ notes }) =>
            notes.length
              ? `(가짜 프로바이더) 세션 메모: ${notes.map(quote).join(", ")}`
              : "(가짜 프로바이더) 세션 메모가 없습니다.",
          conversationId: conversationOfMessage(recall),
        },
      ],
      summary: ({ notes }) => `세션 메모 ${notes.length}개를 알렸습니다.`,
    };

  const created = request.wakeReasons.some(
    (r) => r.kind === "organization_created"
  );
  if (created && proposing && !sentBack && recorded)
    return {
      steps: [
        { do: "read_context" },
        {
          do: "call",
          tool: "request_initial_approval",
          input: () => demoProposal({ goal: recorded, completionCriteria }),
          when: () => stage === "planning",
        },
        {
          // 사용자 메시지 없이 깨어나 한 일이므로 기본 대화로 알린다.
          do: "send_message",
          conversationId: defaultConversation,
          body: () =>
            `(가짜 프로바이더) 초기 연구 승인을 요청했습니다. Inbox에서 계획·팀·연구 환경 명세${completionCriteria ? "" : "와 제가 제안한 완료 기준"}을 검토해 주세요.`,
        },
      ],
      summary: () => "초기 연구 승인을 요청했습니다.",
    };

  // 아래 목표 메시지 흐름은 목표 없이 만든 예전 조직용이다. 목표 설정에서는 마지막 목표 메시지를 기록한다. 계획 수립·승인 대기에서는 받은 목표 메시지 중 이미 기록한 목표가 있으면
  // 그 흐름을 이어 간다. 다시 대기한 깨우기에 새 메시지가 합쳐져도 마지막 메시지와 상관없이 기록한 목표를 찾는다.
  let goal: (typeof goals)[number] | undefined;
  switch (stage) {
    case "goal_setting":
      goal = goals.at(-1);
      break;
    case "planning":
    case "awaiting_approval":
      goal = !sentBack
        ? goals.find(
            (g) =>
              g.goal === recorded && g.completionCriteria === completionCriteria
          )
        : undefined;
      break;
    case "researching":
    case "paused":
    case "result_review":
    case "completed":
    case "stopped":
      goal = undefined;
      break;
  }
  // 기록한 목표와 다른 목표 메시지. 목표 설정이 끝나면 목표를 기록하는 도구가 닫히므로 반영하지 않았다고 알린다.
  const ignoredGoals = goals.filter(
    (g) =>
      g.goal !== goal?.goal || g.completionCriteria !== goal.completionCriteria
  );
  if (goal)
    return {
      steps: [
        { do: "read_context" },
        {
          do: "call",
          tool: "record_goal",
          input: () => ({
            goal: goal.goal,
            completionCriteria: goal.completionCriteria,
          }),
          when: () => stage === "goal_setting",
        },
        {
          do: "call",
          tool: "request_initial_approval",
          input: () => demoProposal(goal),
          when: () => requestsApproval(stage),
        },
        {
          do: "send_message",
          conversationId: goal.conversationId,
          body: () =>
            [
              `(가짜 프로바이더) 목표와 완료 기준을 기록하고 초기 연구 승인을 요청했습니다. Inbox에서 계획·팀·연구 환경 명세를 검토해 주세요.`,
              ...ignoredGoals.map(
                (g) =>
                  `- 함께 받은 목표 ${quote(g.goal)}는 기록한 목표와 달라 반영하지 않았습니다.`
              ),
            ].join("\n"),
        },
      ],
      summary: () => "목표를 기록하고 초기 연구 승인을 요청했습니다.",
    };

  if (proposing && sentBack !== undefined && recorded)
    return {
      steps: [
        { do: "read_context" },
        {
          do: "call",
          tool: "request_initial_approval",
          input: () =>
            demoProposal({ goal: recorded, completionCriteria }, sentBack.note),
          when: () => stage === "planning",
        },
        {
          do: "send_message",
          conversationId: defaultConversation,
          body: () =>
            `(가짜 프로바이더) ${describeWakeReason(sentBack)}\n사유를 반영해 계획을 다시 제출했습니다.`,
        },
      ],
      summary: () => "사유를 반영해 초기 연구 승인을 다시 요청했습니다.",
    };

  const approved = request.wakeReasons.some(
    (r) =>
      r.kind === "approval_decision" &&
      r.approvalKind === "initial_research" &&
      approves(r.decision)
  );
  const workerRequest = messages
    .map((m) => workerRequestPattern.exec(m))
    .findLast(Boolean);

  const changeRequest = request.wakeReasons.findLast(
    (r): r is Extract<WakeReason, { kind: "result_changes_requested" }> =>
      r.kind === "result_changes_requested"
  );
  const resultMessage = messages.findLast((m) => resultRequest.test(m));
  switch (stage) {
    case "researching":
      if (approved) return assignInitialTasks(request);
      if (workerRequest)
        return addWorkerScript(
          workerRequest[1] ?? "researcher",
          conversationOfMessage(workerRequest.input)
        );
      if (changeRequest || resultMessage !== undefined)
        return submitResultScript(
          request,
          changeRequest?.note ?? null,
          conversationOfMessage(resultMessage)
        );
      break;
    case "result_review":
      if (changeRequest || resultMessage !== undefined)
        return submitResultScript(
          request,
          changeRequest?.note ?? null,
          conversationOfMessage(resultMessage)
        );
      break;
    case "goal_setting":
      if (messages.length)
        return {
          ...leadReplyScript,
          steps: leadReplySteps(
            "목표가 정해지면 `목표: …`와 `완료 기준: …` 줄로 보내 주세요. 기록하고 초기 연구 승인을 요청합니다."
          ),
        };
      break;
    case "planning":
    case "awaiting_approval":
    case "paused":
    case "completed":
    case "stopped":
      break;
  }
  if (request.wakeReasons.every((r) => r.kind === "heartbeat"))
    return heartbeatScript;
  return leadReplyScript;
}

/**
 * 승인 직후 가짜 Lead의 첫 분담: 작업자마다 목표를 나눈 작업 하나를 만들어 맡기고 Lead 대화로 알린다.
 * 작업자가 없으면 아무 작업도 만들지 않는다.
 */
function assignInitialTasks(request: RunRequest): Script {
  const workers = request.context.team.filter((a) => a.role === "worker");
  const goal = request.context.organization.goal ?? "연구 목표";
  return {
    steps: [
      { do: "read_context" },
      ...workers.map((worker, i): ScriptStep => ({
        do: "call",
        tool: "create_task",
        input: () => ({
          title: `연구 문제 정리 ${i + 1}`,
          description: `목표 “${goal}”에 필요한 연구 문제를 정리하고 메모를 산출물로 남긴다. (가짜 프로바이더가 만든 예시 작업입니다.)`,
          assigneeAgentId: worker.id,
        }),
      })),
      {
        do: "send_message",
        conversationId: defaultConversationOf(request),
        body: () =>
          `(가짜 프로바이더) 초기 연구 승인을 받아 작업 ${workers.length}개를 만들어 ${workers.map((w) => w.name).join(", ")}에게 맡겼습니다. 작업 화면에서 진행을 볼 수 있습니다.`,
      },
    ],
    summary: () => `작업 ${workers.length}개를 만들어 맡겼습니다.`,
  };
}

/**
 * 사용자가 가짜 Lead에게 부탁하는 메시지. 메시지 전체가 명령이고 뒤에는 부탁하는 끝맺음(`해 주세요`·`부탁해요` 등)만
 * 올 수 있어서, 부정문(`…하지 마세요`, 다음 줄의 `하지 마세요` 포함)이나 단순 언급(`…은 나중에`)은 부탁이 아니다.
 */
function requestMessage(command: string): RegExp {
  const ending = String.raw`(?:을|를)?\s*(?:(?:시도\s*)?해\s*(?:주세요|줘)|부탁(?:해요|합니다|드립니다)?)?\s*[.!]?`;
  return new RegExp(String.raw`^\s*${command}${ending}\s*$`);
}

/** 사용자가 작업자 추가를 부탁하는 메시지. `작업자 추가: <Role>`이면 그 Role을 고른다. */
const workerRequestPattern = requestMessage(
  String.raw`작업자\s*추가(?:\s*[:：]\s*([a-z0-9-]+))?`
);

/** 가짜 Lead의 작업자 추가. 결과가 곧바로 생긴 작업자인지 승인 대기인지 부탁받은 대화로 알린다. */
function addWorkerScript(role: string, conversationId?: string): Script {
  // 거부를 허용하지 않은 호출이므로 다음 단계에 닿았다면 호출은 성공했다.
  const added = ({ calls }: ScriptState) => {
    const output = calls.findLast((c) => c.tool === "add_worker");
    const result = output?.ok ? (output.output as AddWorkerResult) : undefined;
    return result?.status === "added" ? result.agent : undefined;
  };
  return {
    steps: [
      { do: "read_context" },
      { do: "call", tool: "add_worker", input: () => ({ role }) },
      {
        do: "send_message",
        conversationId,
        body: (state) => {
          const worker = added(state);
          return worker
            ? `(가짜 프로바이더) 작업자 ${worker.name}을 팀에 추가했습니다.`
            : `(가짜 프로바이더) 작업자 추가 승인 정책이 켜져 있어 승인을 요청했습니다. Inbox에서 결정해 주세요.`;
        },
      },
    ],
    summary: (state) =>
      added(state)
        ? "작업자를 추가했습니다."
        : "작업자 추가 승인을 요청했습니다.",
  };
}

/** 사용자가 실패한 실행 시도를 보고 싶어 부탁하는 메시지. */
const failureDrill = requestMessage(String.raw`실패\s*연습`);

/** 사용자가 실행 중인 실행 시도를 보고 싶어 부탁하는 메시지. */
const holdDrill = requestMessage(String.raw`실행\s*유지\s*연습`);

/** 사용자가 끼워 넣기를 보고 싶어 부탁하는 메시지. 끼워 넣은 말을 받을 때까지 끝내지 않고, 받으면 반영해 답장한다. */
const steerDrill = requestMessage(String.raw`끼워\s*넣기\s*연습`);

/** 세션 메모에 말을 담아 달라는 메시지: `메모해 주세요: <말>`. */
const notePattern = /^\s*메모해\s*(?:주세요|줘)\s*[:：]\s*(.+)$/s;

/** 이어 간 세션의 메모를 알려 달라는 메시지. */
const notesDrill = requestMessage(
  String.raw`세션\s*메모(?:를)?\s*알려\s*(?:주세요|줘)`
);

/** 취소될 때까지 기다린다. 취소되면 reject해 실행 시도가 `취소됨`으로 끝난다. */
const untilCancelled = (signal: AbortSignal) =>
  new Promise<void>((_, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });

/** 사용자가 결과 제출을 부탁하는 메시지. */
const resultRequest = requestMessage(String.raw`결과(?:를)?\s*제출`);

/**
 * 가짜 Lead의 결과 제출: 작업 목록에서 완료한 작업을 읽어 그 산출물을 근거로 묶고, 자기 보고를 모은 요약으로 제출한다.
 * 수정 요청을 받았으면 그 의견을 요약에 적는다. 근거 산출물이 없으면 제출하지 않고 Lead 대화로 알린다.
 * 이미 제출해 결과 검토 중이면 제출은 건너뛰고 같은 근거로 알린다.
 * 알림은 `conversationId`(부탁받은 대화, 수정 요청만 받았으면 기본 대화)로 간다.
 */
function submitResultScript(
  request: RunRequest,
  feedback: string | null,
  conversationId: string | undefined
): Script {
  const { stage } = request.context.organization;
  const goal = request.context.organization.goal ?? "연구 목표";
  const outputs = <T>({ calls }: ScriptState, tool: OrgToolName) =>
    calls.flatMap((c) => (c.tool === tool && c.ok ? [c.output as T] : []));
  return {
    steps: [
      { do: "read_context" },
      { do: "call", tool: "list_tasks" },
      {
        do: "then",
        steps: (state) =>
          outputs<Task[]>(state, "list_tasks")[0]!
            .filter((task) => task.status === "completed")
            .map((task) => ({
              do: "call",
              tool: "get_task",
              input: () => ({ taskId: task.id }),
            })),
      },
      {
        do: "then",
        steps: (state) => {
          const done = outputs<TaskDetail>(state, "get_task");
          const evidence = done.flatMap((t) => t.artifacts.map((a) => a.id));
          if (!evidence.length)
            return [
              {
                do: "send_message",
                conversationId,
                body: () =>
                  "(가짜 프로바이더) 아직 근거로 묶을 산출물이 없어 결과를 제출하지 않았습니다. 작업이 끝나면 다시 부탁해 주세요.",
              },
            ];
          // 제출 계약의 상한 안에서 앞에서부터 고르고, 고르지 못한 수를 요약과 답장에 밝힌다.
          const artifactIds = evidence.slice(0, resultArtifactsMax);
          const summary = resultSummary(goal, done, feedback);
          const left = evidence.length - artifactIds.length;
          return [
            {
              do: "call",
              tool: "submit_result",
              input: () => ({ summary, artifactIds }),
              when: () => stage === "researching",
            },
            {
              do: "send_message",
              conversationId,
              body: () =>
                `(가짜 프로바이더) ${feedback ? "수정 의견을 반영해 " : ""}결과를 근거 산출물 ${left ? `${evidence.length}개 중 ${artifactIds.length}개(제출 상한)` : `${artifactIds.length}개`}와 함께 제출했습니다. Inbox에서 검토하고 수정 요청 또는 최종 완료를 결정해 주세요.`,
            },
          ];
        },
      },
    ],
    summary: ({ calls }) => {
      switch (stage) {
        case "result_review":
          return "결과를 제출했습니다.";
        case "goal_setting":
        case "planning":
        case "awaiting_approval":
        case "researching":
        case "paused":
        case "completed":
        case "stopped":
          return calls.some((c) => c.tool === "submit_result" && c.ok)
            ? "결과를 제출했습니다."
            : "근거 산출물이 없어 결과를 제출하지 않았습니다.";
      }
    },
  };
}

/**
 * 가짜 Lead의 결과 요약: 완료한 작업의 자기 보고를 앞에서부터 담고, 제출 계약의 길이 상한을 넘을 보고는
 * 넣지 않고 그 수를 적는다.
 */
function resultSummary(
  goal: string,
  done: TaskDetail[],
  feedback: string | null
): string {
  const head = [`# 결과 요약`, ``, `목표: ${goal}`, ``];
  const tail = [
    ...(feedback ? [``, `반영한 수정 의견: ${feedback}`] : []),
    ``,
    `(가짜 프로바이더가 만든 예시 요약입니다. 완료 기준 충족을 판단하지 않았습니다.)`,
  ];
  const reports = done.map((t) => `- ${t.title}: ${t.report?.summary ?? ""}`);
  const lines = (n: number) => [
    ...head,
    `완료한 작업 ${done.length}개의 자기 보고:`,
    ...reports.slice(0, n),
    ...(n < reports.length
      ? [
          `- 작업 ${reports.length - n}개의 자기 보고는 길이 제한으로 생략했습니다.`,
        ]
      : []),
    ...tail,
  ];
  let n = reports.length;
  while (n > 0 && lines(n).join("\n").length > resultSummaryMaxLength) n--;
  return lines(n).join("\n");
}

/**
 * 가짜 작업자의 데모 흐름. 깨우기 사유마다 정해진 단계를 실행한다.
 * - 작업을 맡음: 작업을 읽고 착수해 Markdown 산출물을 남기고, 템플릿의 첫 종류로 연구 노드를 만들어 작업을 연결한 뒤
 *   자기 보고와 함께 완료한다. 착수가 거부되면 그 작업은 거기서 멈춘다.
 * - 사용자의 작업 댓글: 그 작업에 댓글로 답한다. 작업 상태는 바꾸지 않는다.
 * - 에이전트 메시지·하위 작업 완료·heartbeat: 읽었다는 활동만 남긴다.
 * - 사용자가 작업 댓글로 `실패 연습`·`실행 유지 연습`을 부탁함: Lead와 같이 실패로 끝내거나 취소될 때까지 끝내지 않는다
 *   (홈·Inbox에서 작업자의 실패·실행 중 확인용).
 */
export function demoWorkerScript(request: RunRequest): Script {
  const comments = request.wakeReasons.flatMap((r) =>
    r.kind === "task_comment" ? [r.body] : []
  );
  if (comments.some((c) => failureDrill.test(c)))
    return {
      steps: [
        {
          do: "fail",
          error: "(가짜 프로바이더) 사용자가 부탁한 실패 연습입니다.",
        },
      ],
    };
  if (comments.some((c) => holdDrill.test(c)))
    return {
      steps: [{ do: "read_context" }, { do: "hold", until: untilCancelled }],
    };
  const steps: ScriptStep[] = [{ do: "read_context" }];
  // 조직 사본 템플릿이 선언한 첫 노드 종류(기본 연구 흐름에서는 연구 문제).
  const firstNodeKind = request.context.researchFlow?.nodeKinds[0]?.name;
  for (const reason of request.wakeReasons) {
    switch (reason.kind) {
      case "task_assigned": {
        const taskId = { taskId: reason.taskId };
        // 이 작업으로 만든 연구 노드.
        const recordedNode = ({ calls }: ScriptState) =>
          (
            calls.findLast(
              (c) =>
                c.tool === "create_research_node" &&
                c.ok &&
                (c.output as { title: string }).title === reason.title
            ) as { output: { id: string } } | undefined
          )?.output.id;
        // 착수가 거부되면(Lead가 먼저 완료한 작업 등) 거부만 남기고 이 작업의 산출물·완료는 건너뛴다.
        const started = ({ calls }: ScriptState) =>
          calls.some(
            (c) =>
              c.tool === "start_task" &&
              c.ok &&
              (c.output as { id: string }).id === reason.taskId
          );
        steps.push(
          { do: "call", tool: "get_task", input: () => taskId },
          {
            do: "call",
            tool: "start_task",
            input: () => taskId,
            allowRefusal: true,
          },
          {
            do: "call",
            tool: "record_artifact",
            when: started,
            input: () => ({
              taskId: reason.taskId,
              title: `${reason.title} 메모`,
              format: "markdown",
              content: [
                `# ${reason.title} 메모`,
                ``,
                `- 정리한 연구 문제 후보를 적는다.`,
                `- 다음 단계로 가설·아이디어를 세운다.`,
                ``,
                `(가짜 프로바이더가 만든 예시 산출물입니다. 검증된 결과가 아닙니다.)`,
              ].join("\n"),
            }),
          },
          {
            do: "call",
            tool: "create_research_node",
            when: (state) => started(state) && firstNodeKind !== undefined,
            input: () => ({
              kind: firstNodeKind,
              title: reason.title,
              body: `작업 ${quote(reason.title)}에서 정리한 연구 문제 후보. 근거는 이 작업의 산출물에 있습니다. (가짜 프로바이더가 만든 예시입니다.)`,
            }),
          },
          {
            do: "call",
            tool: "link_task_research_node",
            when: (state) => recordedNode(state) !== undefined,
            input: (state) => ({
              ...taskId,
              researchNodeId: recordedNode(state),
            }),
          },
          {
            do: "call",
            tool: "complete_task",
            input: () => ({
              ...taskId,
              summary: `(가짜 프로바이더) ${quote(reason.title)}을 정리해 메모를 산출물로 남겼습니다.`,
            }),
            when: started,
            // 착수 뒤 Lead가 조정으로 먼저 완료했으면 거부를 남긴다.
            allowRefusal: true,
          }
        );
        break;
      }
      case "task_comment":
        steps.push({
          do: "call",
          tool: "comment_task",
          input: () => ({
            taskId: reason.taskId,
            body: `(가짜 프로바이더) 댓글을 받았습니다: ${quote(reason.body)} 다음 작업에 반영하겠습니다.`,
          }),
        });
        break;
      case "owner_message":
      case "approval_decision":
      case "task_completed":
      case "agent_to_agent_message":
      case "research_map_edit":
      case "instruction_edit":
      case "result_changes_requested":
      case "organization_created":
      case "heartbeat":
      case "intent_recovery":
        steps.push({
          do: "emit",
          activity: {
            type: "progress",
            text: `받은 사유를 읽었습니다: ${describeWakeReason(reason)}`,
          },
        });
        break;
    }
  }
  return {
    steps,
    summary: ({ calls }) =>
      `깨우기 ${request.wakeReasons.length}개를 처리하며 조직 도구를 ${calls.length}번 불렀습니다.`,
  };
}

/** 기본 선택: Lead와 작업자의 데모 흐름. */
export const defaultScriptSelector: ScriptSelector = (request) =>
  request.context.agent.role === "lead"
    ? demoLeadScript(request)
    : demoWorkerScript(request);

/**
 * 가짜 프로바이더의 설정(#96). 지원하는 일·준비 상태·사용량·끼워 넣기 응답을 바꿔 공통 검사와 화면을 확인한다.
 * 실행 시도마다 그때의 값을 읽으므로 테스트가 실행 중에 바꿀 수 있다(지원하는 일은 adapter를 만들 때 정해진다).
 */
export type FakeProviderSettings = {
  /** 바꿀 항목만. 나머지는 {@link defaultFakeCapabilities}다. */
  capabilities?: Partial<ProviderCapabilities>;
  /** 준비 확인 결과. 기본은 준비됨이다. */
  readiness?: ProviderReadinessCheck;
  /** 실행 시도마다 보고할 사용량. 지원하지 않는 항목은 보고하지 않는다. */
  usage?: Usage;
  /** 끼워 넣기를 받을지(`accepted`) 거절할지(`rejected`). 기본은 받는다. */
  steerOutcome?: SteerOutcome;
  /** 제품 로그인 명령. */
  loginCommand?: string | null;
};

/**
 * 가짜 프로바이더가 기본으로 지원하는 일. 지침 사본을 주입하지 않으므로 재개 때 다시 넣지도 않고, 미리 압축은 후속(#99)이라
 * 지원하지 않는다.
 */
export const defaultFakeCapabilities: ProviderCapabilities = {
  steer: true,
  resume: true,
  reinjectInstructionsOnResume: false,
  usageTokens: true,
  usageCost: true,
  precompact: false,
};

/** 가짜 프로바이더가 기본으로 보고하는 사용량. 천 단위·0·보고 안 됨이 모두 보이도록 고른 값이다. */
export const defaultFakeUsage: Usage = {
  inputTokens: 1234,
  outputTokens: 56,
  cacheReadTokens: 0,
  cacheWriteTokens: null,
  costUsd: 0.0012,
};

/** 가짜 프로바이더가 이어 가지 못하는 세션. 공통 검사가 이어가기 실패를 재현할 때 넘긴다. */
export const expiredFakeSession = { turns: 1, expired: true } as const;

/** 이 깨우기 사유가 받은 묶음의 쓰기 키에 들어가는지 갈래마다 여기서 정한다. */
function countsForBundle(kind: WakeKind): boolean {
  switch (kind) {
    case "intent_recovery":
      return false;
    case "owner_message":
    case "approval_decision":
    case "task_assigned":
    case "task_completed":
    case "task_comment":
    case "agent_to_agent_message":
    case "research_map_edit":
    case "instruction_edit":
    case "result_changes_requested":
    case "organization_created":
    case "heartbeat":
      return true;
  }
}

export function createScriptedRuntime({
  select = defaultScriptSelector,
  fetch,
  settings = {},
}: {
  select?: ScriptSelector;
  fetch?: typeof globalThis.fetch;
  settings?: FakeProviderSettings;
} = {}): RuntimeAdapter {
  const capabilities = { ...defaultFakeCapabilities, ...settings.capabilities };
  /** 끼워 넣기를 받을 수 있는 진행 중 실행 시도의 받은 편지함. 실행 시도가 돌아오면 빠진다. */
  const live = new Map<string, SteerInbox>();
  const usage = (): Usage => {
    const reported = { ...defaultFakeUsage, ...settings.usage };
    return {
      inputTokens: capabilities.usageTokens ? reported.inputTokens : null,
      outputTokens: capabilities.usageTokens ? reported.outputTokens : null,
      cacheReadTokens: capabilities.usageTokens
        ? reported.cacheReadTokens
        : null,
      cacheWriteTokens: capabilities.usageTokens
        ? reported.cacheWriteTokens
        : null,
      costUsd: capabilities.usageCost ? reported.costUsd : null,
    };
  };
  return {
    capabilities,
    loginCommand:
      settings.loginCommand === undefined
        ? "babojubot-fake login"
        : settings.loginCommand,
    async checkReadiness() {
      return settings.readiness ?? { status: "ready", reason: null };
    },
    ...(capabilities.steer
      ? {
          async steer(message: SteerMessage): Promise<SteerOutcome> {
            const inbox = live.get(message.runId);
            if (!inbox || settings.steerOutcome === "rejected")
              return "rejected";
            // 받기로 정한 뒤에는 실패할 수 있는 일을 하지 않는다(던지면 거절로 본다). 받았다는 공개 활동은 실행 흐름이 남긴다.
            inbox.take(message);
            return "accepted";
          },
        }
      : {}),
    async execute(request, { signal, emit }) {
      const runId = request.identity.runId;
      const inbox = createSteerInbox();
      live.set(runId, inbox);
      try {
        return await run(request, signal, emit, inbox);
      } finally {
        live.delete(runId);
      }
    },
  };

  async function run(
    request: RunRequest,
    signal: AbortSignal,
    emit: (activity: unknown) => Promise<void>,
    inbox: SteerInbox
  ): Promise<RunResult> {
    let previous = capabilities.resume ? request.previousSession : null;
    if (previous?.expired) {
      // 이어 가지 못하는 세션: 같은 실행 시도 안에서 새 세션으로 시작하고 그 사실을 남긴다. 취소됐으면 다시 시작하지 않는다.
      if (signal.aborted) return endWith({ turns: 0, notes: [] }, "cancelled");
      await emit({
        type: "progress",
        text: "이전 세션을 이어 가지 못해 새 세션으로 시작합니다.",
      });
      previous = null;
    }
    const turns = Number(previous?.turns ?? 0);
    const storedNotes = z.array(z.unknown()).safeParse(previous?.notes);
    const session = {
      turns,
      notes: storedNotes.success
        ? storedNotes.data.filter((n): n is string => typeof n === "string")
        : [],
    };
    const end = (
      stopReason: RunResult["stopReason"],
      fields: Partial<RunResult> = {}
    ): RunResult => endWith(session, stopReason, fields);

    const script = select(request);
    if (!script)
      return end("failed", {
        error: `가짜 프로바이더에 ${request.context.agent.role}·${request.wakeReasons.map((r) => r.kind).join(",")} 시나리오가 없습니다.`,
      });
    const tools = createOrgToolClient({
      baseUrl: request.access.toolsBaseUrl,
      token: request.access.token,
      signal,
      fetch,
    });
    const state: ScriptState = {
      request,
      context: undefined,
      sent: [],
      calls: [],
      steered: inbox.steered,
      notes: session.notes,
    };
    // 받았다는 공개 활동은 steer가 아니라 실행 흐름이 다른 활동과 순서대로 남긴다.
    let announced = 0;
    const announceSteered = async () => {
      while (announced < inbox.steered.length) {
        const message = inbox.steered[announced++]!;
        await emit({
          type: "progress",
          text: `끼워 넣은 메시지를 받았습니다: ${quote(message.body)}`,
        });
      }
    };
    // 쓰기 도구 호출의 키: 받은 깨우기 묶음과 그 안에서 그 도구의 몇 번째 쓰기인지. 서버 재시작 뒤 같은 깨우기를 다시 받으면
    // 같은 시나리오가 같은 키로 호출하므로 이미 남긴 답장·작업·기억 등을 되풀이하지 않는다. 단계를 바꾼 쓰기 뒤에 멈췄으면
    // 다시 받은 시나리오는 그 쓰기를 건너뛰는데, 도구별로 세므로 남은 쓰기의 키는 그대로다. 새 깨우기가 섞이면 키가 달라진다.
    // 서버 재시작 뒤 함께 오는 실행 의도 복구 깨우기는 셈에서 뺀다. 가짜 모델은 같은 구체적 호출을 다시 보내는 모델이다.
    const bundle = createHash("sha256")
      .update(
        request.wakeReasons
          .filter((r) => countsForBundle(r.kind))
          .map((r) => r.wakeId)
          .join(",")
      )
      .digest("hex")
      .slice(0, 32);
    const effects = new Map<OrgToolName, number>();
    const once = (tool: OrgToolName) => {
      const n = effects.get(tool) ?? 0;
      effects.set(tool, n + 1);
      return { idempotencyKey: `${bundle}-${tool}-${n}` };
    };
    try {
      const queue = [...script.steps];
      for (let step = queue.shift(); step; step = queue.shift()) {
        signal.throwIfAborted();
        await announceSteered();
        switch (step.do) {
          case "read_context":
            state.context = await tools.getRunContext();
            break;
          case "emit":
            await emit(step.activity);
            break;
          case "send_message":
            state.sent.push(
              await tools.sendMessage(
                {
                  body: step.body(state),
                  ...(step.conversationId
                    ? { conversationId: step.conversationId }
                    : {}),
                },
                once("send_message")
              )
            );
            break;
          case "read_message":
            await tools.getMessage(step.messageId(state));
            break;
          case "call":
            if (step.when && !step.when(state)) break;
            // 호출 기록은 성공과 허용된 거절을 같은 값으로 만들어 한 곳에서 남긴다. 그 밖의 실패는 그대로 던진다.
            state.calls.push(
              await tools
                .call(
                  step.tool,
                  step.input?.(state) as OrgToolInput<typeof step.tool>,
                  isOrgToolRead(step.tool) ? {} : once(step.tool)
                )
                .then(
                  (output) => ({ tool: step.tool, ok: true as const, output }),
                  (error: unknown) => {
                    if (!(error instanceof OrgToolError) || !step.allowRefusal)
                      throw error;
                    return {
                      tool: step.tool,
                      ok: false as const,
                      status: error.status,
                      code: error.code,
                    };
                  }
                )
            );
            break;
          case "then":
            queue.unshift(...step.steps(state));
            break;
          case "hold":
            await step.until(signal);
            break;
          case "until_steered":
            await inbox.next(signal);
            break;
          case "note":
            state.notes.push(step.note);
            break;
          case "fail":
            return end("failed", { error: step.error });
        }
      }
      await announceSteered();
      // 실행 중에 받은 말은 그 대화에 반영했다고 답한다. 받은 말이 이 실행 시도의 결과에 실제로 들어갔다는 관찰 지점이다.
      // 호출 키는 받은 메시지로 정한다. 같은 깨우기 묶음을 다시 받아도 끼워 넣은 말은 실행 시도마다 다를 수 있다.
      for (const message of state.steered) {
        signal.throwIfAborted();
        state.sent.push(
          await tools.sendMessage(
            {
              body: `(가짜 프로바이더) 실행 중에 받은 말을 반영했습니다: ${quote(message.body)}`,
              conversationId: message.conversationId,
            },
            { idempotencyKey: `steer-reply-${message.messageId}` }
          )
        );
      }
      signal.throwIfAborted();
      return end("completed", { summary: script.summary?.(state) ?? null });
    } catch (error) {
      // 취소 중 생긴 오류는 실패가 아니라 취소다(ACP prompt-turn Cancellation과 같은 규칙).
      if (signal.aborted) return end("cancelled");
      return end("failed", {
        error: error instanceof Error ? error.message : "가짜 프로바이더 오류",
      });
    }
  }

  /** 종료 결과. 세션을 이어 가면 실행 횟수를 하나 올리고 세션 메모를 담는다. */
  function endWith(
    { turns, notes }: { turns: number; notes: readonly string[] },
    stopReason: RunResult["stopReason"],
    fields: Partial<RunResult> = {}
  ): RunResult {
    return {
      stopReason,
      error: null,
      summary: null,
      usage: usage(),
      nextSession: capabilities.resume
        ? { turns: turns + 1, notes: [...notes] }
        : null,
      ...fields,
    };
  }
}

/** 진행 중인 실행 시도 하나가 끼워 넣은 메시지를 받는 곳. 받은 메시지 목록은 시나리오 상태의 `steered`와 같은 배열이다. */
type SteerInbox = {
  steered: SteerMessage[];
  take: (message: SteerMessage) => void;
  /** 아직 기다리지 않은 받은 메시지가 생길 때까지 기다린다. 취소되면 reject한다. */
  next: (signal: AbortSignal) => Promise<void>;
};

function createSteerInbox(): SteerInbox {
  const steered: SteerMessage[] = [];
  let waited = 0;
  let wake: (() => void) | undefined;
  return {
    steered,
    take(message) {
      steered.push(message);
      wake?.();
    },
    next(signal) {
      return new Promise<void>((resolve, reject) => {
        const done = () => {
          signal.removeEventListener("abort", abort);
          wake = undefined;
          waited++;
          resolve();
        };
        const abort = () => {
          wake = undefined;
          reject(signal.reason);
        };
        if (signal.aborted) return abort();
        if (steered.length > waited) return done();
        wake = done;
        signal.addEventListener("abort", abort, { once: true });
      });
    },
  };
}
