import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import type { JSONReport } from "@playwright/test/reporter";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { entryState } from "@babojubot/process/test-support";
import { tieredTest } from "./owner.ts";
import { resultsOf, runPlaywright } from "./playwright-run.ts";
import { alive } from "./server-process.ts";
import { readState, type SharedRunState } from "./shared-server-run/state.ts";

const test = tieredTest("process");

const config = fileURLToPath(
  new URL("./shared-server-run/playwright.config.ts", import.meta.url)
);

/** `failure`: 안쪽 실행에서 실패할 곳. 바깥이 안쪽 실행을 중간에 끄면 남은 공용 서버는 채널이 끊겨 스스로 정리한다. */
async function runShared(
  owner: TieredOwner,
  failure: "none" | "body" | "setup"
) {
  const stateFile = (folder: string) => path.join(folder, "state.json");
  const { code, output, folder, report } = await runPlaywright(owner, {
    config,
    prefix: "SHARED_SERVER_RUN_",
    env: (dir) => ({
      SHARED_SERVER_RUN_STATE: stateFile(dir),
      ...(failure === "body" && { SHARED_SERVER_RUN_FAIL_BODY: "1" }),
      ...(failure === "setup" && { SHARED_SERVER_RUN_FAIL_SETUP: "1" }),
    }),
  });
  const written = stateFile(folder);
  const state =
    entryState(written) === "present" ? readState(written) : undefined;
  return { code, output, state, report };
}

/** 안쪽 실행의 결과별 시험 수(JSON 보고서 `stats`). */
function testCounts({ stats }: JSONReport) {
  const { expected, unexpected, flaky, skipped } = stats;
  return { expected, unexpected, flaky, skipped };
}

function expectNothingLeft(state: SharedRunState | undefined, output: string) {
  expect(state, output).toBeDefined();
  expect(alive(state!.pid), output).toBe(false);
  expect(alive(state!.postgresPid), output).toBe(false);
  expect(entryState(state!.folder), output).toBe("absent");
}

test("the shared server finishes its cleanup when the run passes", async ({
  owner,
}) => {
  const { code, output, state, report } = await runShared(owner, "none");
  expect(code, output).toBe(0);
  expect(state?.cleanup, output).toEqual({ ended: true });
  expect(testCounts(report), output).toEqual({
    expected: 1,
    unexpected: 0,
    flaky: 0,
    skipped: 0,
  });
  expectNothingLeft(state, output);
});

test("the shared server finishes its cleanup and the run keeps the failure when a test fails", async ({
  owner,
}) => {
  const { code, output, state, report } = await runShared(owner, "body");
  expect(code, output).toBe(1);
  // 기록된 실패는 본문이 일부러 낸 것 하나이고, 러너가 알린 오류도 그 시험의 하나뿐이다.
  expect(state?.failures, output).toEqual([{ code: "BODY_FAILED" }]);
  expect(state?.cleanup, output).toEqual({ ended: true });
  expect(report.errors, output).toEqual([]);
  expect(
    resultsOf(report.suites).map(({ results }) =>
      results.map(({ errors }) => errors.length)
    ),
    output
  ).toEqual([[1]]);
  expect(testCounts(report), output).toEqual({
    expected: 0,
    unexpected: 1,
    flaky: 0,
    skipped: 0,
  });
  expectNothingLeft(state, output);
});

test("the shared server finishes its cleanup and the run keeps the failure when setup fails after starting it", async ({
  owner,
}) => {
  const { code, output, state, report } = await runShared(owner, "setup");
  expect(code, output).toBe(1);
  // 기록된 실패는 setup이 일부러 낸 것 하나이고, 러너가 알린 오류도 실행 전체의 그 하나뿐이다(시험은 돌지 않았다).
  // 범위는 정리 실패를 setup 실패와 한 묶음으로 거절해 러너 오류 수로는 드러나지 않으므로 정리 결과를 따로 본다.
  expect(state?.failures, output).toEqual([{ code: "SETUP_FAILED" }]);
  expect(state?.cleanup, output).toEqual({ ended: true });
  expect(report.errors, output).toHaveLength(1);
  expect(resultsOf(report.suites), output).toEqual([]);
  expectNothingLeft(state, output);
});
