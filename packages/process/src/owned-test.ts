// node:test 어댑터의 입구(`@babojubot/process/owned-test`). node:test를 불러오므로 다른 러너의 입구와 따로 둔다.
import { ownedTestOn } from "./owned-test-support.ts";
import type { TierName } from "./test-tiers.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";
import { realMonotonicClock } from "./within-support.ts";

/** node:test 시험 하나를 그 티어의 소유자 회차 하나로 돌린다. `skip`은 건너뛰는 사유다. */
export const ownedTest = (
  name: string,
  tier: TierName,
  body: (owner: TieredOwner) => Promise<void> | void,
  options?: { skip?: string | false }
): void => ownedTestOn(realMonotonicClock, name, tier, body, options);
