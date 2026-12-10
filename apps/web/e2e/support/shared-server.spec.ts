import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import {
  folderMakeMs,
  type ResourceOwner,
} from "@babojubot/process/test-cleanup";
import { outerMarginMs } from "@babojubot/process/test-support";
import { test } from "./owner.ts";
import {
  playwrightStartMs,
  readReport,
  runPlaywright,
  runToEndStopMs,
} from "./playwright-run.ts";
import { alive, serverScopeMs, type ServerProcess } from "./server-process.ts";
import { serverCheckMs } from "./shared-server-run/limits.ts";

/** 안쪽 실행의 setup이 적는 공용 서버(shared-server-run/setup.ts). */
type SharedState = Pick<ServerProcess, "pid" | "postgresPid" | "folder">;
/** 안쪽 실행 하나의 시한: Playwright 시작, globalSetup이 연 공용 서버 범위(띄우기·놓기·폴더 지우기, `serverScopeMs`), 안쪽 시험 하나(`serverCheckMs`), 여유. */
const runTimeoutMs =
  playwrightStartMs + serverScopeMs + serverCheckMs + outerMarginMs;
// 바깥 시한은 상태 폴더 만들기와 안쪽 실행의 최악의 길(시한 + 끈 뒤 종료·출력 닫힘 확인 둘, 각 `runToEndStopMs`)에 여유를 더한다.
// 그 길에서도 runPlaywright가 모은 원인이 바깥 시한보다 먼저 보고된다.
test.describe.configure({
  timeout: folderMakeMs + runTimeoutMs + 2 * runToEndStopMs + outerMarginMs,
});

const config = fileURLToPath(
  new URL("./shared-server-run/playwright.config.ts", import.meta.url)
);

/** `failure`: 안쪽 실행에서 실패할 곳. */
async function runShared(
  owner: ResourceOwner,
  failure: "none" | "body" | "setup"
) {
  const dir = await owner.within(
    owner.make("babojubot-shared-run-"),
    folderMakeMs,
    "the shared run folder was not made"
  );
  const stateFile = path.join(dir, "state.json");
  const reportFile = path.join(dir, "report.json");
  // 안쪽 실행이 시한을 넘겨 끝나면 남은 공용 서버는 채널이 끊겨 스스로 정리한다.
  const { code, output } = await runPlaywright(owner, {
    config,
    timeoutMs: runTimeoutMs,
    prefix: "SHARED_SERVER_RUN_",
    env: {
      SHARED_SERVER_RUN_STATE: stateFile,
      SHARED_SERVER_RUN_REPORT: reportFile,
      SHARED_SERVER_RUN_OUTPUT: path.join(dir, "results"),
      ...(failure === "body" && { SHARED_SERVER_RUN_FAIL_BODY: "1" }),
      ...(failure === "setup" && { SHARED_SERVER_RUN_FAIL_SETUP: "1" }),
    },
  });
  const state = existsSync(stateFile)
    ? (JSON.parse(readFileSync(stateFile, "utf8")) as SharedState)
    : undefined;
  return { code, output, state, reportFile };
}

/** 안쪽 실행의 결과별 시험 수(JSON 보고서 `stats`). */
function testCounts(reportFile: string) {
  const { expected, unexpected, flaky, skipped } = readReport(reportFile).stats;
  return { expected, unexpected, flaky, skipped };
}

function expectNothingLeft(state: SharedState | undefined, output: string) {
  expect(state, output).toBeDefined();
  expect(alive(state!.pid), output).toBe(false);
  expect(alive(state!.postgresPid), output).toBe(false);
  expect(existsSync(state!.folder), output).toBe(false);
}

test("the shared server finishes its cleanup when the run passes", async ({
  owner,
}) => {
  const { code, output, state, reportFile } = await runShared(owner, "none");
  expect(code, output).toBe(0);
  expect(testCounts(reportFile), output).toEqual({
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
  const { code, output, state, reportFile } = await runShared(owner, "body");
  expect(code, output).toBe(1);
  expect(output).toContain("body failed on purpose");
  expect(testCounts(reportFile), output).toEqual({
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
  const { code, output, state } = await runShared(owner, "setup");
  expect(code, output).toBe(1);
  expect(output).toContain("setup failed on purpose");
  expectNothingLeft(state, output);
});
