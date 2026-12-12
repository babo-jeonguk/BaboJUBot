import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";

// 제한 시간은 runtime과 같다. `*.alone.test.*`는 다른 시험과 겹치면 안 되어 따로 돈다(vitest.alone.config.ts).
export default defineConfig({
  test: {
    ...suiteTest("process", configDefaults),
    setupFiles: ["src/launcher-setup-support.ts"],
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});
