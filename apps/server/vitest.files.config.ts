import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";

// 시스템마다 다른 파일 식별을 실제로 돌려 보는 검사다. DB를 쓰지 않으므로 시험용 DB를 띄우지 않는다.
export default defineConfig({
  test: {
    ...suiteTest("server-files", configDefaults),
    // 세 OS 모두 감독 실행기 없이 프로그램을 띄우지 않는다(#268). 파일 읽기 프로세스도 같다.
    setupFiles: ["@babojubot/process/launcher-setup"],
    // 러너 시한을 적지 않은 시험(기다림 없는 판정)의 마지막 안전망. 기다리는 시험은 저마다 이름 식으로 러너 시한을 적는다.
    testTimeout: 240_000,
    // 시험 자원 소유자의 정리는 이 시한 밖에서 돈다(소유자가 단계마다 기한을 둔다). 이것은 그 밖의 hook(파일 단위 탐지 등)의 시한이다.
    hookTimeout: 120_000,
    // 실패한 사례의 실제 응답을 결과표에서 그대로 보이게 줄이지 않는다.
    chaiConfig: { truncateThreshold: 0 },
  },
});
