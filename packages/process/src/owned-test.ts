// node:test 어댑터의 입구(`@babojubot/process/owned-test`). node:test를 불러오므로 다른 러너의 입구와 따로 둔다.
import { ownedTestOn } from "./owned-test-support.ts";
import {
  absenceOf,
  skipText,
  type Requirement,
  type SkipText,
} from "./test-needs-support.ts";
import type { TierName } from "./test-tiers.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";
import { realMonotonicClock } from "./within-support.ts";

/** 시험이 필요로 하는 동작을 선언한다. 없으면 건너뛰고 그 기록을 까닭으로 남긴다. `test`와 `ownedTest`의 옵션 자리에 둔다. */
export function needs(requirement: Requirement): { skip?: SkipText } {
  const absent = absenceOf(requirement);
  return absent === undefined ? {} : { skip: skipText(absent) };
}

/** node:test 시험 하나를 그 티어의 소유자 회차 하나로 돌린다. 돌 수 없는 OS가 있는 시험은 옵션에 `needs(…)`를 둔다. */
export const ownedTest = (
  name: string,
  tier: TierName,
  body: (owner: TieredOwner) => Promise<void> | void,
  options?: { skip?: string | false }
): void => ownedTestOn(realMonotonicClock, name, tier, body, options);
