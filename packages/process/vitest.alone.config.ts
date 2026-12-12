import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";

// 같은 시각에 도는 다른 시험의 실행 시도가 시스템 전체에 보이는 프로그램을 자기 것일 수 있다고 보므로, 나머지 시험이 끝난 뒤 파일 하나씩 차례로 돈다.
export default defineConfig({
  test: {
    ...suiteTest("process-alone", configDefaults),
    setupFiles: ["src/launcher-setup-support.ts"],
    fileParallelism: false,
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});
