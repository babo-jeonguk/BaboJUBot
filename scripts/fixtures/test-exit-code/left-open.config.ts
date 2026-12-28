// 시험은 통과하지만 스위트 정리가 끝난 뒤에도 타이머가 프로세스를 붙든다. 보고기는 실제 묶음의 설정에서 온다.
import { fileURLToPath } from "node:url";
import { suiteTest } from "../../../vitest.reports.ts";

const { reporters } = suiteTest("contracts", {
  exclude: [],
  reporters: [
    "default",
    fileURLToPath(new URL("run-record.ts", import.meta.url)),
  ],
});

export default {
  test: {
    dir: fileURLToPath(new URL(".", import.meta.url)),
    include: ["passes.check.ts"],
    globals: true,
    globalSetup: [fileURLToPath(new URL("left-open.ts", import.meta.url))],
    teardownTimeout: 1_000,
    reporters,
  },
};
