import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";

// 시스템 전체에 보이는 프로그램을 띄우는 시험은 같은 시각에 도는 다른 실행 시도가 그 프로그램을 자기 것일 수 있다고 보므로, 나머지가 끝난 뒤 파일 하나씩 돈다.
export default defineConfig({
  test: {
    ...suiteTest("runtime-alone", configDefaults),
    // 세 OS 모두 감독 실행기 없이 프로그램을 띄우지 않으므로 시험 파일마다 준비한다.
    setupFiles: ["@babojubot/process/launcher-setup"],
    fileParallelism: false,
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});
