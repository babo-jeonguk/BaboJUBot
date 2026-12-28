// 내장 DB를 싣는 라이브러리가 실패 코드를 0으로 덮어쓰면 패키지 안의 테스트는 그 실패를 스스로 숨기므로,
// 실패한 테스트가 실패 코드로 끝나는지 밖에서 실제 vitest로 본다.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { failureCode, hasErrorCode, orIfMissing } from "@babojubot/contracts";
import { afterOutput } from "@babojubot/process/after-output";
import { removeFolderWithin } from "@babojubot/process/test-cleanup";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.join(root, "scripts/fixtures/test-exit-code");
const failingTest = [
  "run",
  "--dir",
  fixtures,
  "--globals",
  "--reporter=default",
  `--reporter=${path.join(fixtures, "run-record.ts")}`,
];
const withConfig = (name) => ["run", "--config", path.join(fixtures, name)];
// 일부러 실패시키는 실행은 CI의 시험 묶음이 아니다. 보고 폴더(BABOJUBOT_TEST_REPORTS)를 물려주면 같은 설정을 쓰는 이 실행이
// 그 패키지의 시험 보고서(db·server)를 덮어 scripts/check-test-reports.mjs가 이 실패를 묶음의 결과로 읽는다. 보고서 필수 표시
// (BABOJUBOT_REQUIRE_TEST_REPORTS)도 물려주지 않는다: 묶음 판정 밖의 이 실행은 보고서를 남기지 않고 실패 종료 코드만 본다.
const {
  BABOJUBOT_TEST_REPORTS: _reports,
  BABOJUBOT_REQUIRE_TEST_REPORTS: _required,
  ...inherited
} = process.env;
const failedTest = {
  event: "ended",
  passed: 0,
  failures: ["INTENDED_TEST_FAILURE"],
};
/** `expected`는 보고기(fixtures/test-exit-code/run-record.ts)가 남기는 사건 전부다. */
const cases = [
  {
    name: "실패한 DB 테스트",
    workspace: "packages/db",
    args: failingTest,
    expected: [failedTest],
  },
  {
    name: "실패한 서버 테스트",
    workspace: "apps/server",
    args: failingTest,
    expected: [failedTest],
  },
  {
    name: "겹친 실패",
    workspace: "packages/db",
    args: withConfig("overlapping.config.ts"),
    expected: [
      {
        event: "ended",
        passed: 0,
        failures: [
          "INTENDED_TEST_FAILURE",
          "INTENDED_SUITE_FAILURE",
          "INTENDED_FILE_FAILURE",
          "INTENDED_UNHANDLED_FAILURE",
        ],
      },
    ],
  },
  {
    name: "시험용 DB 시작 실패",
    workspace: "packages/db",
    args: withConfig("broken-setup.config.mjs"),
    expected: [
      { event: "setup-failed", code: "INTENDED_SETUP_FAILURE" },
      { event: "ended", passed: 0, failures: [] },
    ],
  },
  {
    name: "닫기 시한 초과",
    workspace: "packages/db",
    args: withConfig("left-open.config.ts"),
    expected: [
      { event: "ended", passed: 1, failures: [] },
      { event: "close-timed-out" },
    ],
  },
];

const records = mkdtempSync(path.join(os.tmpdir(), "babojubot-exit-code-"));
/** @param {string} file */
const recorded = (file) =>
  orIfMissing(() => readFileSync(file, "utf8"), hasErrorCode("ENOENT"), "")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

let failed = false;
for (const [index, { name, workspace, args, expected }] of cases.entries()) {
  const file = path.join(records, `${index}.jsonl`);
  const cwd = path.join(root, workspace);
  const { status, signal, error, stdout, stderr } = spawnSync(
    process.execPath,
    [path.join(cwd, "node_modules/vitest/vitest.mjs"), ...args],
    {
      cwd,
      encoding: "utf8",
      timeout: 300_000,
      killSignal: "SIGKILL",
      env: { ...inherited, TEST_RUN_RECORD: file },
    }
  );
  const seen = recorded(file);
  // 일부러 낸 실패로 끝났을 때만 성공이다. 다른 이유로 끝난 실행은 이 검사를 증명하지 못한다.
  if (!error && !signal && status && isDeepStrictEqual(seen, expected)) {
    console.log(`확인: ${name} → 종료 코드 ${status}`);
    continue;
  }
  failed = true;
  console.error(
    `실패: ${name}. 실패 코드와 ${JSON.stringify(expected)}가 함께 나와야 합니다. 종료 코드 ${status}, 신호 ${signal}, 오류 ${error && failureCode(error)}, 기록 ${JSON.stringify(seen)}\n${stdout}\n${stderr}`
  );
}
await removeFolderWithin(records, { retries: 5 });
if (failed) process.exit(await afterOutput(1));
console.log(
  `시험 실패가 실패 종료로 이어지는 것을 ${cases.length}가지로 확인했습니다.`
);
