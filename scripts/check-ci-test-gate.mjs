// Windows 개발 환경은 Node·Git만 약속하므로 workflow가 Bash를 요구하지 않게 판정을 Node로 한 번만 구현한다.
import { gateLog, gateOutput, judgeFailures } from "./ci-job-failures.mjs";

/** @typedef {import("./ci-job-failures.mjs").Failure} Failure */
/** @typedef {import("./ci-job-failures.mjs").GateNote} GateNote */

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

/**
 * 빠진 환경 변수 값은 빈 문자열처럼 다뤄 모두 거부한다. `pass`는 모든 job이 기대대로 끝났을 때만 있다.
 * @returns {{ failures: Failure[], notes: GateNote[], pass?: { code: string, files: string } }}
 */
function decide() {
  /** @type {Failure[]} */
  const failures = [];
  /** @type {GateNote[]} */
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
    notes.push({ code: "CODE_OUTPUT_UNKNOWN", value: code ?? "" });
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
    notes.push({
      code: "FILES_OUTPUT_UNKNOWN",
      value: files ?? "",
      codeValue: code,
    });
    return verdict();
  }
  failures.push(
    ...mismatched(fileSuites, files === "true" ? "success" : "skipped")
  );
  if (failures.length > 0) return verdict();
  return { ...verdict(), pass: { code, files } };
}

const decision = decide();
process.stderr.write(gateLog(decision.failures, decision.notes));
const judged = await judgeFailures(decision.failures, decision.notes, {
  apiUrl: process.env.GITHUB_API_URL,
  repository: process.env.GITHUB_REPOSITORY,
  runId: process.env.GITHUB_RUN_ID,
  runAttempt: process.env.GITHUB_RUN_ATTEMPT,
  token: process.env.GITHUB_TOKEN,
  summary: process.env.GITHUB_STEP_SUMMARY,
});
process.stdout.write(gateOutput(decision.pass, judged));
process.exitCode = judged.ok ? 0 : 1;
