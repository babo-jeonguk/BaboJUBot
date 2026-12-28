// 이 폴더의 시험을 돌린 결과를 화면 글이 아니라 값으로 남기는 보고기. scripts/check-test-exit-code.mjs가 넘긴 파일에 사건마다 한 줄씩 적는다.
import { appendFileSync } from "node:fs";

/** 실패는 던진 오류의 code로 적는다. Vitest는 globalSetup의 실패를 보고기에 주지 않아 그 실패를 내는 쪽이 적는다. */
export type RunRecord =
  | { event: "setup-failed"; code: string }
  | { event: "ended"; passed: number; failures: string[] }
  | { event: "close-timed-out" };

type Failure = { code?: unknown; name?: string };
type Failing = { errors(): readonly Failure[] };
type TestModule = Failing & {
  children: {
    allTests(): Iterable<{
      result(): { state: string; errors?: readonly Failure[] };
    }>;
    allSuites(): Iterable<Failing>;
  };
};

const file = process.env["TEST_RUN_RECORD"];
export const record = (event: RunRecord) => {
  if (file) appendFileSync(file, JSON.stringify(event) + "\n");
};
const codeOf = ({ code, name }: Failure) =>
  typeof code === "string" ? code : (name ?? "unknown");

export default class RunRecorder {
  /** `failures`는 시험, 묶음, 파일, 아무도 받지 않은 오류의 차례다. 시험의 실패만 적으면 겹친 다른 실패가 보이지 않는다. */
  onTestRunEnd(modules: readonly TestModule[], unhandled: readonly Failure[]) {
    const results = modules.flatMap((module) =>
      [...module.children.allTests()].map((test) => test.result())
    );
    const suites = modules.flatMap((module) => [
      ...module.children.allSuites(),
    ]);
    record({
      event: "ended",
      passed: results.filter(({ state }) => state === "passed").length,
      failures: [
        ...results.flatMap(({ errors }) => errors ?? []),
        ...[...suites, ...modules].flatMap((each) => each.errors()),
        ...unhandled,
      ].map(codeOf),
    });
  }
  // 프로세스를 끝내기 직전에 불리므로 동기로 적는다.
  onProcessTimeout() {
    record({ event: "close-timed-out" });
  }
}
