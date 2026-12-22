import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type APIRequestContext } from "@playwright/test";
import {
  folderMakeMs,
  type ResourceOwner,
} from "@babojubot/process/test-cleanup";
import { entryState, outerMarginMs } from "@babojubot/process/test-support";
import { test } from "./owner.ts";
import { sharedFakeProviders } from "../global-setup.ts";
import {
  playwrightStartMs,
  readReport,
  resultsOf,
  runPlaywright,
  runToEndStopMs,
} from "./playwright-run.ts";
import type { Entry } from "./shared-settings-run/fixture.ts";
import {
  checkTimeoutMs,
  lateSaveFixtureMs,
} from "./shared-settings-run/limits.ts";
import { cleanupMs, readSettings, settleMs } from "./shared-settings.ts";

// fixture 정리는 테스트가 끝난 뒤에 돌므로, `sharedSettings`를 쓰는 테스트 하나를 안쪽 Playwright 실행(shared-settings-run/)으로 띄우고 바깥 테스트가 결과·기록과 정리 뒤 설정을 본다.
// 안쪽 실행은 이 E2E의 화면·API 서버를 같이 쓰고, 바깥 E2E는 테스트 하나씩 돌므로(playwright.config.ts `workers`) 그동안 전역 설정이 바뀌지 않는다.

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
  expect(entryState(reportFile), output).toBe("present");
  const report = readReport(reportFile);
  expect(report.errors, output).toEqual([]);
  const tests = resultsOf(report.suites);
  // 안쪽 실행은 다시 시도하지 않으므로 테스트 하나에 결과 하나다.
  expect(
    tests.map((t) => t.results.length),
    output
  ).toEqual([1]);
  const log =
    entryState(logFile) === "present"
      ? readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Entry)
      : [];
  return { code, output, result: tests[0]!.results[0]!, log };
}

/** 기록 가운데 실패: 안쪽 시험이 일부러 낸 실패와 전역 설정 fixture가 낸 실패(fixture.ts). */
const failuresIn = (log: Entry[]) =>
  log.filter(
    (entry) =>
      entry.step === "failed on purpose" ||
      entry.step === "settings fixture failed"
  );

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
  const { code, output, result, log } = await runCheck(
    owner,
    "fails-mid-save.check.ts",
    baseURL!
  );
  // 러너가 알린 오류는 하나이고, 기록된 실패는 본문이 일부러 낸 것 하나다(설정 변경이 앞서 실패하거나 fixture 정리가 실패하지 않았다).
  expect(result.errors, output).toHaveLength(1);
  expect(failuresIn(log), output).toEqual([
    { step: "failed on purpose", detail: { code: "MID_SAVE_BODY" } },
  ]);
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
  // 거절된 저장은 아무것도 바꾸지 않아 되돌린 값과 비교해도 드러나지 않으므로, 늦은 저장이 받아들여진 뒤에 되돌리기 시작했는지 기록으로 본다.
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
  expect(result.errors, output).toHaveLength(1);
  expect(failuresIn(log), output).toEqual([
    {
      step: "settings fixture failed",
      failure: {
        kind: "TimeoutFailure",
        what: "the settings changes this test sent did not end",
        ms: settleMs,
      },
    },
  ]);
  expect(result.status, output).toBe("failed");
  expect(code, output).toBe(1);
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
  // 되돌리기 PUT이 일부러 실패했고, 정리는 그 실패 하나로 끝났다.
  const refused = { code: "PUT_REFUSED", path: "/api/providers/defaults" };
  expect(result.errors, output).toHaveLength(1);
  expect(failuresIn(log), output).toEqual([
    { step: "failed on purpose", detail: refused },
    {
      step: "settings fixture failed",
      failure: { kind: "IntendedCheckFailure", detail: refused },
    },
  ]);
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
