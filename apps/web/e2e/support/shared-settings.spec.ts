import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type APIRequestContext } from "@playwright/test";
import type {
  JSONReport,
  JSONReportSuite,
  JSONReportTestResult,
} from "@playwright/test/reporter";
import {
  folderMakeMs,
  type ResourceOwner,
} from "@babojubot/process/test-cleanup";
import { outerMarginMs } from "@babojubot/process/test-support";
import { test } from "./owner.ts";
import { sharedFakeProviders } from "../global-setup.ts";
import {
  playwrightStartMs,
  runPlaywright,
  runToEndStopMs,
} from "./playwright-run.ts";
import type { Entry } from "./shared-settings-run/fixture.ts";
import {
  checkTimeoutMs,
  lateSaveFixtureMs,
} from "./shared-settings-run/limits.ts";
import { cleanupMs, readSettings, settleMs } from "./shared-settings.ts";

// `sharedSettings` fixture(shared-settings.ts)는 테스트가 전역 설정을 바꾸고 화면의 저장을 붙잡은 채 끝나거나 실패해도,
// 보낸 저장이 끝나기를 기다린 뒤 시작 전 값으로 되돌린다. fixture 정리는 테스트가 끝난 뒤에 돌므로, 그 fixture를 쓰는 테스트 하나를
// 안쪽 Playwright 실행(shared-settings-run/)으로 띄우고 바깥 테스트가 그 실행의 결과·기록과 정리 뒤 설정을 본다. 안쪽 실행은 이
// E2E의 화면·API 서버를 같이 쓴다. 바깥 E2E는 한 번에 테스트 하나만 돌므로(playwright.config.ts `workers`) 그동안 다른 테스트가
// 전역 설정을 바꾸지 않는다.

/**
 * 안쪽 실행 하나의 시한: Playwright·브라우저 시작, 시한 없는 fixture가 시험 시한 밖에서 쓰는 몫(전역 설정 fixture의 시작 값 읽기
 * `settleMs`와 정리 `cleanupMs`, 공용 서버의 연결 수만큼 되돌림; 가장 긴 check fixture `lateSaveFixtureMs`), 안쪽 시험 하나
 * (`checkTimeoutMs`), 여유.
 */
const runTimeoutMs =
  playwrightStartMs +
  settleMs +
  checkTimeoutMs +
  cleanupMs(sharedFakeProviders) +
  lateSaveFixtureMs +
  outerMarginMs;
// 바깥 시한은 본문이 앞뒤로 설정을 읽는 두 번(`readSettings`, 각 `settleMs`), 보고 폴더 만들기와 안쪽 실행의 최악의 길(시한 + 끈 뒤
// 종료·출력 닫힘 확인 둘, 각 `runToEndStopMs`)에 여유를 더한다. 그 길에서도 runPlaywright가 모은 원인이 바깥 시한보다 먼저 보고된다.
// 안쪽 실행과 폴더의 정리는 시험의 소유자(시한 없는 fixture)가 한다.
test.describe.configure({
  timeout:
    2 * settleMs +
    folderMakeMs +
    runTimeoutMs +
    2 * runToEndStopMs +
    outerMarginMs,
});

const config = fileURLToPath(
  new URL("./shared-settings-run/playwright.config.ts", import.meta.url)
);

/** 안쪽 실행의 테스트 결과(JSON 보고서)를 모두 편다. */
function resultsOf(suites: JSONReportSuite[] | undefined): {
  title: string;
  results: JSONReportTestResult[];
}[] {
  return (suites ?? []).flatMap((suite) => [
    ...suite.specs.flatMap((spec) =>
      spec.tests.map((t) => ({ title: spec.title, results: t.results }))
    ),
    ...resultsOf(suite.suites),
  ]);
}

/**
 * `file`(shared-settings-run/의 `*.check.ts`)의 테스트 하나를 안쪽 실행으로 돌린다. 보고·기록 폴더와 안쪽 실행은 시험의 소유자
 * (`owner`, 시한 없는 fixture)가 얻는다: 시험이 끝나면(단언이 실패하거나 본문이 시한을 넘겨도) 안쪽 실행의 끝을 확인한 뒤 폴더를 지운다.
 */
async function runCheck(owner: ResourceOwner, file: string, baseURL: string) {
  const dir = await owner.within(
    owner.make("babojubot-settings-run-"),
    folderMakeMs,
    "the inner run folder was not made"
  );
  const reportFile = path.join(dir, "report.json");
  const logFile = path.join(dir, "log.jsonl");
  const { code, output } = await runPlaywright(owner, {
    config,
    timeoutMs: runTimeoutMs,
    prefix: "SHARED_SETTINGS_RUN_",
    args: [file],
    env: {
      SHARED_SETTINGS_RUN_URL: baseURL,
      SHARED_SETTINGS_RUN_REPORT: reportFile,
      SHARED_SETTINGS_RUN_LOG: logFile,
      SHARED_SETTINGS_RUN_OUTPUT: path.join(dir, "results"),
    },
  });
  expect(existsSync(reportFile), output).toBe(true);
  const report = JSON.parse(readFileSync(reportFile, "utf8")) as JSONReport;
  expect(report.errors, output).toEqual([]);
  const tests = resultsOf(report.suites);
  // 안쪽 실행은 다시 시도하지 않으므로 테스트 하나에 결과 하나다.
  expect(
    tests.map((t) => t.results.length),
    output
  ).toEqual([1]);
  const log = existsSync(logFile)
    ? readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Entry)
    : [];
  return { code, output, result: tests[0]!.results[0]!, log };
}

/** 안쪽 실행이 끝난 뒤 서버의 전역 설정이 안쪽 실행 전 값과 같다. */
async function expectSettingsAsBefore(
  request: APIRequestContext,
  before: Awaited<ReturnType<typeof readSettings>>,
  output: string
) {
  expect(await readSettings(request), output).toEqual(before);
}

test("a test that ends while a settings save is held cleans up and hands back the settings it started with", async ({
  request,
  baseURL,
  owner,
}) => {
  const before = await readSettings(request);
  const { code, output, result } = await runCheck(
    owner,
    "ends-mid-save.check.ts",
    baseURL!
  );
  // fixture 정리가 실패하면 그 실패가 이 테스트의 오류로 남는다.
  expect(result.errors, output).toEqual([]);
  expect(result.status, output).toBe("passed");
  expect(code, output).toBe(0);
  await expectSettingsAsBefore(request, before, output);
});

test("a test that fails while a settings save is held keeps only its own failure and hands back the settings it started with", async ({
  request,
  baseURL,
  owner,
}) => {
  const before = await readSettings(request);
  const { code, output, result } = await runCheck(
    owner,
    "fails-mid-save.check.ts",
    baseURL!
  );
  // 실패는 본문 끝의 의도된 오류 하나다. 설정 변경이 앞서 실패했거나 fixture 정리가 실패하면 다른 오류가 남는다.
  expect(
    result.errors.map((e) => e.message?.split("\n")[0]),
    output
  ).toEqual(["Error: mid-save body failed on purpose"]);
  expect(result.status, output).toBe("failed");
  expect(code, output).toBe(1);
  await expectSettingsAsBefore(request, before, output);
});

test("a test that ends while a released settings save is still on its way restores after that save", async ({
  request,
  baseURL,
  owner,
}) => {
  const before = await readSettings(request);
  // 늦은 저장은 압축 기준을 600000으로 바꾼다. 시작 값이 이미 그 값이면 늦은 저장이 되돌린 값을 덮어도 알 수 없다.
  expect(before.compaction).toBeDefined();
  expect(before.compaction!.thresholdTokens).not.toBe(600000);
  const { code, output, result, log } = await runCheck(
    owner,
    "late-save.check.ts",
    baseURL!
  );
  expect(result.errors, output).toEqual([]);
  expect(result.status, output).toBe("passed");
  expect(code, output).toBe(0);
  // 늦은 저장이 서버에 받아들여진 뒤에 fixture가 되돌리기 시작했다. 거절된 저장은 아무것도 바꾸지 않아 되돌린 값과 비교해도 드러나지 않는다.
  expect(log.slice(0, 2), output).toEqual([
    { step: "late write answered", status: 200, thresholdTokens: 600000 },
    { step: "api put", path: "/api/providers/defaults" },
  ]);
  await expectSettingsAsBefore(request, before, output);
});

test("a test whose sent settings save never gets a reply fails its cleanup in time and still hands back the settings", async ({
  request,
  baseURL,
  owner,
}) => {
  const before = await readSettings(request);
  const { code, output, result, log } = await runCheck(
    owner,
    "stuck-save.check.ts",
    baseURL!
  );
  // 정리는 응답을 시한(10초) 안에서만 기다리고 그 사실 하나로 실패한다. 응답을 다시 기다려 멈추면 안쪽 시한(60초)에 걸려 다른 오류가 된다.
  // 러너 보고에는 실패의 종류와 문구를 이은 첫 줄 말고 가릴 값이 없어 그 줄을 본다(첫 머리는 시한 실패의 종류 이름).
  expect(
    result.errors.map((e) => e.message?.split("\n")[0]),
    output
  ).toEqual([
    "TimeoutFailure: the settings changes this test sent did not end within 10000 ms",
  ]);
  expect(result.status, output).toBe("failed");
  expect(code, output).toBe(1);
  // 실패한 뒤에도 되돌리기를 했다.
  expect(log, output).toContainEqual({
    step: "api put",
    path: "/api/providers/defaults",
  });
  await expectSettingsAsBefore(request, before, output);
});

test("a test whose defaults cannot be restored still restores the other settings and reports that failure", async ({
  request,
  baseURL,
  owner,
}) => {
  const before = await readSettings(request);
  const { code, output, result, log } = await runCheck(
    owner,
    "restore-fails.check.ts",
    baseURL!
  );
  // 정리의 실패는 되돌리지 못한 기본값 하나다. 격리 실행과 상한은 그 뒤에도 되돌렸다.
  expect(
    result.errors.map((e) => e.message?.split("\n")[0]),
    output
  ).toEqual(["Error: /api/providers/defaults PUT을 일부러 실패시켰다"]);
  expect(result.status, output).toBe("failed");
  expect(code, output).toBe(1);
  expect(log, output).toEqual(
    expect.arrayContaining([
      { step: "api put", path: "/api/providers/defaults" },
      { step: "api put", path: "/api/providers/isolation" },
      { step: "api put", path: "/api/providers/fake/limit" },
    ])
  );
  await expectSettingsAsBefore(request, before, output);
});

test("a settings change the page sends after the test body is refused, so it cannot undo the restore", async ({
  request,
  baseURL,
  owner,
}) => {
  const before = await readSettings(request);
  const { code, output, result, log } = await runCheck(
    owner,
    "late-page-write.check.ts",
    baseURL!
  );
  expect(result.errors, output).toEqual([]);
  expect(result.status, output).toBe("passed");
  expect(code, output).toBe(0);
  // 정리가 끊은 요청은 Chromium에서 net::ERR_FAILED로 실패한다(route.abort의 기본 오류). 서버에 닿았다면 응답 상태가 남는다.
  expect(log, output).toContainEqual({
    step: "late page write",
    outcome: "net::ERR_FAILED",
  });
  await expectSettingsAsBefore(request, before, output);
});
