// 내장 DB를 싣는 라이브러리가 실패 코드를 0으로 덮어쓰면 패키지 안의 테스트는 그 실패를 스스로 숨기므로,
// 실패한 테스트가 실패 코드로 끝나는지 밖에서 실제 vitest로 본다.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { removeFolderWithin } from "@babojubot/process/test-cleanup";
import { afterOutput } from "./exit-after-output.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.join(root, "scripts/fixtures/test-exit-code");
const failingTest = ["run", "--dir", fixtures, "--globals"];
const brokenSetup = [
  "run",
  "--config",
  path.join(fixtures, "broken-setup.config.mjs"),
];
// 일부러 실패시키는 실행은 CI의 시험 묶음이 아니다. 보고 폴더(BABOJUBOT_TEST_REPORTS)를 물려주면 같은 설정을 쓰는 이 실행이
// 그 패키지의 시험 보고서(db·server)를 덮어 scripts/check-test-reports.mjs가 이 실패를 묶음의 결과로 읽는다. 보고서 필수 표시
// (BABOJUBOT_REQUIRE_TEST_REPORTS)도 물려주지 않는다: 묶음 판정 밖의 이 실행은 보고서를 남기지 않고 실패 종료 코드만 본다.
const {
  BABOJUBOT_TEST_REPORTS: _reports,
  BABOJUBOT_REQUIRE_TEST_REPORTS: _required,
  ...inherited
} = process.env;
const cases = [
  {
    name: "실패한 DB 테스트",
    workspace: "packages/db",
    args: failingTest,
    expected: /Tests\s+1 failed \(1\)/,
  },
  {
    name: "실패한 서버 테스트",
    workspace: "apps/server",
    args: failingTest,
    expected: /Tests\s+1 failed \(1\)/,
  },
  {
    name: "시험용 DB 시작 실패",
    workspace: "packages/db",
    args: brokenSetup,
    expected: /test database failed to start/,
  },
];

let failed = false;
for (const { name, workspace, args, expected } of cases) {
  const cwd = path.join(root, workspace);
  const { status, signal, error, stdout, stderr } = spawnSync(
    process.execPath,
    [path.join(cwd, "node_modules/vitest/vitest.mjs"), ...args],
    {
      cwd,
      encoding: "utf8",
      timeout: 300_000,
      killSignal: "SIGKILL",
      env: { ...inherited, NO_COLOR: "1", FORCE_COLOR: "0" },
    }
  );
  const output = `${stdout}\n${stderr}`;
  // 일부러 낸 실패로 끝났을 때만 성공이다. 다른 이유로 끝난 실행은 이 검사를 증명하지 못한다.
  if (!error && !signal && status && expected.test(output)) {
    console.log(`확인: ${name} → 종료 코드 ${status}`);
    continue;
  }
  failed = true;
  console.error(
    `실패: ${name}. 실패 코드와 ${expected}가 함께 나와야 합니다. 종료 코드 ${status}, 신호 ${signal}, 오류 ${error?.message}\n${output}`
  );
}
// 대역 factory가 정적 import 이름을 바로 읽으면 vitest는 그 자리에서 실패시킨다(멈추지 않는다). scripts/mock-loads.ts가 정적 import
// 이름을 고리로 세지 않는 근거라 실제 vitest로 고정한다. 같은 가져오기의 대조 시험이 통과해야 그 실패가 경로·설정 탓이 아님을 보인다.
const staticRead = {
  name: "정적 import 이름을 바로 읽는 대역",
  workspace: "packages/contracts",
  config: path.join(
    root,
    "scripts/fixtures/mock-static-read/static-read.config.ts"
  ),
};
/** 그 폴더의 시험 파일 하나를 vitest로 돌려 종료와 JSON 보고를 돌려준다. 보고는 실행마다 새 임시 폴더에 쓰고 지운다. */
async function runStaticRead(file) {
  const cwd = path.join(root, staticRead.workspace);
  const folder = mkdtempSync(path.join(tmpdir(), "mock-static-read-"));
  const report = path.join(folder, "report.json");
  try {
    const run = spawnSync(
      process.execPath,
      [
        path.join(cwd, "node_modules/vitest/vitest.mjs"),
        "run",
        "--config",
        staticRead.config,
        "--reporter=json",
        `--outputFile.json=${report}`,
        file,
      ],
      {
        cwd,
        encoding: "utf8",
        timeout: 300_000,
        killSignal: "SIGKILL",
        env: { ...inherited, NO_COLOR: "1", FORCE_COLOR: "0" },
      }
    );
    // vitest가 보고를 쓰기 전에 끝났으면 보고를 읽지 못한 것도 이 장면의 실패로, 그 원인과 출력을 함께 알린다.
    /** @type {unknown} */
    let judged;
    /** @type {unknown} */
    let unread;
    if (!run.error && !run.signal)
      try {
        judged = JSON.parse(readFileSync(report, "utf8"));
      } catch (cause) {
        unread = cause;
      }
    return { ...run, judged, unread };
  } finally {
    await removeFolderWithin(folder);
  }
}
/** JSON 보고의 셈 하나. 없거나 수가 아니면 없음. */
const countOf = (judged, key) =>
  typeof judged === "object" &&
  judged !== null &&
  Object.hasOwn(judged, key) &&
  typeof judged[key] === "number"
    ? judged[key]
    : undefined;
{
  const reading = await runStaticRead("static-read.test.ts");
  const control = await runStaticRead("control.test.ts");
  // 대역을 읽는 쪽은 시험 하나도 돌지 못하고 그 파일만 실패해야 하고, 대조는 시험 하나가 통과해야 한다.
  const endedAtMock =
    reading.status !== 0 &&
    countOf(reading.judged, "numTotalTests") === 0 &&
    countOf(reading.judged, "numFailedTestSuites") === 1;
  const controlPassed =
    control.status === 0 &&
    countOf(control.judged, "numPassedTests") === 1 &&
    countOf(control.judged, "numFailedTests") === 0 &&
    countOf(control.judged, "numFailedTestSuites") === 0;
  if (endedAtMock && controlPassed)
    console.log(
      `확인: ${staticRead.name} → 종료 코드 ${reading.status}, 대조는 통과`
    );
  else {
    failed = true;
    for (const { what, run } of [
      { what: "대역을 읽는 시험", run: reading },
      { what: "대조 시험", run: control },
    ])
      console.error(
        `실패: ${staticRead.name}(${what}). 대역을 읽는 시험은 시험 없이 그 파일만 실패하고 대조는 통과해야 합니다. 종료 코드 ${run.status}, 신호 ${run.signal}, 오류 ${run.error?.message}, 보고 읽기 실패 ${run.unread === undefined ? "없음" : String(run.unread)}\n${run.stdout}\n${run.stderr}`
      );
  }
}
if (failed) process.exit(await afterOutput(1));
console.log(
  `시험 실패가 실패 종료로 이어지는 것을 ${cases.length + 1}가지로 확인했습니다.`
);
