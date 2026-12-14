import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";

// `*.alone.test.*`는 다른 시험과 겹치면 안 되어 따로 돈다(vitest.alone.config.ts).
export default defineConfig({
  test: {
    ...suiteTest("process", configDefaults),
    setupFiles: ["src/launcher-setup-support.ts"],
  },
});
