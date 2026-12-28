// 멈춤 신호 뒤 제품 호출이 돌아오기까지의 상한. 단계마다의 제품 상수를 그 길대로 더한다.
import { cleanupAnswerMs, endLimitMs } from "@babojubot/process";
import {
  reportAfter,
  treeRunEndMs,
  treeStopMs,
} from "@babojubot/process/test-cleanup";
import { cancelGraceMs } from "./acp-connection.ts";
import { defaultTimeouts } from "./codex.ts";
import {
  daemonCommandLimitMs,
  dockerCommandLimitMs,
  probeRunLimitMs,
  removeContainerAttempts,
  removeContainerPauseMs,
} from "./container.ts";
import { interruptRequestMs, steerTimeoutMs } from "./opencode.ts";
import { inputCloseGraceMs, outputCloseLimitMs } from "./process.ts";
import { frameHandlingLimitMs, relayCloseLimitMs } from "./run-limits.ts";

/** 멈춤을 받은 실행 시도가 돌아오기까지: 입력 닫기 유예, 트리 끄기, 출력 닫힘, 프레임 처리. */
export const runEndMs = reportAfter(
  inputCloseGraceMs + treeStopMs + outputCloseLimitMs + frameHandlingLimitMs
);

/** 시도마다 docker 명령 둘과 쉼을 시도 수만큼 더한다. `--rm` 자동 지우기와 겹치면 지운 뒤에도 잠시 보여 다시 시도가 그것을 성공으로 끝내므로 정상 길이다. */
export const containerRemoveMs =
  removeContainerAttempts * 2 * dockerCommandLimitMs +
  (removeContainerAttempts - 1) * removeContainerPauseMs;
/** 컨테이너로 도는 실행의 끝에는 중계 닫기와 컨테이너 지우기가 더해진다. 프레임 처리(`endMs`에 듦)는 지우기와 함께 잰다. */
export const withContainerRemoval = (endMs: number) =>
  endMs +
  relayCloseLimitMs +
  Math.max(0, containerRemoveMs - frameHandlingLimitMs);
/** 짧은 확인 명령 하나(`runProbe`·`runForAnswer`)가 멈춘 뒤 돌아오기까지. */
export const probeEndMs = reportAfter(treeRunEndMs);
export const dockerCommandEndMs = (limitMs: number = dockerCommandLimitMs) =>
  limitMs + probeEndMs;
export const containerRunEndMs = withContainerRemoval(runEndMs);

/** 명령 셋(DOCKER_HOST가 없을 때의 context inspect, info, image inspect)이 저마다 `daemonCommandLimitMs` 안에 끝나는 길이다. 멈춤 신호로 명령 하나를 끄는 길은 이보다 짧다. */
export const daemonCheckMs = reportAfter(3 * daemonCommandLimitMs);
/**
 * 검사 컨테이너 실행의 끝과 멈춤 신호로 끄는 길 가운데 긴 쪽에 중계 닫기, 컨테이너 지우기, 여유를 더한다.
 * 중계 열기는 제품 상한이 없어 여유 몫에 든다.
 */
export const isolationProbeMs = reportAfter(
  Math.max(probeRunLimitMs, treeRunEndMs) +
    relayCloseLimitMs +
    containerRemoveMs
);
/** 목록 명령 하나와 남은 컨테이너 `containers`개를 차례로 지우는 길이다. `containers`는 그 시험 파일이 띄우는 컨테이너 실행 수다. */
export const orphansRemoveMs = (containers: number) =>
  reportAfter(dockerCommandLimitMs + containers * containerRemoveMs);

/** 복구의 가장 긴 길: 기록들은 나란히 다루므로 실행기 정리의 답 하나와 그 실행기의 끝이다. */
export const recoveryMs = reportAfter(cleanupAnswerMs + endLimitMs);

/** Codex의 끼워 넣기: 응답 제한(`steer`)과 응답이 없을 때 대화 기록 한 번 읽기(`steerRecord`), 여유. */
export const codexSteerMs = reportAfter(
  defaultTimeouts.steer + defaultTimeouts.steerRecord
);

/** OpenCode 실행이 멈춘 뒤 돌아오기까지: 서버에 보내는 중단 요청(`interruptRequestMs`)과 서버 실행 시도의 끝. */
export const openCodeRunEndMs = interruptRequestMs + runEndMs;
export const openCodeSteerMs = reportAfter(steerTimeoutMs);
/** ACP 프로그램의 실행이 멈춘 뒤 돌아오기까지: 취소를 알린 뒤의 유예와 실행 시도의 끝. */
export const acpRunEndMs = cancelGraceMs + runEndMs;
