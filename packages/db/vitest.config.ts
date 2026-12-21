import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";

// 테스트 실행 하나가 embedded Postgres 하나를 띄우고(globalSetup) 테스트마다 원본 DB를 복제한다. 시한은 스위트 선언이 정한다.
export default defineConfig({
  test: {
    ...suiteTest("db", configDefaults),
    globalSetup: ["./src/test-cluster.ts"],
  },
});
