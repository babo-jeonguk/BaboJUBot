// 이 폴더의 시험을 돌린 결과를 화면 글이 아니라 값으로 남기는 보고기. scripts/check-test-exit-code.mjs가 넘긴 파일에 사건마다 한 줄씩 적는다.
import { appendFileSync } from "node:fs";

/** 실패는 던진 오류의 code로 적는다. Vitest는 globalSetup의 실패를 보고기에 주지 않아 그 실패를 내는 쪽이 적는다. */
export type RunRecord =
  | { event: "setup-failed"; code: string }
  | { event: "ended"; passed: number; failures: string[] }
  | { event: "close-timed-out" };

type Failure = { code?: unknown; name?: string };
type TestModule = {
  children: {
    allTests(): Iterable<{
      result(): { state: string; errors?: readonly Failure[] };
    }>;
  };
};

const file = process.env["TEST_RUN_RECORD"];
export const record = (event: RunRecord) => {
  if (file) appendFileSync(file, JSON.stringify(event) + "\n");
};
const codeOf = ({ code, name }: Failure) =>
  typeof code === "string" ? code : (name ?? "unknown");

export default class RunRecorder {
  onTestRunEnd(modules: readonly TestModule[]) {
    const results = modules.flatMap((module) =>
      [...module.children.allTests()].map((test) => test.result())
    );
    record({
      event: "ended",
      passed: results.filter(({ state }) => state === "passed").length,
      failures: results.flatMap(({ errors }) => (errors ?? []).map(codeOf)),
    });
  }
  // 프로세스를 끝내기 직전에 불리므로 동기로 적는다.
  onProcessTimeout() {
    record({ event: "close-timed-out" });
  }
}
