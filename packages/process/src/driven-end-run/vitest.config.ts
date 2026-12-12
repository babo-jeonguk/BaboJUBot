import { defineConfig } from "vitest/config";
import { codeFormats } from "../../../../scripts/test-files.mjs";
import { drivenHookMs, drivenTeardownMs, drivenTestMs } from "./limits.ts";

// 시험이 끝난 뒤에야 보이는 것(본문이 부르지 않은 정리가 시험 끝에 돈 흔적)은 따로 실행해 바깥 시험이 확인한다.
// 프로그램을 띄우지 않으므로 감독 실행기 준비(setupFiles)를 두지 않는다.
export default defineConfig({
  test: {
    include: [`*.check.${codeFormats}`],
    testTimeout: drivenTestMs,
    hookTimeout: drivenHookMs,
    teardownTimeout: drivenTeardownMs,
    reporters: [
      "default",
      ["json", { outputFile: process.env.DRIVEN_END_REPORT }],
    ],
  },
});
