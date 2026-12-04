import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";
import { testRunTeardownMs } from "@babojubot/db/testing";

// 테스트 실행 하나가 embedded Postgres 하나를 띄우고(globalSetup) 테스트마다 원본 DB를 복제한다. 서버 테스트는 자식 서버
// 프로세스도 띄운다. 제한 시간은 부하가 큰 기기의 여유를 두되 멈춘 테스트는 이름을 남기고 끝낸다.
// 테스트 파일마다 임시 제품 폴더(BABOJUBOT_HOME)를 쓴다(test/product-home.ts).
export default defineConfig({
  test: {
    // 실제 OpenCode CLI 시험은 vitest.opencode.config.ts가 돈다(묶음 정의 scripts/test-suites.ts의 server·server-opencode).
    ...suiteTest("server", configDefaults),
    globalSetup: ["@babojubot/db/test-cluster"],
    // 세 OS 모두 감독 실행기 없이 프로그램을 띄우지 않는다(#268). 시험 파일마다 @babojubot/process의 시험 준비가 실행기를 준비한다.
    setupFiles: ["./test/product-home.ts", "@babojubot/process/launcher-setup"],
    hookTimeout: 120_000,
    testTimeout: 120_000,
    // 시험 cluster의 정리(멈추기와 실행 단위 폴더 지우기)를 기다리는 시한. 기본 10 s는 그 상한 합보다 짧다.
    teardownTimeout: testRunTeardownMs,
  },
});
