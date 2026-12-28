import { defineConfig, devices } from "@playwright/test";
import { runnerTestMs, stageTierMs } from "@babojubot/process/test-support";
import { sharedApiPort } from "./e2e/global-setup.ts";
import { suiteMetadata } from "./e2e/support/suite-context.ts";

const webPort = 5199;
const vite = "node node_modules/vite/bin/vite.js";

export default defineConfig({
  testDir: "e2e",
  // 시험 칸은 소유자가 티어의 러너 시한으로 바꾼다(e2e/support/owner.ts). 소유자의 단계 밖에서 기다리는 단언·조작·이동은 단계 하나의
  // 상한을 쓴다. Playwright의 조작과 이동은 기본이 끝없음이다.
  timeout: runnerTestMs("process"),
  expect: { timeout: stageTierMs.step },
  metadata: suiteMetadata("e2e"),
  // spec들이 E2E 서버와 DB 하나를 같이 쓰고, 전역 설정(프로바이더 기본값 등)을 바꾸는 spec도 있어 하나씩 실행한다.
  // 실행 순서로 DB 상태를 정하지 않는다. 빈 DB가 필요한 검사는 자기 서버(e2e/support/isolated-server.ts)를 띄운다.
  workers: 1,
  forbidOnly: !!process.env.CI,
  // CI는 줄 보고와 함께 JSON 보고서를 남겨 통과·실패·건너뜀 수와 e2e 폴더의 spec마다 통과한 시험이 있는지 판정한다(scripts/check-e2e-report.mjs).
  reporter: process.env.CI
    ? [["line"], ["json", { outputFile: "test-results/e2e-report.json" }]]
    : "list",
  use: {
    baseURL: `http://127.0.0.1:${webPort}`,
    trace: "retain-on-failure",
    actionTimeout: stageTierMs.step,
    navigationTimeout: stageTierMs.step,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  // 공용 API 서버는 globalSetup이 띄우고 정리까지 기다린다(e2e/global-setup.ts). webServer는 Windows에서 서버를 강제로 끝낸다.
  // globalSetup은 webServer 다음에 돌고 그 정리는 webServer를 끄기 전에 돈다.
  globalSetup: "./e2e/global-setup.ts",
  webServer: [
    {
      // 배포할 프로덕션 빌드로 검사하고 성능(bench)도 같은 빌드로 잰다. 개발 서버는 테스트마다 새 context가
      // 압축하지 않은 모듈 약 12MB를 다시 받아 실행해, 부하가 큰 기기에서 첫 화면이 기대 시간을 넘긴다.
      // `node_modules/.bin`을 넣어 주는 pnpm을 거치지 않고 띄운 실행에서도 vite를 찾는다.
      command: `${vite} build && ${vite} preview --port ${webPort} --strictPort`,
      url: `http://127.0.0.1:${webPort}`,
      env: {
        WEB_PORT: String(webPort),
        BABOJUBOT_API: `http://127.0.0.1:${sharedApiPort}`,
      },
      reuseExistingServer: false,
      timeout: stageTierMs.boot,
    },
  ],
});
