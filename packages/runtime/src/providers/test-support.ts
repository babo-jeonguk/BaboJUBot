import { defaultApprovalPolicy, type RunRequest } from "@babojubot/contracts";
import { outerMarginMs } from "@babojubot/process/test-support";
import { createRelayHub } from "./relay.ts";

/** 시험 안의 보고하는 기다림 하나(쉼 타이머가 걸림·요청 도착 알림·표시 파일·실행 끝)의 상한. 느린 실행기를 감당하게 잡는다. */
export const waitMs = 10_000;
/**
 * 러너 시한에서 보고하는 기다림 밖의 몫 하나: 시험 폴더·가짜 프로그램 시작, 보고하는 기다림으로 감싸지 않은 실행 하나(서버 시작부터
 * 실행 끝·서버 닫기까지). 바쁜 기기에서는 평소 1초 안쪽인 실행이 6.6초까지 걸렸다(`vitest.config.ts`).
 */
export const unreportedRunMs = 15_000;
/**
 * 러너 시한(보고 없이 죽이는 마지막 안전망). 시험 안에서 차례로 도는 보고하는 기다림의 상한(`waits`)을 모두 더하고, 보고하지 않는 몫
 * `runs`개와 여유(`outerMarginMs`)를 더한다. 그래서 러너가 끊기 전에 보고하는 기다림이 무엇을 기다렸는지 먼저 알린다
 * (CODING_STANDARDS 「시간」). 함께 기다린 묶음은 한 칸이다.
 */
export const runnerMs = (waits: readonly number[] = [], runs = 1) =>
  waits.reduce((sum, ms) => sum + ms, 0) +
  runs * unreportedRunMs +
  outerMarginMs;

/** 정책을 붙인 중계(시험용). 연구 목적지는 없고 조직 도구는 404로 답한다. */
export function attachedRelayHub() {
  const hub = createRelayHub();
  hub.attach({
    research: async () => [],
    tools: (_req, res) => {
      res.statusCode = 404;
      res.end();
    },
    protectedPorts: () => [],
  });
  return hub;
}
export function request(): RunRequest {
  const organizationId = crypto.randomUUID(),
    agentId = crypto.randomUUID();
  const agent = { id: agentId, role: "lead" as const, name: "Lead" };
  return {
    identity: { organizationId, agentId, runId: crypto.randomUUID() },
    access: {
      toolsBaseUrl: "http://127.0.0.1:1/api/tools",
      token: "private-run-token",
    },
    wakeReasons: [
      { kind: "organization_created", wakeId: crypto.randomUUID() },
    ],
    context: {
      organization: {
        id: organizationId,
        name: "Research",
        stage: "planning",
        goal: "Research",
        completionCriteria: null,
        approvalPolicy: defaultApprovalPolicy,
      },
      agent,
      team: [agent],
      conversations: [],
      conversation: [],
      researchFlow: null,
    },
    instructionsBundleVersion: null,
    instructions: [],
    workspace: null,
    model: null,
    previousSession: null,
  };
}
export const saying =
  (body: string) =>
  (
    access: RunRequest["access"],
    identity: RunRequest["identity"]
  ): RunRequest => {
    const input = request(),
      conversationId = crypto.randomUUID();
    const agent = { id: identity.agentId, role: "lead" as const, name: "Lead" };
    return {
      ...input,
      access,
      identity,
      wakeReasons: [
        {
          kind: "owner_message",
          wakeId: crypto.randomUUID(),
          messageId: crypto.randomUUID(),
          conversationId,
          body,
        },
      ],
      context: {
        ...input.context,
        organization: {
          ...input.context.organization,
          id: identity.organizationId,
          stage: "researching",
        },
        agent,
        team: [agent],
        conversations: [
          {
            id: conversationId,
            title: "기본 대화",
            isDefault: true,
            createdAt: new Date().toISOString(),
          },
        ],
      },
    };
  };
