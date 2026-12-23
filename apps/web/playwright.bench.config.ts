import { defineConfig } from "@playwright/test";
import { codeFormats } from "../../scripts/test-files.mjs";
import e2e from "./playwright.config.ts";

// 손으로 돌리는 성능 측정(bench). E2E와 같은 프로덕션 빌드와 공용 서버에서 잰다.
export default defineConfig(e2e, {
  testDir: "bench",
  testMatch: `**/*.bench.${codeFormats}`,
  reporter: "list",
  // 실패 대비 trace 기록은 동작마다 화면을 남겨 측정값을 낮춘다.
  use: { trace: "off" },
});
