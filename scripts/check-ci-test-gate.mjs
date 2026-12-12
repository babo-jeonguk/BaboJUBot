// Windows 개발 환경은 Node·Git만 약속하므로 workflow가 Bash를 요구하지 않게 판정을 Node로 한 번만 구현한다.
import { judgeFailures } from "./ci-job-failures.mjs";

// 이름은 workflow job의 name(GitHub가 보여 주는 이름)과 같아야 한다(scripts/ci-test-gate.test.mjs).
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
const fileSuites = [
  ["files / linux", process.env.FILES_LINUX_RESULT],
  ["files / windows", process.env.FILES_WINDOWS_RESULT],
  ["files / macos", process.env.FILES_MACOS_RESULT],
];

// 빠진 환경 변수 값은 빈 문자열처럼 다뤄 모두 거부한다.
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
const { ok, report, annotations } = await judgeFailures(failures, notes, {
  apiUrl: process.env.GITHUB_API_URL,
  repository: process.env.GITHUB_REPOSITORY,
  runId: process.env.GITHUB_RUN_ID,
  runAttempt: process.env.GITHUB_RUN_ATTEMPT,
  token: process.env.GITHUB_TOKEN,
  summary: process.env.GITHUB_STEP_SUMMARY,
});
console.log(report);
for (const each of annotations) console.log(each);
process.exitCode = ok ? 0 : 1;
