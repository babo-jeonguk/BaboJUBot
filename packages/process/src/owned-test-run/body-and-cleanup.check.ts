import { ownedTest } from "../owned-test.ts";

// 바깥 시험(../owned-test.test.ts)이 node:test로 돌린다. 묶인 실패는 건너오며 안쪽 필드를 잃어, 바깥은 묶인 수와 회차 기록으로 본다.
ownedTest("fails in its body and in its cleanup", "quick", (owner) => {
  owner.own(async () => {
    throw new Error("the cleanup failed");
  }, "a cleanup that fails");
  throw new Error("the body failed");
});
