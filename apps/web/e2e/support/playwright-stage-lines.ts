import type {
  Reporter,
  TestCase,
  TestResult,
  TestStep,
} from "@playwright/test/reporter";

/** 첫 시험이 시작했다는 줄(시험마다 한 줄). */
export const testBeganLine = "inner playwright: a test began";
/** 시험의 본문이 `test.step`을 시작했다는 줄. */
export const stepBeganLine = "inner playwright: a test step began";
/** 실행이 globalSetup의 정리까지 끝났다는 줄. 시험이 하나도 돌지 못한 실행에서도 나온다. */
export const runEndedLine = "inner playwright: the run ended";

/** 바깥 시험이 안쪽 실행을 단계로 나눠 기다리도록 시험의 시작과 실행의 끝을 한 줄씩 알린다. 다른 보고가 줄을 끝내지 않았어도 새 줄에서 시작한다. */
export default class StageLines implements Reporter {
  onTestBegin() {
    process.stdout.write(`\n${testBeganLine}\n`);
  }
  onStepBegin(_test: TestCase, _result: TestResult, { category }: TestStep) {
    if (category === "test.step") process.stdout.write(`\n${stepBeganLine}\n`);
  }
  onEnd() {
    process.stdout.write(`\n${runEndedLine}\n`);
  }
}
