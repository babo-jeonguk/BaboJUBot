import { expect, it } from "vitest";
import { failureOf } from "./failure-of-support.ts";
import { ownerOrigin } from "./owner-within.ts";
import { TestResourceMisuse } from "./resource-owner-failure.ts";
import { realConfirmation, resourceOwner } from "./resource-owner-support.ts";
import { manualClock } from "./test-support.ts";
import { tieredRoundsOn } from "./tiered-owner-support.ts";

// 출처는 소유자를 만든 곳이 그 `within`으로 등록한다: 펼친 사본과 메서드를 옮겨 담은 객체도 같은 출처이고, 손으로 만든 소유자는 모른다.
it("tells a tiered owner from an untiered one by the owner that made its within", async () => {
  const untiered = resourceOwner(realConfirmation).owner;
  const rounds = tieredRoundsOn(manualClock(), "quick");
  const tiered = rounds.owner;
  for (const [owner, origin] of [
    [untiered, "untiered"],
    [{ ...untiered }, "untiered"],
    [{ ...{ ...untiered } }, "untiered"],
    [{ acquire: untiered.acquire, within: untiered.within }, "untiered"],
    // 티어 `acquire`에 옛 `within`을 붙인 객체는 옛 출처다: 옛 길의 형이 티어 `acquire`를 받지 않는다.
    [{ acquire: tiered.acquire, within: untiered.within }, "untiered"],
    [tiered, "tiered"],
    [{ ...tiered }, "tiered"],
    [{ ...{ ...tiered } }, "tiered"],
    [{ acquire: tiered.acquire, within: tiered.within }, "tiered"],
  ] as const)
    expect(ownerOrigin(owner)).toBe(origin);
  // 닫힌 회차의 소유자도 출처는 그대로다: 닫힘은 소유자 자신이 거절한다.
  rounds.open();
  await rounds.finish("passed");
  expect(ownerOrigin(tiered)).toBe("tiered");
  for (const made of [
    { acquire: untiered.acquire },
    { acquire: untiered.acquire, within: async () => undefined },
  ])
    expect(() => ownerOrigin(made)).toThrow(
      failureOf(TestResourceMisuse, { detail: { code: "NOT_OWNER" } })
    );
});
