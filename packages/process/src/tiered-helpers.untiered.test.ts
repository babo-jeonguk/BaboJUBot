import path from "node:path";
import { expect, it } from "vitest";
import { failureOf } from "./failure-of-support.ts";
import { acquireLifelines } from "./lifeline-support.ts";
import { TestResourceMisuse } from "./resource-owner-failure.ts";
import { realConfirmation, resourceOwner } from "./resource-owner-support.ts";
import { lifelineHolder } from "./test-cleanup.ts";
import { stageTierMs } from "./test-tiers.ts";
import { tieredRoundsOn } from "./tiered-owner-support.ts";
import {
  openDeadline,
  openStagedDeadline,
  realMonotonicClock,
} from "./within-support.ts";

const opened = (clock: Parameters<typeof tieredRoundsOn>[0]) => {
  const rounds = tieredRoundsOn(clock, "process");
  rounds.open();
  return rounds;
};

// 정리 기한과 연결 감시는 같은 얼굴이어야 한다: 섞이면 어느 기다림으로 끝을 확인할지 정할 수 없다.
it("refuses a holder whose cleanup deadline and lifeline watch come from different faces", async () => {
  const tiered = opened(realMonotonicClock);
  const tieredWatch = await acquireLifelines(tiered.owner);
  const untiered = resourceOwner(realConfirmation);
  const untieredWatch = await acquireLifelines(untiered.owner);
  const expired = () =>
    Object.assign(new Error("not expected to expire"), { summary: "expired" });
  const staged = openStagedDeadline(realMonotonicClock, stageTierMs.step, {
    expired,
  });
  const plain = openDeadline(realMonotonicClock, stageTierMs.step, {
    expired,
  });
  const mismatch = failureOf(TestResourceMisuse, {
    detail: { code: "HOLDER_MISMATCH", name: "a holder" },
  });
  const pid = path.join("never", "read");
  await expect(
    lifelineHolder({ ...tieredWatch }, "a holder", pid).end(staged.deadline)
  ).rejects.toEqual(mismatch);
  await expect(
    // @ts-expect-error 옛 감시의 정리는 옛 기한을 받는다
    lifelineHolder(untieredWatch, "a holder", pid).end(staged.deadline)
  ).rejects.toEqual(mismatch);
  await expect(
    // @ts-expect-error 티어 감시의 정리는 단계 기한을 받는다
    lifelineHolder(tieredWatch, "a holder", pid).end(plain.deadline)
  ).rejects.toEqual(mismatch);
  staged.close();
  plain.close();
  await untiered.close();
  await tiered.finish("passed");
});
