import {
  endLimitMs,
  stopGraceMs,
  supervisorStartLimitMs,
  supervisorStopLimitMs,
} from "./supervised.ts";
import { trialLimitMs } from "./supervisor.ts";

/** 가장 긴 길: 시작 응답 → 끄기의 답(유예 + `supervisorStopLimitMs`) → 실행기의 끝(스스로 끝나지 않으면 강제로 끝낸 뒤 다시 `endLimitMs`) → 대표의 끝. */
export const treeStopMs =
  supervisorStartLimitMs + stopGraceMs + supervisorStopLimitMs + 3 * endLimitMs;

export const treeRunEndMs = treeStopMs + endLimitMs;

/** 준비는 시험 실행 시한 뒤 실행기를 강제로 끝내고 답하지만, 시험 실행의 트리 끄기는 그 뒤에도 돌아 프로세스는 그것이 끝날 때 끝난다. */
export const preparingProcessMs = trialLimitMs + treeStopMs;

export { outerMarginMs } from "./within-support.ts";
