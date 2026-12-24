import { ownedTest } from "../owned-test.ts";

// 바깥 시험(../owned-test.test.ts)이 node:test로 돌린다. 묶인 실패는 건너오며 안쪽 필드를 잃고 내장 오류의 이름만 남겨, 두 실패를 이름으로 가른다.
ownedTest("fails in its body and in its cleanup", "quick", (owner) => {
  owner.own(async () => {
    throw new RangeError("the cleanup failed");
  }, "a cleanup that fails");
  throw new TypeError("the body failed");
});

ownedTest("fails only in its body", "quick", () => {
  throw Object.assign(new Error("the body failed"), { code: "BODY_FAILED" });
});
