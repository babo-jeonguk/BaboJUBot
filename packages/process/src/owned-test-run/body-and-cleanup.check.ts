import { ownedTest } from "../owned-test.ts";

// 바깥 시험(../owned-test.test.ts)이 node:test로 돌린다. 본문 실패와 정리 실패가 함께 남는지 실패의 code로 본다.
ownedTest("fails in its body and in its cleanup", "quick", (owner) => {
  owner.own(async () => {
    throw Object.assign(new Error("the cleanup failed"), {
      code: "CHECK_CLEANUP_FAILED",
    });
  }, "a cleanup that fails");
  throw Object.assign(new Error("the body failed"), {
    code: "CHECK_BODY_FAILED",
  });
});
