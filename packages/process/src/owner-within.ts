import type { AcquiredWithin, Acquiring } from "./acquire-types.ts";
import { TestResourceMisuse } from "./resource-owner-failure.ts";

type FailingWithin = <T>(
  acquired: Acquiring<T>,
  ms: number,
  failure: string,
  expired?: () => Error
) => Promise<T>;
/** 소유자의 기본 끝 확인 시한으로 얻을 획득을 본문이 `ms` 동안 기다릴 수 없으면 그 거절이다. */
type RefusedBeforeStart = (
  ms: number,
  failure: string,
  acquisition: string
) => Promise<never> | undefined;
const seams = new WeakMap<
  AcquiredWithin,
  { failing: FailingWithin; refusedBeforeStart: RefusedBeforeStart }
>();

/** 소유자의 `within`을 시한에 낼 실패를 받는 기다림(`failing`)으로 만든다. 그 기다림은 여기서 만든 `within`으로만 찾을 수 있다. */
export function ownerWithin(
  failing: FailingWithin,
  refusedBeforeStart: RefusedBeforeStart
) {
  function within<T>(
    acquired: Acquiring<T>,
    ms: number,
    failure: string
  ): Promise<T> {
    return failing(acquired, ms, failure);
  }
  seams.set(within, { failing, refusedBeforeStart });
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
 * `ownerWithinFailing`과 같되, 소유자의 기본 끝 확인 시한으로 얻는 획득(`start`)을 기다릴 수 없으면 `start`를 부르지 않고 거절한다.
 * 띄운 뒤에 거절하면 정리가 그 짧은 시한 안에 실제 프로그램의 끝을 확인해야 한다.
 */
export function ownerStartWithin<T>(
  owner: { within: AcquiredWithin },
  start: () => Acquiring<T>,
  acquisition: string,
  ms: number,
  failure: string,
  expired: () => Error
): Promise<T> {
  const seam = seams.get(owner.within);
  if (!seam) return notOwner();
  return (
    seam.refusedBeforeStart(ms, failure, acquisition) ??
    seam.failing(start(), ms, failure, expired)
  );
}
