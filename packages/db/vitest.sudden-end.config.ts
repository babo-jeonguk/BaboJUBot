import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";
import db from "./vitest.config.ts";

// macOS job이 도는 묶음. DB 시험과 같은 준비를 쓰고 파일 고르기와 보고서만 다르다(묶음 정의 scripts/test-suites.ts의 db-sudden-end).
export default defineConfig({
  test: { ...db.test, ...suiteTest("db-sudden-end", configDefaults) },
});
