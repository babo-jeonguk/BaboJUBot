import { ownedTest } from "../owned-test.ts";

// 바깥 시험(../owned-test.test.ts)이 스위트 문맥을 바꿔 가며 node:test로 돌린다. 본문이 돌았는지는 출력 줄로 알린다.
ownedTest("a process test", "process", () => {
  process.stdout.write("ran\n");
});

ownedTest(
  "a skipped process test",
  "process",
  () => {
    process.stdout.write("the skipped body ran\n");
  },
  { skip: "not on this system" }
);
