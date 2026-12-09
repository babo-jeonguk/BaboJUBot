// `ci / test` 집계 job의 판정을 shell 없이 Node로 한 번만 구현한다. Windows 개발 환경은 Node·Git만 약속하므로
// workflow가 Bash를 요구하지 않게 한다. 입력 환경 변수와 판정 규칙은 기존 집계 job과 같다.
// 실패하면 job마다 실패 이유(시험 실패·실행 컴퓨터 미배정·취소·알 수 없음)를 로그와 job summary에 표로 남긴다(#218).
// 통과·실패는 아래 decide()가 정한다. 예외는 하나다: 직전 시도와 이번 시도 모두 실행 컴퓨터를 받지 못한 macOS job은 실패에서 빼고
// 미검증으로 표와 경고 주석에 남긴다(#321, judgeFailures). 분류 조회가 실패하거나 그 밖의 실패가 있으면 그대로 실패다.
import { appendFileSync } from "node:fs";
import { judgeFailures } from "./ci-job-failures.mjs";

// [job 이름(GitHub가 보여 주는 name), 결과 환경 변수]. 이름은 workflow와 같아야 한다(scripts/ci-test-gate.test.mjs).
const suites = [
  ["tests / unit", process.env.UNIT_RESULT],
  ["tests / runtime", process.env.RUNTIME_RESULT],
  ["tests / db", process.env.DB_RESULT],
  ["tests / server", process.env.SERVER_RESULT],
  ["tests / opencode", process.env.OPENCODE_RESULT],
  ["tests / opencode newest", process.env.OPENCODE_NEWEST_RESULT],
  ["runtime on macos-latest", process.env.MACOS_RESULT],
  ["runtime on windows-latest", process.env.WINDOWS_RESULT],
  ["e2e on windows-latest (1/2)", process.env.E2E_WINDOWS_1_RESULT],
  ["e2e on windows-latest (2/2)", process.env.E2E_WINDOWS_2_RESULT],
  ["e2e on windows-latest", process.env.E2E_WINDOWS_RESULT],
];
// 파일 시스템별 전체 검증. 파일 읽기 경계에 닿는 변경(changes의 files 출력)에서만 돌고, 그때는 셋 모두 성공해야 한다.
const fileSuites = [
  ["files / linux", process.env.FILES_LINUX_RESULT],
  ["files / windows", process.env.FILES_WINDOWS_RESULT],
  ["files / macos", process.env.FILES_MACOS_RESULT],
];

// 기대와 다른 job을 모두 모은다. job이 아닌 이유(알 수 없는 changes 출력)는 notes에 남는다. 빠진 값은 빈 문자열처럼 다뤄 모두
// 거부한다. 둘 다 비어 있을 때만 통과다(judgeFailures). 통과할 때의 안내는 여기서 남긴다.
function decide() {
  const failures = [];
  const notes = [];
  const verdict = () => ({ failures, notes });
  const changes = process.env.CHANGES_RESULT;
  if (changes !== "success") {
    failures.push({
      name: "changes",
      result: changes ?? "",
      expected: "success",
    });
    return verdict();
  }
  const code = process.env.CODE;
  let expected;
  if (code === "false") {
    expected = "skipped";
  } else if (code === "true") {
    expected = "success";
  } else {
    notes.push(`unknown changes output: '${code ?? ""}'`);
    return verdict();
  }
  const mismatched = (list, want) =>
    list
      .filter(([, result]) => result !== want)
      .map(([name, result]) => ({
        name,
        result: result ?? "",
        expected: want,
      }));
  failures.push(...mismatched(suites, expected));
  const files = process.env.FILES;
  if (
    (files !== "true" && files !== "false") ||
    (code === "false" && files === "true")
  ) {
    notes.push(`unknown files output: '${files ?? ""}' (code '${code}')`);
    return verdict();
  }
  failures.push(
    ...mismatched(fileSuites, files === "true" ? "success" : "skipped")
  );
  if (failures.length > 0) return verdict();
  if (expected === "skipped") {
    console.log("Markdown-only change; tests skipped.");
  } else {
    console.log(
      files === "true"
        ? "All test suites and file-system verifications passed."
        : "All test suites passed; file-system verification not affected."
    );
  }
  return verdict();
}

const { failures, notes } = decide();
for (const each of failures)
  console.error(
    `${each.name} did not finish as ${each.expected}: '${each.result}'`
  );
for (const note of notes) console.error(note);
// 분류 조회는 실패한 경우에만 한다. 조회가 실패한 job은 "알 수 없음"이고 판정은 실패다.
const { ok, report, warnings } = await judgeFailures(failures, notes, {
  apiUrl: process.env.GITHUB_API_URL,
  repository: process.env.GITHUB_REPOSITORY,
  runId: process.env.GITHUB_RUN_ID,
  runAttempt: process.env.GITHUB_RUN_ATTEMPT,
  token: process.env.GITHUB_TOKEN,
});
console.log(report);
for (const warning of warnings) console.log(warning);
if (process.env.GITHUB_STEP_SUMMARY) {
  try {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  } catch (error) {
    console.error(`job summary not written: ${error}`);
  }
}
process.exitCode = ok ? 0 : 1;
