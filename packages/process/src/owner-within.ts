import type { AcquiredWithin, Acquiring } from "./acquire-types.ts";
import { TestResourceMisuse } from "./resource-owner-failure.ts";

type FailingWithin = <T>(
  acquired: Acquiring<T>,
  ms: number,
  failure: string,
  expired: () => Error
) => Promise<T>;
export const failingWithins = new WeakMap<AcquiredWithin, FailingWithin>();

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
