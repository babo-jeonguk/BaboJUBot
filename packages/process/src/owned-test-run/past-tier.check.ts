import { ownedTestOn } from "../owned-test-support.ts";
import { manualClock } from "../test-support.ts";

declare module "../within-support.ts" {
  interface StageCodes {
    /** 오지 않는 신호를 티어 예산만큼 기다리는 단계. */
    NODE_NEVER_SIGNALLED: Record<string, never>;
  }
}

// 바깥 시험(../owned-test.test.ts)이 node:test로 돌린다. 본문이 시계를 옮겨 티어를 실제로 기다리지 않는다. 정리와 늦은 실패는 한 줄씩
// 알려 바깥 시험이 본다.
const clock = manualClock();
const lateFailure = (failure: Error) => {
  process.stdout.write(`late: ${failure.name}\n`);
};

ownedTestOn(
  clock,
  "stays outside any stage past its tier",
  "quick",
  async (owner) => {
    owner.own(async () => {
      process.stdout.write("released\n");
    });
    // 가진 것의 등록이 끝난 뒤에 시계를 옮긴다: 실제 시간에서도 기한은 그 뒤에 닿는다.
    await new Promise<void>((resolve) => setImmediate(resolve));
    clock.advance(60_000);
    await new Promise<void>(() => {});
  },
  { lateFailure }
);

ownedTestOn(
  clock,
  "fails by itself after its tier",
  "quick",
  async () => {
    clock.advance(60_000);
    await Promise.resolve();
    throw new Error("failed after its tier");
  },
  { lateFailure }
);

ownedTestOn(
  clock,
  "waits in a stage past its tier",
  "quick",
  async (owner) => {
    const waited = owner.wait(owner.signal().arrived, "NODE_NEVER_SIGNALLED", {
      cap: 60_000,
    });
    clock.advance(60_000);
    await waited;
  },
  { lateFailure }
);
