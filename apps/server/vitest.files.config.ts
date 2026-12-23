import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";

// 시스템마다 다른 파일 식별을 실제로 돌려 보는 검사다. DB를 쓰지 않으므로 시험용 DB를 띄우지 않는다.
export default defineConfig({
  test: {
    ...suiteTest("server-files", configDefaults),
    // 세 OS 모두 감독 실행기 없이 프로그램을 띄우지 않는다. 파일 읽기 프로세스도 같다.
    setupFiles: ["@babojubot/process/launcher-setup"],
    // 실패한 사례의 실제 응답을 결과표에서 그대로 보이게 줄이지 않는다.
    chaiConfig: { truncateThreshold: 0 },
  },
});
