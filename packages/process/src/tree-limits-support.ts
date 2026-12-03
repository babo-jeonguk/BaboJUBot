import { endLimitMs, supervisorStopLimitMs } from "./supervised.ts";

// 트리를 기다리는 시험의 시한은 제품의 단계 상한에서 계산한다. 작업 하나(트리 끄기, 트리 실행)의 안쪽 상한 합이 그것을 기다리는 시한
// (소유자의 놓기 기한, 러너의 시험 시한)보다 크면, 작업이 원인과 함께 끝나기 전에 바깥 시한이 끊어 원인을 잃는다(#270 PR 5a 외부 리뷰
// 2회차 STD-1-R2, CODING_STANDARDS.md「시간」).

/**
 * 실행기의 시작 응답을 기다리는 상한. `supervised.ts`의 같은 이름 상수와 같은 값이다. 제품은 이 값을 내보내지 않으므로, 제품이 그 값을
 * 담아 내는 실패 문구를 시험이 이 값으로 단언해 값이 갈라지면 실패한다(`launch-stop.test.ts`).
 */
export const supervisorStartLimitMs = 10_000;
/** 실행기 준비의 시험 실행 시한. `supervisor.ts`의 `trialLimitMs`와 같은 값이다(실패 문구로 단언한다: `launch.test.ts`). */
export const supervisorTrialLimitMs = 15_000;
/** 트리 끄기의 기본 유예. `supervised.ts` `stop()`의 기본값과 같은 값이다(실행기가 받는 끄기 요청으로 단언한다: `launch-stop.test.ts`). */
export const stopGraceMs = 2_000;

/**
 * 트리 끄기(`tree.stop()`)가 끝나거나 원인과 함께 던지기까지의 상한 합(`supervised.ts` `stopTree`). 가장 긴 길은 시작 응답을 기다린
 * 뒤(`supervisorStartLimitMs`) 끄기를 보내 답을 받고(유예 + `supervisorStopLimitMs`), 실행기의 끝을 확인하고(`endLimitMs`, 스스로
 * 끝나지 않으면 강제로 끝낸 뒤 다시 `endLimitMs`), 대표의 끝이 전달되기를 기다리는(`endLimitMs`) 길이다.
 */
export const treeStopMs =
  supervisorStartLimitMs + stopGraceMs + supervisorStopLimitMs + 3 * endLimitMs;

/** `runTree`가 상한·취소에 닿은 뒤 돌려주거나 던지기까지의 상한 합: 트리 끄기와 그 뒤 출력이 닫히기를 기다리는 상한(`endLimitMs`). */
export const treeRunEndMs = treeStopMs + endLimitMs;

/**
 * 실행기 준비(`prepareSupervisor`)를 부른 프로세스가 끝나기까지의 상한 합. 준비는 시험 실행 시한(`supervisorTrialLimitMs`) 뒤 실행기를
 * 강제로 끝내고 답하지만, 시험 실행의 트리 끄기(`treeStopMs`)는 그 뒤에도 돌아 프로세스는 그것이 끝날 때 끝난다.
 */
export const preparingProcessMs = supervisorTrialLimitMs + treeStopMs;

/**
 * 안쪽 상한이 먼저 끝나 원인과 함께 실패하도록 감싸는 시한(놓기 기한, 러너 시한)에 더하는 여유. 타이머는 정한 때보다 늦게 돌 수 있다
 * (느린 실행기).
 */
export const outerMarginMs = 5_000;
