import type { AcquiredWithin, Acquiring } from "./acquire-types.ts";
import { TestResourceMisuse } from "./resource-owner-failure.ts";

type FailingWithin = <T>(
  acquired: Acquiring<T>,
  ms: number,
  failure: string,
  expired?: () => Error
) => Promise<T>;
/** 끝을 `startMs` 안에 확인할 획득을 본문이 `ms` 동안 기다릴 수 없으면 그 거절이다. */
type RefusedBeforeStart = (
  ms: number,
  failure: string,
  acquisition: string,
  startMs: number
) => Promise<never> | undefined;
/** 띄우기 전 판정: 소유자의 기본 끝 확인 시한과 그것으로 거절을 정하는 함수. */
type StartJudgement = { defaultStartMs: number; refused: RefusedBeforeStart };
const seams = new WeakMap<
  AcquiredWithin,
  { failing: FailingWithin; beforeStart: StartJudgement }
>();

/** 소유자의 `within`을 시한에 낼 실패를 받는 기다림(`failing`)으로 만든다. 그 기다림은 여기서 만든 `within`으로만 찾을 수 있다. */
export function ownerWithin(
  failing: FailingWithin,
  beforeStart: StartJudgement
) {
  function within<T>(
    acquired: Acquiring<T>,
    ms: number,
    failure: string
  ): Promise<T> {
    return failing(acquired, ms, failure);
  }
  seams.set(within, { failing, beforeStart });
  return within;
}

const notOwner = () =>
  Promise.reject(new TestResourceMisuse({ code: "NOT_OWNER" }));

/** 패키지 안 seam: 소유자의 상한 있는 기다림이 시한에 낼 실패를 부른 도움이 만든다. 패키지 exports에 넣지 않는다. */
export function ownerWithinFailing<T>(
  owner: { within: AcquiredWithin },
  acquired: Acquiring<T>,
  ms: number,
  failure: string,
  expired: () => Error
): Promise<T> {
  const seam = seams.get(owner.within);
  if (!seam) return notOwner();
  return seam.failing(acquired, ms, failure, expired);
}

/**
 * `ownerWithinFailing`과 같되, 끝 확인 시한(`startMs`, 없으면 소유자의 기본값)으로 얻을 획득을 기다릴 수 없으면 `start`를 부르지 않고 거절한다.
 * 판정한 그 시한을 `start`에 넘긴다: 획득은 그 값을 `startMs`로 쓴다. 띄운 뒤에 거절하면 정리가 짧은 시한 안에 실제 프로그램의 끝을 확인해야 한다.
 */
export function ownerStartWithin<T>(
  owner: { within: AcquiredWithin },
  start: (startMs: number) => Acquiring<T>,
  wait: {
    acquisition: string;
    startMs?: number;
    ms: number;
    failure: string;
    expired: () => Error;
  }
): Promise<T> {
  const seam = seams.get(owner.within);
  if (!seam) return notOwner();
  const { acquisition, ms, failure, expired } = wait;
  const startMs = wait.startMs ?? seam.beforeStart.defaultStartMs;
  return (
    seam.beforeStart.refused(ms, failure, acquisition, startMs) ??
    seam.failing(start(startMs), ms, failure, expired)
  );
}
