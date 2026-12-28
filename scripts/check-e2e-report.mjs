// Playwright 종료 코드만으로는 테스트가 하나도 돌지 않음, 예상 밖 건너뜀, test.fail로 감춘 실패, spec이 통째로 빠짐을 알 수 없다.
import { globSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { failureMessage } from "@babojubot/contracts";
import {
  readSkipText,
  skipProblemText,
  skipProblems,
} from "@babojubot/process/test-needs";
import { codeFormats } from "./test-files.mjs";
import { afterOutput } from "@babojubot/process/after-output";
import { textField } from "../.agents/scripts/json-field.ts";

/** CI는 Linux job과 Windows shard job에서 E2E를 돈다. */
const systems = ["linux", "windows"];

const e2eFolder = fileURLToPath(new URL("../apps/web/e2e/", import.meta.url));

// 실행해야 하는 spec. playwright.config.ts의 testDir `e2e`에서 Playwright 기본 testMatch(`**/*.@(spec|test).?(c|m)[jt]s?(x)`)가
// 모으는 파일과 같은 범위를 codeFormats로 고른다.
export function expectedSpecs() {
  return globSync(`**/*.{spec,test}.${codeFormats}`, { cwd: e2eFolder })
    .map((file) => file.replaceAll("\\", "/"))
    .sort();
}

/** 보고서의 파일 경로(testDir 기준, Windows는 `\\`일 수 있음)를 `/`로 맞춘다. */
const normalized = (file) => (file ?? "").replaceAll("\\", "/");

/** 실패 예정(test.fail) 시험은 실패해도 결과 상태가 expected라서 기대 상태와 주석을 함께 본다. */
const passed = (t) =>
  t.status === "expected" &&
  t.expectedStatus === "passed" &&
  !t.annotationTypes.includes("fail");

function collect(suites, out = []) {
  for (const suite of suites ?? []) {
    for (const spec of suite.specs ?? [])
      for (const test of spec.tests ?? []) {
        const annotations = test.annotations ?? [];
        out.push({
          file: normalized(spec.file ?? suite.file),
          title: spec.title,
          status: test.status,
          expectedStatus: test.expectedStatus,
          annotationTypes: annotations.map((a) => a.type),
          skipReasons: annotations
            .filter((a) => a.type === "skip")
            .map((a) => a.description ?? ""),
          results: test.results ?? [],
        });
      }
    collect(suite.suites, out);
  }
  return out;
}

function specKeys(suites, out = new Set()) {
  for (const suite of suites ?? []) {
    for (const spec of suite.specs ?? [])
      out.add(
        `${normalized(spec.file ?? suite.file)}:${spec.line}:${spec.column} › ${spec.title}`
      );
    specKeys(suite.suites, out);
  }
  return out;
}

/** @typedef {{ code: "RUN_ERROR", error: unknown }} E2eRunError */

/** @typedef {{ code: "SHARD_SPLIT_MISMATCH", shards: unknown[] }} E2eSplitMismatch */

/** @typedef {{ code: "SHARD_PASSED_NO_TEST", index: number }} E2ePassedNoTest */

/** @typedef {{ code: "SHARD_OVERLAP", key: string }} E2eOverlap */

/** @typedef {{ code: "NO_TEST_RAN" }} E2eNoTestRan */

/** @typedef {{ code: "TEST_FAILED", file: string, title: string }} E2eTestFailed */

/** @typedef {{ code: "TEST_FLAKY", file: string, title: string }} E2eTestFlaky */

/**
 * 실행이 끊길 때 돌던 시험. `ranMs`는 정리까지 든 시간이라 본문이 멈췄는지 전체가 느렸는지는 사람이 견준다.
 * @typedef {{ code: "TEST_INTERRUPTED", file: string, title: string, ranMs: unknown }} E2eTestInterrupted
 */

/** @typedef {{ code: "TESTS_NOT_STARTED", count: number }} E2eTestsNotStarted */

/** @typedef {{ code: "UNEXPECTED_SKIP", file: string, title: string, os: string, reasons: string[] }} E2eUnexpectedSkip */

/** @typedef {import("@babojubot/process/test-needs").SkipProblem & { file: string, title: string }} E2eSkipProblem */

/** @typedef {{ code: "STATUS_UNKNOWN", file: string, title: string, status: unknown }} E2eStatusUnknown */

/** @typedef {{ code: "EXPECTED_STATUS", file: string, title: string, expectedStatus: string, testFail: boolean }} E2eExpectedStatus */

/** @typedef {{ code: "SPEC_DID_NOT_RUN", spec: string }} E2eSpecDidNotRun */

/** @typedef {{ code: "SPEC_PASSED_NO_TEST", spec: string }} E2eSpecPassedNoTest */

/** @typedef {{ code: "SPEC_OUTSIDE", file: string }} E2eSpecOutside */

/** @typedef {E2eRunError | E2eSplitMismatch | E2ePassedNoTest | E2eOverlap | E2eNoTestRan | E2eTestFailed | E2eTestFlaky | E2eTestInterrupted | E2eTestsNotStarted | E2eUnexpectedSkip | E2eSkipProblem | E2eStatusUnknown | E2eExpectedStatus | E2eSpecDidNotRun | E2eSpecPassedNoTest | E2eSpecOutside} E2eProblem */

/** @param {E2eProblem} problem */
function problemText(problem) {
  switch (problem.code) {
    case "RUN_ERROR": {
      const message =
        textField(problem.error, "message") ?? JSON.stringify(problem.error);
      return `run error: ${message}`;
    }
    case "SHARD_SPLIT_MISMATCH":
      return `run error: shard reports are not shards 1-${problem.shards.length} of one split: ${JSON.stringify(problem.shards)}`;
    case "SHARD_PASSED_NO_TEST":
      return `run error: shard report ${problem.index} passed no test`;
    case "SHARD_OVERLAP":
      return `run error: shard reports overlap: ${problem.key}`;
    case "NO_TEST_RAN":
      return "no E2E test ran";
    case "TEST_FAILED":
      return `failed: ${problem.file} › ${problem.title}`;
    case "TEST_FLAKY":
      return `flaky: ${problem.file} › ${problem.title}`;
    case "TEST_INTERRUPTED":
      return `interrupted: ${problem.file} › ${problem.title} (had run for ${String(problem.ranMs)} ms, cleanup included, when the run was cut)`;
    case "TESTS_NOT_STARTED":
      return `not started before the run ended: ${problem.count} tests`;
    case "UNEXPECTED_SKIP":
      return `unexpected skip on ${problem.os}: ${problem.file} › ${problem.title} (${problem.reasons.join("; ") || "no reason"})`;
    case "SKIP_UNDECLARED":
    case "SKIP_RECORD_INVALID":
    case "SKIP_NOT_ALLOWED":
    case "CASE_UNVERIFIED":
      return `${problem.file} › ${problem.title}: ${skipProblemText(problem)}`;
    case "STATUS_UNKNOWN":
      return `unknown status ${String(problem.status)}: ${problem.file} › ${problem.title}`;
    case "EXPECTED_STATUS":
      return `expected status "${problem.expectedStatus}"${problem.testFail ? " (test.fail)" : ""} instead of "passed": ${problem.file} › ${problem.title}`;
    case "SPEC_DID_NOT_RUN":
      return `expected spec did not run: ${problem.spec}`;
    case "SPEC_PASSED_NO_TEST":
      return `expected spec passed no test: ${problem.spec}`;
    case "SPEC_OUTSIDE":
      return `spec outside the E2E folder's specs: ${problem.file}`;
    default: {
      /** @type {never} */
      const unknown = problem;
      return unknown;
    }
  }
}

/**
 * 검사기가 stderr로 내보내는 문제 글 전체.
 * @param {readonly E2eProblem[]} problems
 */
export const renderCheck = (problems) =>
  problems.map((problem) => `${problemText(problem)}\n`).join("");

/** @typedef {{ code: "UNKNOWN_SYSTEM", os: string } | { code: "USAGE" } | { code: "REPORT_UNREADABLE", file: string, cause: unknown }} E2eRefusal */

/** @param {E2eRefusal} detail */
function refusalText(detail) {
  switch (detail.code) {
    case "UNKNOWN_SYSTEM":
      return `unknown system "${detail.os}" (one of ${systems.join(", ")})`;
    case "USAGE":
      return `usage: node scripts/check-e2e-report.mjs --os <${systems.join("|")}> <report.json> [<report.json> ...]`;
    case "REPORT_UNREADABLE":
      return `cannot read E2E report ${detail.file}: ${failureMessage(detail.cause)}`;
    default: {
      /** @type {never} */
      const unknown = detail;
      return unknown;
    }
  }
}

/**
 * 검사기가 판정 전에 멈출 때 stderr로 내보내는 글 전체.
 * @param {E2eRefusal} detail
 */
export const renderRefused = (detail) => `${refusalText(detail)}\n`;

/** 검사기가 판정 전에 멈추는 까닭. 글은 이 검사기의 시스템 목록·사용법으로 만든다. */
export class E2eReportRefused extends Error {
  name = "E2eReportRefused";
  /** @param {E2eRefusal} detail */
  constructor(detail) {
    super(
      refusalText(detail),
      detail.code === "REPORT_UNREADABLE" ? { cause: detail.cause } : undefined
    );
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 실행이 끊기거나 멈춰 시작하지 못한 시험: 돌 것으로 남았는데 결과가 하나도 없다. */
const notStarted = (t) =>
  t.status === "skipped" &&
  t.expectedStatus !== "skipped" &&
  t.results.length === 0;

/** 건너뛴 시험의 까닭(주석 `skip`)마다의 문제. @returns {E2eProblem[]} */
function skipProblemsOf(t, os) {
  const { file, title } = t;
  const cut = t.results.find((each) => each.status === "interrupted");
  if (cut !== undefined)
    return [{ code: "TEST_INTERRUPTED", file, title, ranMs: cut.duration }];
  // 시작하지 못한 시험은 `judge`가 수로 센다.
  if (notStarted(t)) return [];
  // 돌 것으로 남은 채 끝난 시험은 고른 건너뜀이 아니다.
  if (t.expectedStatus !== "skipped")
    return [
      { code: "UNEXPECTED_SKIP", file, title, os, reasons: t.skipReasons },
    ];
  const reasons = t.skipReasons.length === 0 ? [undefined] : t.skipReasons;
  return reasons
    .flatMap((reason) =>
      skipProblems({ skipped: true, record: readSkipText(reason) }, os)
    )
    .map((problem) => ({ ...problem, file, title }));
}

/** @returns {E2eProblem[]} */
function problemsOf(t, os) {
  const { file, title } = t;
  if (t.status === "unexpected") return [{ code: "TEST_FAILED", file, title }];
  if (t.status === "flaky") return [{ code: "TEST_FLAKY", file, title }];
  if (t.status === "skipped") return skipProblemsOf(t, os);
  if (t.status !== "expected")
    return [{ code: "STATUS_UNKNOWN", file, title, status: t.status }];
  if (t.expectedStatus !== "passed" || t.annotationTypes.includes("fail"))
    return [
      {
        code: "EXPECTED_STATUS",
        file,
        title,
        expectedStatus: t.expectedStatus,
        testFail: t.annotationTypes.includes("fail"),
      },
    ];
  return [];
}

export function judge(report, { os, specs }) {
  if (!systems.includes(os))
    throw new E2eReportRefused({ code: "UNKNOWN_SYSTEM", os });
  const tests = collect(report.suites);
  const count = (status) => tests.filter((t) => t.status === status).length;
  const summary = {
    total: tests.length,
    passed: tests.filter(passed).length,
    failed: count("unexpected"),
    flaky: count("flaky"),
    skipped: count("skipped"),
  };
  /** @type {E2eProblem[]} */
  const problems = [];
  for (const error of report.errors ?? [])
    problems.push({ code: "RUN_ERROR", error });
  problems.push(...(report.problems ?? []));
  if (tests.length === 0) problems.push({ code: "NO_TEST_RAN" });
  for (const t of tests) problems.push(...problemsOf(t, os));
  const unstarted = tests.filter(notStarted).length;
  if (unstarted > 0)
    problems.push({ code: "TESTS_NOT_STARTED", count: unstarted });
  for (const spec of specs) {
    const own = tests.filter((t) => t.file === spec);
    if (!own.some(passed))
      problems.push(
        own.length === 0
          ? { code: "SPEC_DID_NOT_RUN", spec }
          : { code: "SPEC_PASSED_NO_TEST", spec }
      );
  }
  for (const file of new Set(tests.map((t) => t.file)))
    if (!specs.includes(file)) problems.push({ code: "SPEC_OUTSIDE", file });
  const skips = tests
    .filter((t) => t.status === "skipped")
    .map((t) => `${t.file} › ${t.title}: ${t.skipReasons.join("; ")}`);
  return { summary, skips, problems };
}

/**
 * shard 번호·겹친 spec·통과 없는 shard를 실행 오류로 본다: 같은 보고서를 두 번 넘기거나 두 job이 같은 절반을 돌면
 * 나머지 절반이 빠지고, 선언한 건너뜀만 있는 shard는 아무것도 확인하지 않았다.
 */
export function combine(reports) {
  const errors = reports.flatMap((report) => report.errors ?? []);
  /** @type {E2eProblem[]} */
  const problems = [];
  if (reports.length > 1) {
    const shards = reports.map((report) => report.config?.shard);
    const numbers = new Set(shards.map((shard) => shard?.current));
    if (
      shards.some((shard) => shard?.total !== reports.length) ||
      numbers.size !== reports.length ||
      [...numbers].some((n) => !(n >= 1 && n <= reports.length))
    )
      problems.push({ code: "SHARD_SPLIT_MISMATCH", shards });
    reports.forEach((report, index) => {
      if (!collect(report.suites).some(passed))
        problems.push({ code: "SHARD_PASSED_NO_TEST", index: index + 1 });
    });
    const seen = new Set();
    const duplicated = new Set();
    for (const report of reports)
      for (const key of specKeys(report.suites))
        if (seen.has(key)) duplicated.add(key);
        else seen.add(key);
    for (const key of duplicated) problems.push({ code: "SHARD_OVERLAP", key });
  }
  return {
    suites: reports.flatMap((report) => report.suites ?? []),
    errors,
    problems,
  };
}

function check() {
  const [flag, os, ...files] = process.argv.slice(2);
  if (
    flag !== "--os" ||
    os === undefined ||
    !systems.includes(os) ||
    files.length === 0
  )
    throw new E2eReportRefused({ code: "USAGE" });
  const reports = [];
  for (const file of files) {
    try {
      reports.push(JSON.parse(readFileSync(file, "utf8")));
    } catch (cause) {
      throw new E2eReportRefused({
        code: "REPORT_UNREADABLE",
        file,
        cause,
      });
    }
  }
  const { summary, skips, problems } = judge(combine(reports), {
    os,
    specs: expectedSpecs(),
  });
  console.log(
    `E2E on ${os}: ${summary.total} tests, ${summary.passed} passed, ${summary.failed} failed, ${summary.flaky} flaky, ${summary.skipped} skipped`
  );
  for (const skip of skips) console.log(`skipped: ${skip}`);
  process.stderr.write(renderCheck(problems));
  process.exitCode = problems.length === 0 ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    check();
  } catch (error) {
    if (!(error instanceof E2eReportRefused)) throw error;
    process.stderr.write(renderRefused(error.detail));
    process.exit(await afterOutput(1));
  }
}
