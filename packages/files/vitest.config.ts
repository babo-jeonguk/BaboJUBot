import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";

export default defineConfig({
  test: {
    ...suiteTest("files", configDefaults),
    // 러너 시한은 시험 본문의 소유자 상한(`folderMakeMs`) 다섯 번보다 커야 한다. 그보다 긴 시험은 셋째 인수로 받는다.
    testTimeout: 60_000,
  },
});
