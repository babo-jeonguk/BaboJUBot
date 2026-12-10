import type { AcquiredWithin, Acquiring } from "./acquire-types.ts";
import { TestResourceMisuse } from "./resource-owner-failure.ts";

type FailingWithin = <T>(
  acquired: Acquiring<T>,
  ms: number,
  failure: string,
  expired?: () => Error
) => Promise<T>;
const failingWithins = new WeakMap<AcquiredWithin, FailingWithin>();

/** 소유자의 `within`을 시한에 낼 실패를 받는 기다림(`failing`)으로 만든다. 그 기다림은 여기서 만든 `within`으로만 찾을 수 있다. */
export function ownerWithin(failing: FailingWithin) {
  function within<T>(
    acquired: Acquiring<T>,
    ms: number,
    failure: string
  ): Promise<T> {
    return failing(acquired, ms, failure);
  }
  failingWithins.set(within, failing);
  return within;
}

/** 패키지 안 seam: 소유자의 상한 있는 기다림이 시한에 낼 실패를 부른 도움이 만든다. 패키지 exports에 넣지 않는다. */
export function ownerWithinFailing<T>(
  owner: { within: AcquiredWithin },
  acquired: Acquiring<T>,
  ms: number,
  failure: string,
  expired: () => Error
): Promise<T> {
  const failing = failingWithins.get(owner.within);
  if (!failing)
    return Promise.reject(new TestResourceMisuse({ code: "NOT_OWNER" }));
  return failing(acquired, ms, failure, expired);
}
