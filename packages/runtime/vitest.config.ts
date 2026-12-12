import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";

// 테스트마다 가짜 프로바이더 프로세스를 띄워 바쁜 기기에서는 평소 1초 안쪽인 테스트도 5초를 넘긴다(부하 30에서 6.6초). 멈춘 테스트는 이름을 남기고 끝낸다.
// `*.alone.test.*`는 다른 시험과 겹치면 안 되어 따로 돈다(vitest.alone.config.ts, 묶음 정의 scripts/test-suites.ts).
export default defineConfig({
  test: {
    ...suiteTest("runtime", configDefaults),
    // 세 OS 모두 감독 실행기 없이 프로그램을 띄우지 않으므로 시험 파일마다 준비한다.
    setupFiles: ["@babojubot/process/launcher-setup"],
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});
