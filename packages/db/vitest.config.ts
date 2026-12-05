import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";
import { testRunTeardownMs } from "./src/testing.ts";

// 테스트 실행 하나가 embedded Postgres 하나를 띄우고(globalSetup) 테스트마다 원본 DB를 복제한다.
// 제한 시간은 부하가 큰 기기의 여유를 두되 멈춘 테스트는 이름을 남기고 끝낸다.
export default defineConfig({
  test: {
    ...suiteTest("db", configDefaults),
    globalSetup: ["./src/test-cluster.ts"],
    hookTimeout: 120_000,
    testTimeout: 60_000,
    // 시험 cluster의 정리(멈추기와 실행 단위 폴더 지우기)를 기다리는 시한. 기본 10 s는 그 상한 합보다 짧다.
    teardownTimeout: testRunTeardownMs,
  },
});
