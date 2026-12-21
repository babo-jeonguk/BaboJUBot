import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";

export default defineConfig({
  test: {
    ...suiteTest("files", configDefaults),
    // 세 OS 모두 감독 실행기 없이 프로그램을 띄우지 않으므로 시험 파일마다 준비한다.
    setupFiles: ["@babojubot/process/launcher-setup"],
  },
});
