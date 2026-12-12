import { afterEach, beforeEach, onTestFinished } from "vitest";
import {
  defaultStopTimeoutMs,
  realConfirmation,
  resourceOwner,
  type ConfirmWithin,
  type ResourceOwnerOptions,
} from "./resource-owner-support.ts";
import { realWithin } from "./within-support.ts";
import { withinOn, type Timers } from "./within.ts";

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

type Hook = (cleanup: () => Promise<void>, timeout: number) => void;

/** 시험마다 정리하면(기본 `afterEach`) 다음 시험 시작 때(`beforeEach`) 새로 연다. 다른 hook은 한 번 닫으면 닫힌 채다. */
export function testFolders(hook?: Hook, options?: TestFoldersOptions) {
  return foldersConfirmingWith(realConfirmation, hook, options);
}

type TestFoldersOptions = ResourceOwnerOptions & {
  reopen?: (open: () => void) => void;
};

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

export function drivenTestFolders(options?: TestFoldersOptions) {
  return drivenConfirmingWith(realConfirmation, options);
}

/** 패키지 안 seam: 정리의 확인 시한만 받은 시계로 잰다. 패키지 exports(`./testing`)에 넣지 않고 다시 내보내지 않는다. */
export function drivenTestFoldersOn(
  confirmationClock: Timers,
  options?: TestFoldersOptions
) {
  // 확인마다 실제 시간 상한도 둔다: 시험이 시계를 옮기기 전에 본문이 실패하면 정리가 옮겨지지 않는 시계를 기다리며 끝나지 않는다.
  const backstopMs = options?.stopTimeoutMs ?? defaultStopTimeoutMs;
  return drivenConfirmingWith(
    (promise, ms, expired) =>
      withinOn(
        confirmationClock,
        realWithin(promise, backstopMs, () => expired(backstopMs, true)),
        ms,
        () => expired(ms, false)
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
