import type { Reporter } from "@playwright/test/reporter";

/** 시험 하나가 시작했다는 줄. */
export const readyLine = "tiered-owner: a test started";
/** 시험 하나가 정리까지 끝났다는 줄. */
export const endedLine = "tiered-owner: a test ended";

/** 바깥 시험이 이 실행을 단계로 나눠 기다리도록 시험의 시작과 끝을 한 줄씩 알린다. 보고는 주 프로세스에서 돌아 바로 쓴다. */
export default class StageLines implements Reporter {
  onTestBegin() {
    process.stdout.write(`${readyLine}\n`);
  }
  onTestEnd() {
    process.stdout.write(`${endedLine}\n`);
  }
}
