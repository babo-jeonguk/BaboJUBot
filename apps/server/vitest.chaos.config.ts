import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";
import server from "./vitest.config.ts";

// 실모델 장애 검사의 자동 검사(test/chaos-harness.test.mjs, 가짜 연결). 서버 시험과 같은 준비(시험용 DB·제품 폴더·감독 실행기)를 쓰고
// 파일 고르기와 보고서만 다르다(묶음 정의 scripts/test-suites.ts의 server-chaos). 시험 하나의 러너 시한이 길어 CI는 따로 된 단계로 돈다.
export default defineConfig({
  test: { ...server.test, ...suiteTest("server-chaos", configDefaults) },
});
