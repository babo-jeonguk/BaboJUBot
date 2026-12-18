import { ownedTest } from "@babojubot/process/owned-test";

// 바깥 시험(scripts/run-node-tests.test.ts)이 스위트 문맥을 바꿔 가며 실행기로 돌린다.
ownedTest("a process test", "process", () => {});
