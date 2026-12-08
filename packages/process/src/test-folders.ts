// 시험 자원 소유자(`resource-owner-support.ts`)의 vitest 어댑터: 정리를 러너 hook에 건다.
import { afterEach, beforeEach, onTestFinished } from "vitest";
import {
  defaultStopTimeoutMs,
  resourceOwner,
  type ConfirmWithin,
  type ResourceOwnerOptions,
} from "./resource-owner-support.ts";
import { within, withinOn } from "./within-support.ts";
import type { Timers } from "./within-support.ts";

export type {
  Acquire,
  AcquiredRejection,
  AcquiredWithin,
  AcquireOptions,
  Acquiring,
  OwnedGate,
  OwnedSignal,
  Release,
} from "./acquire-types.ts";
export { neverAborted, ownedSpy, ownedStep } from "./resource-owner-support.ts";

/**
 * 정리를 거는 러너 hook(`afterEach`·`afterAll`). 소유자는 시한 0(러너 시한 없음)을 넘긴다: 정리의 단계마다 제 상한(획득 확인 시한, 놓기마다의
 * 기한, 폴더 지우기 시한)이 있어 정리의 끝은 그 합으로 정해진다. 러너의 hook 시한이 그 위를 감싸면 시한이 먼저 끝나 사슬이 모은 실패가
 * 사라졌다(#270 PR 5 감독 결정: 소유자 정리는 러너 시한 밖, 시험 본문의 러너 시한은 그대로).
 */
type Hook = (cleanup: () => Promise<void>, timeout: number) => void;

/**
 * 시험 자원의 소유자(`resourceOwner`)를 열고 그 정리를 러너 hook(기본: 시험마다 `afterEach`)에 건다. 시험마다 정리하면 닫힌 정리 뒤
 * 다음 시험이 시작할 때(`reopen`, 기본 `beforeEach`) 새로 연다. 다른 hook은 한 번 닫으면 닫힌 채다.
 */
export function testFolders(hook?: Hook, options?: TestFoldersOptions) {
  return foldersConfirmingWith(within, hook, options);
}

type TestFoldersOptions = ResourceOwnerOptions & {
  // 닫힌 정리 뒤 새 회차를 여는 hook. 정리 hook을 바꿔 끼우는 시험이 다시 열기도 직접 부를 때 넘긴다.
  reopen?: (open: () => void) => void;
};

/** `testFolders`의 몸. 정리의 확인 시한만 `confirmWithin`으로 잰다. */
function foldersConfirmingWith(
  confirmWithin: ConfirmWithin,
  hook: Hook = afterEach,
  {
    reopen = hook === afterEach ? beforeEach : undefined,
    ...options
  }: TestFoldersOptions = {}
) {
  const {
    owner,
    close,
    reopen: reopenRound,
  } = resourceOwner(confirmWithin, options);
  reopen?.(reopenRound);
  hook(close, 0);
  return owner;
}

/**
 * 정리를 시험이 직접 부르는 소유자(소유자 자체나 그 위의 도움을 시험할 때). 본문이 정리를 부르기 전에 실패해도 얻은 것이 남지 않게, 같은
 * 정리를 그 시험의 끝에도 러너에 건다(이미 돈 정리는 맡은 것이 없어 다시 돌아도 아무것도 하지 않는다). 그 정리를 받는 쪽은 러너이고
 * 러너 시한은 없다(`Hook`): 다른 소유자의 놓기로 맡기면 모으는 정리 사슬 전체가 그 놓기의 기한 아래에 놓인다.
 */
export function drivenTestFolders(options?: TestFoldersOptions) {
  return drivenConfirmingWith(within, options);
}

/**
 * 패키지 안 seam: `drivenTestFolders`와 같되 정리의 확인 시한(진행 중인 획득의 끝을 확인하는 `startMs`)만 받은 시계
 * (`confirmationClock`)로 잰다. 확인마다 실제 시간 상한(소유자의 `stopTimeoutMs`)도 있어 시계를 옮기지 않아도 정리는 끝난다. 놓기·지우기
 * 기한과 본문의 상한 있는 기다림(`within`)은 실제 시간이다. 소유자 확인 시한의 순서를 시험이
 * 상태로 정하려고 시계를 받는다(CODING_STANDARDS 「시간」 `manualClock`, 제품 `Clock`과 같은 길). 공개 `testFolders`·
 * `drivenTestFolders`는 실제 타이머다. 패키지 exports(`./testing`)에 넣지 않고 다시 내보내지 않는다(#315 외부 리뷰 2회차 STD-2-R2).
 */
export function drivenTestFoldersOn(
  confirmationClock: Timers,
  options?: TestFoldersOptions
) {
  // 확인마다 실제 시간 상한(소유자의 단계 시한)도 둔다: 시험이 시계를 옮기기 전에 본문이 실패하면, 시험 끝의 정리가 옮겨지지 않는 시계를
  // 기다리며 끝나지 않고 그 실패도 알리지 못했다(#315 외부 리뷰 2회차 변경분 점검 F1). 순서는 받은 시계가 정하고, 실제 상한은 실패 길을 끝낸다.
  const backstopMs = options?.stopTimeoutMs ?? defaultStopTimeoutMs;
  return drivenConfirmingWith(
    (promise, ms, what) =>
      withinOn(
        confirmationClock,
        within(promise, backstopMs, `${what} on the real clock`),
        ms,
        what
      ),
    options
  );
}

function drivenConfirmingWith(
  confirmWithin: ConfirmWithin,
  options?: TestFoldersOptions
) {
  // 소유자는 만들 때 hook을 바로 부른다.
  let cleanup!: () => Promise<void>;
  const folders = foldersConfirmingWith(
    confirmWithin,
    (run, timeout) => {
      cleanup = run;
      onTestFinished(run, timeout);
    },
    options
  );
  return {
    ...folders,
    cleanup: () => cleanup(),
  };
}
