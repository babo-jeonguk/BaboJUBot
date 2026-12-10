import { defaultApprovalPolicy, type RunRequest } from "@babojubot/contracts";
import type { ResourceOwner } from "@babojubot/process/test-cleanup";
import {
  cleanupAnswerMs,
  endLimitMs,
  outerMarginMs,
  treeRunEndMs,
  treeStopMs,
} from "@babojubot/process/test-support";
import { cancelGraceMs as acpCancelGraceMs } from "./acp-session.ts";
import { cancelGraceMs as antigravityCancelGraceMs } from "./antigravity.ts";
import {
  daemonCommandLimitMs,
  dockerCommandLimitMs,
  probeRunLimitMs,
  removeContainerAttempts,
  removeContainerPauseMs,
} from "./container.ts";
import { defaultTimeouts as codexTimeouts } from "./codex.ts";
import {
  interruptRequestMs,
  steerTimeoutMs as openCodeSteerTimeoutMs,
} from "./opencode.ts";
import { inputCloseGraceMs, outputCloseLimitMs } from "./process.ts";
import { recordedEndLimitMs } from "./recovery.ts";
import type { CallLimits } from "./test-folders.ts";
import { createRelayHub } from "./relay.ts";

/** 시험 안의 보고하는 기다림 하나의 상한. 느린 실행기를 감당하게 잡는다. */
export const waitMs = 10_000;
/** 시험 폴더·가짜 프로그램 시작, 보고하는 기다림으로 감싸지 않은 실행 하나의 몫이다. 바쁜 기기에서는 평소 1초 안쪽인 실행이 6.6초까지 걸렸다. */
export const unreportedRunMs = 15_000;
/**
 * 러너가 끊기 전에 보고하는 기다림이 무엇을 기다렸는지 먼저 알리도록, 차례로 도는 기다림의 상한을 모두 더하고 보고하지 않는 몫과 여유를 더한다.
 * 함께 기다린 묶음은 한 칸이다.
 */
export const runnerMs = (waits: readonly number[] = [], runs = 1) =>
  waits.reduce((sum, ms) => sum + ms, 0) +
  runs * unreportedRunMs +
  outerMarginMs;

/** 없는 칸은 그 이름과 함께 던진다. `!`로 감추면 이름 없는 TypeError가 되어 까닭이 흐려진다. */
export const required = <T extends object, K extends keyof T>(
  holder: T,
  key: K
): NonNullable<T[K]> => {
  const value = holder[key];
  if (value === undefined || value === null)
    throw new Error(`the ${String(key)} this test uses is missing`);
  return value;
};

/** 입력을 닫은 뒤의 유예, 트리 끄기, 출력 닫힘, 여유의 합이다. 컨테이너로 돌지 않는 실행 시도의 길이다. */
export const runEndMs =
  inputCloseGraceMs + treeStopMs + outputCloseLimitMs + outerMarginMs;

// 아래는 멈춤을 받은 뒤 돌아오기까지의 정상 길 상한(제품 단계 상한의 이름 합)이며, 정리와 본문이 같은 값으로 기다린다.
// 명령이 상한에 닿은 뒤의 트리 끄기는 실패 길이라 넣지 않는다: 그때 정리는 실패로 알리고 폴더를 남긴다.

/** 짧은 확인 명령 하나(`runProbe`·`runTree`)가 멈춘 뒤 돌아오기까지: 트리 끄기와 출력 닫힘(`treeRunEndMs`), 여유. */
export const probeEndMs = treeRunEndMs + outerMarginMs;
/** 시도마다 docker 명령 둘과 쉼을 시도 수만큼 더한다. `--rm` 자동 지우기와 겹치면 지운 뒤에도 잠시 보여 다시 시도가 그것을 성공으로 끝내므로 정상 길이다. */
export const containerRemoveMs =
  removeContainerAttempts * (2 * dockerCommandLimitMs + removeContainerPauseMs);
/** 지우기 실패를 일부러 만드는 시험의 길이다(`removeContainer`가 `false`를 돌려줌). */
export const containerRemoveFailingMs = containerRemoveMs + outerMarginMs;
/** docker 명령 하나(`runDocker`, 공용 `runTree`)가 상한 `limitMs` 안에 끝나거나 그 상한에 닿아 멈춘 뒤 돌아오기까지. */
export const dockerCommandEndMs = (limitMs: number = dockerCommandLimitMs) =>
  limitMs + probeEndMs;
/** 실행 시도의 끝과 컨테이너 지우기의 합이다. 그 사이 중계 닫기는 제품 상한이 없어 `runEndMs`의 여유 몫에 든다. */
export const containerRunEndMs = runEndMs + containerRemoveMs;
/** 명령 셋(DOCKER_HOST가 없을 때의 context inspect, info, image inspect)이 저마다 `daemonCommandLimitMs` 안에 끝나는 길이다. 멈춤 신호로 명령 하나를 끄는 길은 이보다 짧다. */
export const daemonCheckMs = 3 * daemonCommandLimitMs + outerMarginMs;
/**
 * 검사 컨테이너 실행의 끝과 멈춤 신호로 끄는 길 가운데 긴 쪽에 컨테이너 지우기와 여유를 더한다.
 * 중계 열기·닫기는 제품 상한이 없어 여유 몫에 든다.
 */
export const isolationProbeMs =
  Math.max(probeRunLimitMs, treeRunEndMs) + containerRemoveMs + outerMarginMs;
/** 목록 명령 하나와 남은 컨테이너 `containers`개를 차례로 지우는 길이다. `containers`는 그 시험 파일이 띄우는 컨테이너 실행 수다. */
export const orphansRemoveMs = (containers: number) =>
  dockerCommandLimitMs + containers * containerRemoveMs + outerMarginMs;
/** ACP 프로그램(cursor·kiro·grok) 실행이 멈춘 뒤 돌아오기까지: 취소를 알린 뒤의 유예(acp-session.ts `cancelGraceMs`)와 실행 시도의 끝. */
export const acpRunEndMs = acpCancelGraceMs + runEndMs;
/** Antigravity 실행이 멈춘 뒤 돌아오기까지: 취소를 알린 뒤의 유예(antigravity.ts `cancelGraceMs`)와 실행 시도의 끝. */
export const antigravityRunEndMs = antigravityCancelGraceMs + runEndMs;
/** OpenCode 실행이 멈춘 뒤 돌아오기까지: 서버에 보내는 중단 요청(`interruptRequestMs`)과 서버 실행 시도의 끝. */
export const openCodeRunEndMs = interruptRequestMs + runEndMs;
/** Claude의 끼워 넣기: 돌고 있는 프로그램의 입력에 한 줄을 쓰고 곧 답한다(기다림 없음). 여유 몫만 준다. */
export const claudeSteerMs = outerMarginMs;
/** Codex의 끼워 넣기: 응답 제한(`steer`)과 응답이 없을 때 대화 기록 한 번 읽기(`steerRecord`), 여유. */
export const codexSteerMs =
  codexTimeouts.steer + codexTimeouts.steerRecord + outerMarginMs;
export const openCodeSteerMs = openCodeSteerTimeoutMs + outerMarginMs;

/**
 * 시험 본문은 호출 결과를 같은 객체의 칸으로 기다린다(`owner.within(call, claudeCallLimits.execute, …)`).
 * 실행은 실행 시도의 끝, 준비 확인은 확인 명령 하나(OpenCode는 서버 하나), 모델 목록은 확인 명령 하나나 서버·연결 하나다.
 */
export const claudeCallLimits = {
  execute: runEndMs,
  checkReadiness: probeEndMs,
  precompact: runEndMs,
  steer: claudeSteerMs,
} satisfies CallLimits;
export const codexCallLimits = {
  execute: runEndMs,
  checkReadiness: probeEndMs,
  listModels: runEndMs,
  steer: codexSteerMs,
} satisfies CallLimits;
export const openCodeCallLimits = {
  execute: openCodeRunEndMs,
  checkReadiness: runEndMs,
  listModels: runEndMs,
  steer: openCodeSteerMs,
} satisfies CallLimits;
export const antigravityCallLimits = {
  execute: antigravityRunEndMs,
  checkReadiness: probeEndMs,
  listModels: probeEndMs,
} satisfies CallLimits;
export const cursorCallLimits = {
  execute: acpRunEndMs,
  checkReadiness: probeEndMs,
  listModels: runEndMs,
} satisfies CallLimits;
export const kiroCallLimits = {
  execute: acpRunEndMs,
  checkReadiness: probeEndMs,
  listModels: probeEndMs,
} satisfies CallLimits;
export const grokCallLimits = kiroCallLimits;
/** 실행·압축이 컨테이너로 돌면 그 끝에 컨테이너 지우기가 더해진다. */
export const containerCallLimits = <L extends CallLimits>(limits: L) =>
  ({
    ...limits,
    execute: limits.execute + containerRemoveMs,
    ...(limits.precompact !== undefined && {
      precompact: limits.precompact + containerRemoveMs,
    }),
  }) satisfies CallLimits;

/** 실행기 정리의 답과 실행기의 끝, 기록한 프로세스의 끝을 차례로 기다리는 길이다. */
export const recoveryRecordMs =
  cleanupAnswerMs + endLimitMs + recordedEndLimitMs;
export const recoveryMs = (records: number) =>
  records * recoveryRecordMs + outerMarginMs;

/** 닫기(relay.ts `close`)는 제품 상한이 없어 여유 몫만 준다. 시험마다의 실행 시도는 자기 중계를 이미 닫는다. */
export const relayHubCloseMs = outerMarginMs;

/** 연구 목적지는 없고 조직 도구는 404로 답한다. 정리가 hub를 닫아 그 끝을 확인한 뒤에 폴더를 지운다. */
export function attachedRelayHub(owner: Pick<ResourceOwner, "acquire">) {
  return owner.acquire(
    () => {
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
    },
    (hub, deadline) => deadline.within(hub.close(), "the relay hub to close"),
    "the relay hub",
    { releaseMs: relayHubCloseMs }
  );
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
