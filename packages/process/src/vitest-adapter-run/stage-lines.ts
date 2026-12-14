import type { Reporter, TestCase } from "vitest/node";

/** 시험 하나가 시작했다는 줄. */
export const readyLine = "vitest-adapter: a test started";
/** 시험 하나의 본문이 끝났다(그 시험의 첫 afterEach가 시작했다)는 줄. */
export const bodyEndedLine = "vitest-adapter: a test body ended";

type HookStart = Parameters<NonNullable<Reporter["onHookStart"]>>[0];

/** 바깥 시험이 이 실행을 단계로 나눠 기다리도록 시험의 시작과 본문의 끝을 한 줄씩 알린다. 보고는 주 프로세스에서 돌아 바로 쓴다. */
export default class StageLines implements Reporter {
  onTestCaseReady(_test: TestCase) {
    process.stdout.write(`${readyLine}\n`);
  }
  onHookStart(hook: HookStart) {
    if (hook.name === "afterEach") process.stdout.write(`${bodyEndedLine}\n`);
  }
}
