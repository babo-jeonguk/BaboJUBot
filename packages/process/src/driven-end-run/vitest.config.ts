import { defineConfig } from "vitest/config";
import { codeFormats } from "../../../../scripts/test-files.mjs";
import { drivenHookMs, drivenTeardownMs, drivenTestMs } from "./limits.ts";

// 소유자 시험(../test-folders.test.ts)이 따로 띄우는 vitest 실행의 설정(Playwright의 apps/web/e2e/support/shared-settings-run/과 같은 모양). 시험이 끝난 뒤에야 보이는 것(본문이 부르지 않은 정리가 시험
// 끝에 돈 흔적)은 그 시험을 따로 실행해 바깥 시험이 확인한다(CODING_STANDARDS.md#격리). 바깥 묶음은 이 폴더의 `*.check.*`를 시험으로 읽지 않는다.
// 결과는 JSON 보고서(DRIVEN_END_REPORT)로 바깥 시험에 넘긴다. 프로그램을 띄우지 않으므로 감독 실행기 준비(setupFiles)를 두지 않는다.
export default defineConfig({
  test: {
    include: [`*.check.${codeFormats}`],
    // 바깥 시험이 이 실행의 상한을 이 이름들로 센다(limits.ts).
    testTimeout: drivenTestMs,
    hookTimeout: drivenHookMs,
    teardownTimeout: drivenTeardownMs,
    reporters: [
      "default",
      ["json", { outputFile: process.env.DRIVEN_END_REPORT }],
    ],
  },
});
