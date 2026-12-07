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

/**
 * 연결·adapter의 선택 칸(`listModels`·`steer`·`precompact`·`credentialRelay` 등)을 이름으로 꺼낸다. 그 칸을 쓰는 시험만 부른다. 없으면 그
 * 이름과 함께 던진다(단언 연산자 `!`로 감추면 없는 칸이 이름 없는 TypeError로 바뀌어 까닭이 흐려진다).
 */
export const required = <T extends object, K extends keyof T>(
  holder: T,
  key: K
): NonNullable<T[K]> => {
  const value = holder[key];
  if (value === undefined || value === null)
    throw new Error(`the ${String(key)} this test uses is missing`);
  return value;
};

/**
 * 실행 시도 하나(`startProcess`)가 끝을 청받거나 스스로 끝난 뒤 그 정리(`done`)가 끝나기까지의 상한: 입력을 닫은 뒤의 유예
 * (`inputCloseGraceMs`), 트리 끄기(`treeStopMs`), 그 뒤 출력이 닫히기(`outputCloseLimitMs`), 여유. 컨테이너로 돌지 않는 실행 시도의 길이다.
 */
export const runEndMs =
  inputCloseGraceMs + treeStopMs + outputCloseLimitMs + outerMarginMs;

// 아래는 일이 멈춤(신호·입력 닫기)을 받은 뒤 돌아오기까지의 정상 길 상한이다(제품 단계 상한의 이름 합, 설계상 성공으로 끝나는 제품
// 대체 길 포함). 정리는 획득의 끝을 이 값으로 확인하고, 본문도 같은 값으로 기다린다(소유자의 within은 획득의 끝 확인 시한보다 길게
// 기다리지 않는다). 명령이 상한에 닿은 뒤의 트리 끄기는 실패 길이라 넣지 않는다: 그때 정리는 실패로 알리고 폴더를 남긴다(#270 PR #319
// 외부 리뷰 1회차 STD-1, 감독 결정 1과 그 정정(변경분 점검 F4)).

/** 짧은 확인 명령 하나(`runProbe`·`runTree`)가 멈춘 뒤 돌아오기까지: 트리 끄기와 출력 닫힘(`treeRunEndMs`), 여유. */
export const probeEndMs = treeRunEndMs + outerMarginMs;
/**
 * 제품의 컨테이너 지우기(container.ts `removeContainer`)의 정상 길: 시도마다 docker 명령 둘(지우기·조회, 각 `dockerCommandLimitMs`)과
 * 그 뒤의 쉼(`removeContainerPauseMs`)을 시도 수(`removeContainerAttempts`)만큼. 실행은 `--rm`으로 띄워 자동 지우기와 겹치면 지운 뒤에도
 * 잠시 보이고, 다시 시도는 그것을 성공으로 끝내려고 둔 길이라 정상 길이다(감독 결정 1 정정, 변경분 점검 F4).
 */
export const containerRemoveMs =
  removeContainerAttempts * (2 * dockerCommandLimitMs + removeContainerPauseMs);
/**
 * 제품의 컨테이너 지우기가 모든 시도에 실패하는 길(container.ts `removeContainer`가 `false`를 돌려주는 길): 정상 길과 같은 시도·쉼을 모두
 * 거친다(`containerRemoveMs`), 그리고 여유. 지우기 실패를 일부러 만드는 시험의 길이다.
 */
export const containerRemoveFailingMs = containerRemoveMs + outerMarginMs;
/** docker 명령 하나(`runDocker`, 공용 `runTree`)가 상한 `limitMs` 안에 끝나거나 그 상한에 닿아 멈춘 뒤 돌아오기까지. */
export const dockerCommandEndMs = (limitMs: number = dockerCommandLimitMs) =>
  limitMs + probeEndMs;
/**
 * 컨테이너로 도는 실행 시도 하나가 끝을 청받은 뒤 정리를 마치기까지: 실행 시도의 끝(`runEndMs`)과 그 마지막 단계인 컨테이너 지우기.
 * 그 사이 중계 닫기(relay.ts `close`)는 제품 상한이 없어 `runEndMs`의 여유 몫에 든다.
 */
export const containerRunEndMs = runEndMs + containerRemoveMs;
/**
 * Docker 격리 환경의 daemon 확인(`checkDaemon`)의 정상 길: 명령 셋(DOCKER_HOST가 없을 때의 context inspect, info, image inspect)이
 * 저마다 `daemonCommandLimitMs` 안에 끝나는 길과 여유. 멈춤 신호로 도는 명령 하나의 트리를 끄는 길(`treeRunEndMs`)은 이보다 짧다.
 */
export const daemonCheckMs = 3 * daemonCommandLimitMs + outerMarginMs;
/**
 * Docker 격리 확인(`probe`)이 끝나거나 멈춘 뒤 돌아오기까지: 검사 컨테이너 실행이 끝나는 길(`probeRunLimitMs`)과 멈춤 신호로 그 명령의
 * 트리를 끄고 출력이 닫히는 길(`treeRunEndMs`) 가운데 긴 쪽, 그 뒤 컨테이너 지우기(`containerRemoveMs`), 여유. 중계 열기(`relay.ready`)와
 * 닫기(`relay.close`)는 제품 상한이 없어 여유 몫에 든다(후속 후보, #270 기록).
 */
export const isolationProbeMs =
  Math.max(probeRunLimitMs, treeRunEndMs) + containerRemoveMs + outerMarginMs;
/**
 * 남은 컨테이너 지우기(`removeOrphans`)의 정상 길: 목록 명령 하나(`dockerCommandLimitMs`)와 남은 컨테이너 `containers`개를 차례로
 * 지우기(`containerRemoveMs`씩), 여유. `containers`는 부르는 시험 파일이 남길 수 있는 컨테이너 수(그 파일이 띄우는 컨테이너 실행 수)다.
 */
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
/** OpenCode의 끼워 넣기: 서버 요청 하나(`steerTimeoutMs`)와 여유. */
export const openCodeSteerMs = openCodeSteerTimeoutMs + outerMarginMs;

/**
 * 프로바이더 연결의 호출마다의 끝 상한(`providerOwnership`의 `owning`·`ownProvider`에 넘긴다). 시험 본문은 그 연결의 호출 결과를
 * 같은 객체의 칸으로 기다린다(`owner.within(call, claudeCallLimits.execute, …)`, 거절은 `owner.rejection`). 단계는 표(r2 조사)대로:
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
/** 컨테이너 설정을 준 연결의 끝 상한: 실행·압축이 컨테이너로 돌면 그 끝에 컨테이너 지우기가 더해진다. */
export const containerCallLimits = <L extends CallLimits>(limits: L) =>
  ({
    ...limits,
    execute: limits.execute + containerRemoveMs,
    ...(limits.precompact !== undefined && {
      precompact: limits.precompact + containerRemoveMs,
    }),
  }) satisfies CallLimits;

/**
 * 기록 하나의 복구(recovery.ts `recoverRecord`)의 정상 길: 실행기에 정리를 청해 그 답(`cleanupAnswerMs`)과 실행기의 끝(`endLimitMs`)을
 * 받고, 기록한 프로세스가 끝나기를 기다린다(`recordedEndLimitMs`).
 */
export const recoveryRecordMs =
  cleanupAnswerMs + endLimitMs + recordedEndLimitMs;
/** 기록 `records`개의 복구(`recoverProviderProcesses`)의 정상 길: 기록마다 차례로, 그리고 여유. */
export const recoveryMs = (records: number) =>
  records * recoveryRecordMs + outerMarginMs;

/**
 * 중계 hub 닫기의 기한. 만들기는 동기이고, 닫기(relay.ts `close`: 열린 중계·소켓·서버 닫기)는 제품 상한이 없어 여유 몫만 준다(감독 결정 1,
 * 제품 쪽 상한 없는 닫기는 후속 후보로 #270에 기록). 시험마다의 실행 시도는 자기 중계를 이미 닫는다.
 */
export const relayHubCloseMs = outerMarginMs;

/**
 * 정책을 붙인 중계(시험용)를 소유자가 얻는다. 연구 목적지는 없고 조직 도구는 404로 답한다. 정리가 hub를 닫아(연 중계를 함께 닫는다)
 * 그 끝을 확인한 뒤에 폴더를 지운다.
 */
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
