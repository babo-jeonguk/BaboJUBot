import { defineConfig, devices } from "@playwright/test";
import { stageTierMs } from "@babojubot/process/test-support";
import { codeFormats } from "../../../../../scripts/test-files.mjs";
import { suiteMetadata } from "../suite-context.ts";

// 회차 사이에 공용 서버가 비는지 보는 시험(../idle-server.spec.ts)이 따로 띄우는 Playwright 실행의 설정. 바깥 E2E의 화면·API
// 서버(IDLE_SERVER_RUN_URL)에 붙어 시험 둘을 차례로 돌린다. 바깥 E2E는 이 폴더의 `*.check.*`를 테스트로 읽지 않는다.
export default defineConfig({
  testDir: ".",
  testMatch: `*.check.${codeFormats}`,
  timeout: stageTierMs.step,
  metadata: suiteMetadata("e2e"),
  workers: 1,
  reporter: [
    ["line"],
    ["../playwright-stage-lines.ts"],
    ["json", { outputFile: process.env.IDLE_SERVER_RUN_REPORT }],
  ],
  outputDir: process.env.IDLE_SERVER_RUN_OUTPUT,
  expect: { timeout: stageTierMs.step },
  use: {
    baseURL: process.env.IDLE_SERVER_RUN_URL,
    actionTimeout: stageTierMs.step,
    navigationTimeout: stageTierMs.step,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
