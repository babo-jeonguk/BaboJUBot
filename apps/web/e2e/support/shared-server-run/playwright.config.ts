import { defineConfig } from "@playwright/test";
import { stageTierMs } from "@babojubot/process/test-support";
import { codeFormats } from "../../../../../scripts/test-files.mjs";
import { suiteMetadata } from "../suite-context.ts";

// 공용 서버 수명 시험(../shared-server.spec.ts)이 따로 띄우는 Playwright 실행의 설정. 브라우저 없이 공용 서버의 globalSetup
// (e2e/global-setup.ts의 startSharedServer)만 빈 port로 돌린다. 바깥 E2E가 이 폴더의 `*.check.*`를 테스트로 읽지 않는다.
// 시험 수는 JSON 보고서(SHARED_SERVER_RUN_REPORT)로 바깥 시험에 넘긴다.
export default defineConfig({
  testDir: ".",
  testMatch: `*.check.${codeFormats}`,
  globalSetup: "./setup.ts",
  timeout: stageTierMs.step,
  metadata: suiteMetadata("e2e"),
  workers: 1,
  reporter: [
    ["line"],
    ["../playwright-stage-lines.ts"],
    ["json", { outputFile: process.env.SHARED_SERVER_RUN_REPORT }],
  ],
  outputDir: process.env.SHARED_SERVER_RUN_OUTPUT,
});
