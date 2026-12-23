import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";

// 테스트 실행 하나가 embedded Postgres 하나를 띄우고(globalSetup) 테스트마다 원본 DB를 복제한다. 서버 테스트는 자식 서버
// 프로세스도 띄운다. 시험·hook 시한은 스위트 티어에서 나온다(scripts/test-suites.ts).
export default defineConfig({
  test: {
    // 실제 OpenCode CLI 시험은 vitest.opencode.config.ts가 돈다(묶음 정의 scripts/test-suites.ts의 server·server-opencode).
    ...suiteTest("server", configDefaults),
    globalSetup: ["@babojubot/db/test-cluster"],
    // 세 OS 모두 감독 실행기 없이 프로그램을 띄우지 않는다. 시험 파일마다 @babojubot/process의 시험 준비가 실행기를 준비한다.
    setupFiles: ["@babojubot/process/launcher-setup"],
  },
});
