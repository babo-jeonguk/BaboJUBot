import { defineConfig } from "vitest/config";
import { codeFormats } from "../../../../scripts/test-files.mjs";
import { stageTierMs } from "../test-tiers.ts";
import StageLines from "./stage-lines.ts";

// 바깥 시험(../vitest-adapter.test.ts)이 시험 파일 하나씩 따로 돌려 결과를 본다. 소유자보다 먼저 선언한 시험이 티어와 다른 러너 시한을
// 갖도록 설정의 시한은 티어 시한이 아닌 `step`이다. 작업은 스레드에서 돌아 바깥 시험이 끄는 프로세스가 하나다.
export default defineConfig({
  test: {
    include: [`*.check.${codeFormats}`],
    pool: "threads",
    testTimeout: stageTierMs.step,
    hookTimeout: stageTierMs.step,
    // 시험 입력이다: 스위트보다 큰 티어의 파일이 거절되는지 본다.
    provide: {
      testSuite: {
        name: "vitest-adapter-run",
        tier: "quick",
        owner: { test: true, suite: false },
      },
    },
    reporters: [
      ["json", { outputFile: process.env.ADAPTER_REPORT }],
      new StageLines(),
    ],
  },
});
