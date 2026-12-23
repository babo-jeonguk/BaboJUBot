import { defineConfig, devices } from "@playwright/test";
import { stageTierMs } from "@babojubot/process/test-support";
import { codeFormats } from "../../../../../scripts/test-files.mjs";

// 티어 소유자 시험(../tiered-owner.spec.ts)이 시험 파일 하나씩 따로 띄우는 Playwright 실행의 설정. 서버에 붙지 않는다. 설정의 시한은
// 티어 시한이 아닌 `step`이라 소유자가 시험 칸을 바꾸지 않으면 드러난다. 결과는 JSON 보고서(TIERED_OWNER_RUN_REPORT)로 넘긴다.
export default defineConfig({
  testDir: ".",
  testMatch: `*.check.${codeFormats}`,
  timeout: stageTierMs.step,
  workers: 1,
  reporter: [
    ["json", { outputFile: process.env.TIERED_OWNER_RUN_REPORT }],
    ["../playwright-stage-lines.ts"],
  ],
  outputDir: process.env.TIERED_OWNER_RUN_OUTPUT,
  // 시험마다 스위트 문맥을 골라 넘긴다. 주지 않으면 문맥이 없는 실행이다.
  metadata: process.env.TIERED_OWNER_RUN_SUITE
    ? { testSuite: JSON.parse(process.env.TIERED_OWNER_RUN_SUITE) }
    : {},
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
