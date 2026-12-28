// Vitest·node:test는 시험이 건너뛰어져도 0으로 끝나므로(Vitest의 passWithNoTests는 시험 파일이 없을 때만 본다) 보고서의 시험마다
// 돌아 통과했는지, 건너뛰었으면 그 시험이 이 시스템에 없는 것을 선언했는지(`@babojubot/process/test-needs`) 판정한다.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  failureMessage,
  hasErrorCode,
  orIfMissing,
} from "@babojubot/contracts";
import {
  skipProblemText,
  skipProblems,
  testSystems,
} from "@babojubot/process/test-needs";
import {
  UnknownSuite,
  judgedMarker,
  suiteFiles,
  suiteNamed,
  unknownSuiteMessage,
} from "./test-suites.ts";
import { afterOutput } from "./exit-after-output.ts";

export const fileListMs = 60_000;
const root = fileURLToPath(new URL("..", import.meta.url));

/** @typedef {{ code: "NO_TEST_FILE_RAN" | "NO_REPORT" | "UNEXPECTED_REPORT", suite: string }} SuiteProblem */

/** @typedef {{ code: "FILE_DID_NOT_RUN" | "UNSELECTED_FILE_RAN", suite: string, file: string }} FileProblem */

/** @typedef {{ code: "TEST_FAILED" | "TEST_TODO" | "PASSED_AFTER_FAILURE", suite: string, file: string, test: string }} TestProblem */

/** @typedef {{ code: "TEST_STATUS_UNKNOWN", suite: string, file: string, test: string, status: unknown }} StatusProblem */

/** @typedef {import("@babojubot/process/test-needs").SkipProblem & { suite: string, file: string, test: string }} SkippedProblem */

/** @typedef {{ code: "PASSED_NO_TEST", suite: string, file: string, os: string, tests: number, statuses: unknown[] }} NoPassProblem */

/**
 * 보고서 판정이 찾은 문제 하나. `suite`는 보고서(스위트) 이름이다.
 * @typedef {SuiteProblem | FileProblem | TestProblem | StatusProblem | SkippedProblem | NoPassProblem} ReportProblem
 */

/** @param {ReportProblem} problem */
export function problemText(problem) {
  const { suite } = problem;
  switch (problem.code) {
    case "FILE_DID_NOT_RUN":
      return `${suite}: ${problem.file} did not run, though the suite selects it (scripts/test-suites.ts)`;
    case "UNSELECTED_FILE_RAN":
      return `${suite}: ran ${problem.file}, which the suite does not select (scripts/test-suites.ts)`;
    case "NO_TEST_FILE_RAN":
      return `${suite}: no test file ran`;
    case "TEST_FAILED":
      return `${suite}: failed: ${problem.file} › ${problem.test}`;
    case "TEST_TODO":
      return `${suite}: unfinished (todo): ${problem.file} › ${problem.test}; write the test out or leave it in an issue`;
    case "PASSED_AFTER_FAILURE":
      return `${suite}: passed only after failing: ${problem.file} › ${problem.test}; find what failed instead of running it again`;
    case "TEST_STATUS_UNKNOWN":
      return `${suite}: unknown status ${String(problem.status)}: ${problem.file} › ${problem.test}`;
    case "SKIP_UNDECLARED":
    case "SKIP_RECORD_INVALID":
    case "SKIP_NOT_ALLOWED":
    case "CASE_UNVERIFIED":
      return `${suite}: ${problem.file} › ${problem.test}: ${skipProblemText(problem)}`;
    case "PASSED_NO_TEST":
      return `${suite}: ${problem.file} passed no test on ${problem.os} (${problem.tests} tests: ${problem.statuses.join(", ") || "none"})`;
    case "NO_REPORT":
      return `${suite}: no test report`;
    case "UNEXPECTED_REPORT":
      return `${suite}: report this job did not expect`;
    default: {
      /** @type {never} */
      const unknown = problem;
      return unknown;
    }
  }
}

/**
 * 검사기가 stderr로 내보내는 문제 글 전체. 줄마다 끝에 줄바꿈이 붙는다.
 * @param {readonly ReportProblem[]} problems
 */
export const renderCheck = (problems) =>
  problems.map((problem) => `${problemText(problem)}\n`).join("");

/** @typedef {{ code: "UNKNOWN_SYSTEM", os: string } | { code: "UNSUPPORTED_PLATFORM", platform: string } | { code: "USAGE" }} PlainRefusal */

/** @typedef {PlainRefusal | { code: "REPORT_UNREADABLE", file: string, cause: unknown }} CheckRefusal */

/** @typedef {CheckRefusal | import("./test-suites.ts").UnknownSuiteDetail} Refusal */

/** @param {Refusal} detail */
function refusalText(detail) {
  switch (detail.code) {
    case "UNKNOWN_SYSTEM":
      return `unknown system "${detail.os}" (one of ${testSystems.join(", ")})`;
    case "UNSUPPORTED_PLATFORM":
      return `unsupported platform "${detail.platform}"`;
    case "USAGE":
      return "usage: BABOJUBOT_TEST_REPORTS=<folder> node scripts/check-test-reports.mjs --expect <suite>[,<suite> ...]";
    case "REPORT_UNREADABLE":
      return `cannot read test report ${detail.file}: ${failureMessage(detail.cause)}`;
    case "UNKNOWN_SUITE":
      return unknownSuiteMessage(detail);
    default: {
      /** @type {never} */
      const unknown = detail;
      return unknown;
    }
  }
}

/**
 * 검사기가 판정 전에 멈출 때 stderr로 내보내는 글 전체.
 * @param {Refusal} detail
 */
export const renderRefused = (detail) => `${refusalText(detail)}\n`;

/** 검사기가 판정하지 않고 멈춘다. 글은 사람에게 보이는 안내이고, 시험은 `detail`로 가린다. */
export class ReportCheckRefused extends Error {
  name = "ReportCheckRefused";
  /** @param {CheckRefusal} detail */
  constructor(detail) {
    super(
      refusalText(detail),
      detail.code === "REPORT_UNREADABLE" ? { cause: detail.cause } : undefined
    );
    this.code = detail.code;
    this.detail = detail;
  }
}

export function systemOf(platform) {
  const os = { linux: "linux", darwin: "macos", win32: "windows" }[platform];
  if (!os)
    throw new ReportCheckRefused({ code: "UNSUPPORTED_PLATFORM", platform });
  return os;
}

const relative = (file) => path.relative(root, file).split(path.sep).join("/");

const statuses = ["passed", "failed", "skipped", "pending", "todo"];
const isSkipped = (t) => t.status === "skipped" || t.status === "pending";

/**
 * @param {import("@babojubot/process/test-needs").TestSystem} os
 * @returns {{ line: string, problems: ReportProblem[] }}
 */
function judgeReport(name, report, os, selected) {
  /** @type {ReportProblem[]} */
  const problems = [];
  const files = (report.testResults ?? []).map((result) => ({
    file: relative(result.name),
    tests: result.assertionResults ?? [],
  }));
  const ran = new Set(files.map((f) => f.file));
  for (const file of selected)
    if (!ran.has(file))
      problems.push({ code: "FILE_DID_NOT_RUN", suite: name, file });
  for (const { file } of files)
    if (!selected.includes(file))
      problems.push({ code: "UNSELECTED_FILE_RAN", suite: name, file });
  const all = files.flatMap((f) => f.tests);
  const count = (status) => all.filter((t) => t.status === status).length;
  const line = `${name}: ${files.length} files, ${all.length} tests, ${count("passed")} passed, ${count("skipped") + count("pending")} skipped, ${count("todo")} todo, ${count("failed")} failed`;
  if (files.length === 0)
    problems.push({ code: "NO_TEST_FILE_RAN", suite: name });
  for (const { file, tests } of files) {
    for (const t of tests) {
      const test = t.fullName ?? t.title;
      if (t.status === "failed")
        problems.push({ code: "TEST_FAILED", suite: name, file, test });
      // 미완성 표시(todo)는 실패해도 통과하거나 돌지 않는다. lint가 시험 코드의 표시를 막고, lint가 보지 못한 모양은 여기서 거부한다.
      else if (t.status === "todo")
        problems.push({ code: "TEST_TODO", suite: name, file, test });
      // Vitest는 재시도(retry)로 통과한 시험도 passed로 적고 앞선 실패만 남긴다.
      else if (t.status === "passed" && t.failureMessages?.length > 0)
        problems.push({
          code: "PASSED_AFTER_FAILURE",
          suite: name,
          file,
          test,
        });
      else if (!statuses.includes(t.status))
        problems.push({
          code: "TEST_STATUS_UNKNOWN",
          suite: name,
          file,
          test,
          status: t.status,
        });
      problems.push(
        ...skipProblems(
          {
            skipped: isSkipped(t),
            record: t.meta?.missingNeed,
            cases: t.meta?.cases,
          },
          os
        ).map((problem) => ({ ...problem, suite: name, file, test }))
      );
    }
    // 모두 건너뛴 파일은 시험마다의 까닭이 판정한다. 시험이 하나도 없는 파일은 아무것도 말하지 않는다.
    if (
      !tests.some((t) => t.status === "passed") &&
      (tests.length === 0 || !tests.every(isSkipped))
    )
      problems.push({
        code: "PASSED_NO_TEST",
        suite: name,
        file,
        os,
        tests: tests.length,
        statuses: [...new Set(tests.map((t) => t.status))],
      });
  }
  return { line, problems };
}

/**
 * @param {Map<string, any>} reports
 * @param {{ os: string, expected: string[], files: string[] }} options
 */
export function judgeReports(reports, { os, expected, files }) {
  const system = testSystems.find((each) => each === os);
  if (system === undefined)
    throw new ReportCheckRefused({ code: "UNKNOWN_SYSTEM", os });
  const lines = [];
  /** @type {ReportProblem[]} */
  const problems = [];
  for (const name of expected)
    if (!reports.has(name)) problems.push({ code: "NO_REPORT", suite: name });
  for (const [name, report] of reports) {
    if (!expected.includes(name)) {
      problems.push({ code: "UNEXPECTED_REPORT", suite: name });
      continue;
    }
    const judged = judgeReport(
      name,
      report,
      system,
      suiteFiles(suiteNamed(name), files)
    );
    lines.push(judged.line);
    problems.push(...judged.problems);
  }
  return { lines, problems };
}

function check() {
  const [flag, list] = process.argv.slice(2);
  const expected = (list ?? "").split(",").filter(Boolean);
  const folder = process.env.BABOJUBOT_TEST_REPORTS;
  if (flag !== "--expect" || expected.length === 0 || !folder)
    throw new ReportCheckRefused({ code: "USAGE" });
  // 모르는 묶음 이름은 판정할 정의가 없다. 보고서를 읽기 전에 거부한다.
  for (const name of expected) suiteNamed(name);
  const reports = new Map();
  // 폴더가 없으면 어느 묶음도 보고서를 남기지 않은 것이다. 그때는 예상한 묶음마다 보고서가 없다고 알린다.
  // 보고서 줄은 묶음 이름 차례로 낸다. 폴더를 읽는 차례는 Node가 정하지 않는다.
  const entries = orIfMissing(
    () => readdirSync(folder).sort(),
    hasErrorCode("ENOENT"),
    []
  );
  for (const entry of entries.filter((e) => e.endsWith(".json"))) {
    const file = path.join(folder, entry);
    try {
      reports.set(
        entry.slice(0, -".json".length),
        JSON.parse(readFileSync(file, "utf8"))
      );
    } catch (cause) {
      throw new ReportCheckRefused({ code: "REPORT_UNREADABLE", file, cause });
    }
  }
  // 기대하는 시험 파일은 실행과 따로 저장소의 파일 목록에서 정한다(추적한 파일과 무시하지 않은 새 파일).
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: root,
      encoding: "utf8",
      timeout: fileListMs,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
    }
  )
    .split("\0")
    .filter(Boolean);
  const { lines, problems } = judgeReports(reports, {
    os: systemOf(process.platform),
    expected,
    files,
  });
  for (const line of lines) console.log(line);
  process.stderr.write(renderCheck(problems));
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    path.join(folder, judgedMarker),
    `judged ${expected.join(",")}\n`
  );
  process.exitCode = problems.length === 0 ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    check();
  } catch (error) {
    if (
      !(error instanceof ReportCheckRefused) &&
      !(error instanceof UnknownSuite)
    )
      throw error;
    process.stderr.write(renderRefused(error.detail));
    process.exit(await afterOutput(1));
  }
}
