import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";

// 시한은 스위트 선언과 시험 파일의 티어가 정한다.
// `*.alone.test.*`는 다른 시험과 겹치면 안 되어 따로 돈다(vitest.alone.config.ts, 묶음 정의 scripts/test-suites.ts).
export default defineConfig({
  test: {
    ...suiteTest("runtime", configDefaults),
    // 세 OS 모두 감독 실행기 없이 프로그램을 띄우지 않으므로 시험 파일마다 준비한다.
    setupFiles: ["@babojubot/process/launcher-setup"],
  },
});
