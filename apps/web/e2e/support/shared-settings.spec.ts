import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type APIRequestContext } from "@playwright/test";
import type { JSONReportTestResult } from "@playwright/test/reporter";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { entryState } from "@babojubot/process/test-support";
import { test } from "./owner.ts";
import { resultsOf, runPlaywright } from "./playwright-run.ts";
import type { Entry } from "./shared-settings-run/fixture.ts";
import { readSettings } from "./shared-settings.ts";

// fixture 정리는 테스트가 끝난 뒤에 돌므로, `sharedSettings`를 쓰는 테스트 하나를 안쪽 Playwright 실행(shared-settings-run/)으로 띄우고 바깥 테스트가 결과·기록과 정리 뒤 설정을 본다.
// 안쪽 실행은 이 E2E의 화면·API 서버를 같이 쓰고, 바깥 E2E는 테스트 하나씩 돌므로(playwright.config.ts `workers`) 그동안 전역 설정이 바뀌지 않는다.

const config = fileURLToPath(
  new URL("./shared-settings-run/playwright.config.ts", import.meta.url)
);

async function runCheck(owner: TieredOwner, file: string, baseURL: string) {
  const logIn = (dir: string) => path.join(dir, "log.jsonl");
  const { code, output, folder, report } = await runPlaywright(owner, {
    config,
    prefix: "SHARED_SETTINGS_RUN_",
    args: [file],
    env: (dir) => ({
      SHARED_SETTINGS_RUN_URL: baseURL,
      SHARED_SETTINGS_RUN_LOG: logIn(dir),
    }),
  });
  const logFile = logIn(folder);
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

/** 기록 가운데 안쪽 시험이 일부러 낸 실패(fixture.ts). */
const failuresIn = (log: Entry[]) =>
  log.filter(({ step }) => step === "failed on purpose");

/** 안쪽 시험의 회차(본문 뒤의 정리)가 낸 실패의 식별 값(owner.ts의 `test-round` 기록). */
const cleanupFailures = ({ annotations }: JSONReportTestResult) =>
  annotations
    .filter(({ type }) => type === "test-round")
    .flatMap(
      ({ description }) =>
        (JSON.parse(description!) as { failures: string[] }).failures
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
  expect(cleanupFailures(result), output).toEqual([]);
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
  // 정리는 응답을 놓기 하나의 상한 안에서만 기다리고 그 사실 하나로 실패한다. 뒤의 되돌리기는 모두 한다.
  expect(result.errors, output).toHaveLength(1);
  expect(cleanupFailures(result), output).toEqual([
    "SettingsWriteFailure.NO_ANSWER",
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
  ]);
  expect(cleanupFailures(result), output).toEqual([
    "IntendedCheckFailure.PUT_REFUSED",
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

for (const [when, file] of [
  ["after the test body", "late-page-write.check.ts"],
  ["after the whole restore", "write-after-cleanup.check.ts"],
] as const)
  test(`a settings change the page sends ${when} is refused, so it cannot undo the restore`, async ({
    request,
    baseURL,
    owner,
  }) => {
    const before = await readSettings(request);
    const { code, output, result, log } = await runCheck(owner, file, baseURL!);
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
