import { configDefaults, defineConfig } from "vitest/config";
import { suiteTest } from "../../vitest.reports.ts";

// 믿을 수 없는 자리의 파일을 실제 파일 시스템에서 연다. 링크·FIFO·바꿔치기를 시스템마다 실제로 만든다.
export default defineConfig({
  test: {
    ...suiteTest("files", configDefaults),
    // 시험 본문은 폴더 만들기·파일 열기를 소유자 상한(`folderMakeMs`, 하나에 10초)으로 기다린다. 러너 시한은 그 합보다 커야 하므로
    // process·runtime과 같은 제한 시간을 둔다(시험 하나에 그런 기다림 다섯까지). 그 합이 넘는 시험만 셋째 인수로 받는다.
    testTimeout: 60_000,
  },
});
