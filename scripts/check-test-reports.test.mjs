import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import "@babojubot/process/launcher-setup-node";
import { ownedTest } from "@babojubot/process/owned-test";
import { ownedTreeRun } from "@babojubot/process/test-cleanup";
import { missingOn, testSystem } from "@babojubot/process/test-needs";
import { entryState, stageTierMs } from "@babojubot/process/test-support";
import {
  ReportCheckRefused,
  judgeReports,
  renderCheck,
  renderRefused,
  systemOf,
} from "./check-test-reports.mjs";
import {
  UnknownSuite,
  isTestInput,
  judgedMarker,
  renderRefusal,
  suiteFiles,
  suiteNamed,
  testSuites,
} from "./test-suites.ts";
import { renderUsage } from "./run-node-tests.mjs";
import { codeFormatPattern } from "./test-files.mjs";
const root = fileURLToPath(new URL("..", import.meta.url));
const at = (file) => path.join(root, file);

/** @typedef {{ status: string, failureMessages?: string[], meta?: { missingNeed?: unknown, cases?: unknown } }} Row */

/** @param {Record<string, (string | Row)[]>} files */
function report(files) {
  return {
    testResults: Object.entries(files).map(([file, rows]) => ({
      name: at(file),
      assertionResults: rows.map((row, i) => ({
        title: `case ${i}`,
        fullName: `group case ${i}`,
        ...(typeof row === "string" ? { status: row } : row),
      })),
    })),
  };
}
/** @param {unknown} missingNeed @returns {Row} */
const skippedFor = (missingNeed) => ({
  status: "skipped",
  meta: { missingNeed },
});
/** @param {string} outcome @returns {Row} */
const skippedCase = (outcome) => ({
  status: "skipped",
  meta: { cases: [{ id: "C17", outcome, detail: "FAT" }] },
});
const jobOnLinux = { need: "windows-job", system: "linux" };
const repositoryFiles = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  {
    cwd: root,
    encoding: "utf8",
    timeout: stageTierMs.step,
    killSignal: "SIGKILL",
  }
)
  .split("\0")
  .filter(Boolean);
const reportsOf = (entries) => new Map(Object.entries(entries));
/** 보고서들에 든 시험 파일을 이 표본의 저장소 파일 목록으로 써서, 묶음 정의가 고르는 파일이 모두 돈 경우로 만든다. */
const filesIn = (entries) =>
  Object.values(entries).flatMap((entry) =>
    entry.testResults.map((result) =>
      path.relative(root, result.name).split(path.sep).join("/")
    )
  );

test("accepts a skip that names what its system lacks, beside passes and in a file with nothing else", () => {
  const entries = {
    server: report({
      "apps/server/test/a.test.ts": ["passed", skippedFor(jobOnLinux)],
      "apps/server/test/b.test.ts": [
        skippedFor({ need: "curl", system: "linux", detail: "ENOENT" }),
        skippedCase("n/a"),
      ],
    }),
  };
  assert.deepEqual(
    judgeReports(reportsOf(entries), {
      os: "linux",
      expected: ["server"],
      files: filesIn(entries),
    }),
    {
      lines: [
        "server: 2 files, 4 tests, 1 passed, 3 skipped, 0 todo, 0 failed",
      ],
      problems: [],
    }
  );
});

// 미완성으로 표시한 시험(node:test·Vitest의 todo)은 실패해도 실행이 통과하거나 돌지 않는다. lint가 보지 못하는 모양(계산한 이름 등)으로
// 남은 것은 보고서의 todo로 여기서 거부한다.
test("rejects a todo test even beside passing ones", () => {
  const entries = {
    server: report({ "apps/server/test/a.test.ts": ["passed", "todo"] }),
  };
  assert.deepEqual(
    judgeReports(reportsOf(entries), {
      os: "linux",
      expected: ["server"],
      files: filesIn(entries),
    }),
    {
      lines: [
        "server: 1 files, 2 tests, 1 passed, 0 skipped, 1 todo, 0 failed",
      ],
      problems: [
        {
          code: "TEST_TODO",
          suite: "server",
          file: "apps/server/test/a.test.ts",
          test: "group case 1",
        },
      ],
    }
  );
});

test("every test file in the repository is selected by a suite or is a test input", () => {
  const testFile = new RegExp(`\\.(?:test|spec)\\.${codeFormatPattern}$`);
  const tests = repositoryFiles.filter((file) => testFile.test(file));
  assert.ok(tests.length > 100, `${tests.length} test files`);
  const selected = new Set(
    testSuites.flatMap((suite) => suiteFiles(suite, repositoryFiles))
  );
  assert.deepEqual(
    tests.filter((file) => !selected.has(file) && !isTestInput(file)),
    []
  );
  // 시험 입력은 묶음으로 돌리면 일부러 실패하므로 묶음이 고르지 않는다.
  assert.deepEqual(
    [...selected].filter((file) => isTestInput(file)),
    []
  );
});

test("names each suite once and lists node:test files that exist", () => {
  const names = testSuites.map((suite) => suite.name);
  assert.deepEqual(names, [...new Set(names)]);
  const present = new Set(repositoryFiles);
  for (const suite of testSuites)
    switch (suite.runner) {
      case "node":
        assert.ok(suite.files.length > 0, suite.name);
        assert.deepEqual(
          suite.files.filter((file) => !present.has(file)),
          [],
          suite.name
        );
        break;
      case "vitest":
      case "playwright":
        assert.ok(
          suiteFiles(suite, repositoryFiles).length > 0,
          `${suite.name} selects no test file`
        );
        break;
    }
});

const a = "apps/server/test/a.test.ts";
const b = "apps/server/test/b.test.ts";
/**
 * @type {{ name: string, entries: Record<string, ReturnType<typeof report>>, os?: string, expected?: string[],
 *   lines: string[], problems: import("./check-test-reports.mjs").ReportProblem[] }[]}
 */
const rejected = [
  {
    name: "one undeclared skip beside many passes",
    entries: {
      server: report({
        [a]: [...Array.from({ length: 99 }, () => "passed"), "skipped"],
      }),
    },
    lines: [
      "server: 1 files, 100 tests, 99 passed, 1 skipped, 0 todo, 0 failed",
    ],
    problems: [
      {
        code: "SKIP_UNDECLARED",
        suite: "server",
        file: a,
        test: "group case 99",
      },
    ],
  },
  {
    name: "a file whose only test was left pending",
    entries: { server: report({ [a]: ["pending"] }) },
    lines: ["server: 1 files, 1 tests, 0 passed, 1 skipped, 0 todo, 0 failed"],
    problems: [
      {
        code: "SKIP_UNDECLARED",
        suite: "server",
        file: a,
        test: "group case 0",
      },
    ],
  },
  {
    name: "a skip for something this system has, or measured on another system",
    entries: {
      server: report({
        [a]: [
          "passed",
          skippedFor({ need: "fifo", system: "linux" }),
          skippedFor({ need: "fifo", system: "windows" }),
        ],
      }),
    },
    lines: ["server: 1 files, 3 tests, 1 passed, 2 skipped, 0 todo, 0 failed"],
    problems: [
      {
        code: "SKIP_NOT_ALLOWED",
        record: { need: "fifo", system: "linux" },
        suite: "server",
        file: a,
        test: "group case 1",
      },
      {
        code: "SKIP_NOT_ALLOWED",
        record: { need: "fifo", system: "windows" },
        suite: "server",
        file: a,
        test: "group case 2",
      },
    ],
  },
  {
    name: "a skip record nobody defined, and one on a test that passed",
    entries: {
      server: report({
        [a]: [
          skippedFor("later"),
          { status: "passed", meta: { missingNeed: jobOnLinux } },
        ],
      }),
    },
    lines: ["server: 1 files, 2 tests, 1 passed, 1 skipped, 0 todo, 0 failed"],
    problems: [
      {
        code: "SKIP_RECORD_INVALID",
        record: "later",
        suite: "server",
        file: a,
        test: "group case 0",
      },
      {
        code: "SKIP_RECORD_INVALID",
        record: jobOnLinux,
        suite: "server",
        file: a,
        test: "group case 1",
      },
    ],
  },
  // 환경별 결과표를 만들지 않는 보통 job도 준비하지 못한 사례를 통과로 세지 않는다.
  {
    name: "a file boundary case that could not be prepared",
    entries: { server: report({ [a]: ["passed", skippedCase("unverified")] }) },
    lines: ["server: 1 files, 2 tests, 1 passed, 1 skipped, 0 todo, 0 failed"],
    problems: [
      {
        code: "SKIP_UNDECLARED",
        suite: "server",
        file: a,
        test: "group case 1",
      },
      {
        code: "CASE_UNVERIFIED",
        id: "C17",
        detail: "FAT",
        suite: "server",
        file: a,
        test: "group case 1",
      },
    ],
  },
  {
    name: "a test file with only todo tests",
    entries: { server: report({ [a]: ["todo"] }) },
    lines: ["server: 1 files, 1 tests, 0 passed, 0 skipped, 1 todo, 0 failed"],
    problems: [
      { code: "TEST_TODO", suite: "server", file: a, test: "group case 0" },
      {
        code: "PASSED_NO_TEST",
        suite: "server",
        file: a,
        os: "linux",
        tests: 1,
        statuses: ["todo"],
      },
    ],
  },
  {
    name: "a test file with no test",
    entries: { server: report({ [a]: ["passed"], [b]: [] }) },
    lines: ["server: 2 files, 1 tests, 1 passed, 0 skipped, 0 todo, 0 failed"],
    problems: [
      {
        code: "PASSED_NO_TEST",
        suite: "server",
        file: b,
        os: "linux",
        tests: 0,
        statuses: [],
      },
    ],
  },
  {
    name: "a report with no test file",
    entries: { server: report({}) },
    lines: ["server: 0 files, 0 tests, 0 passed, 0 skipped, 0 todo, 0 failed"],
    problems: [{ code: "NO_TEST_FILE_RAN", suite: "server" }],
  },
  {
    name: "a failed test",
    entries: { server: report({ [a]: ["passed", "failed"] }) },
    lines: ["server: 1 files, 2 tests, 1 passed, 0 skipped, 0 todo, 1 failed"],
    problems: [
      { code: "TEST_FAILED", suite: "server", file: a, test: "group case 1" },
    ],
  },
  {
    name: "a test that passed after failing (Vitest's retry)",
    entries: {
      server: report({
        [a]: [
          { status: "passed", failureMessages: [] },
          { status: "passed", failureMessages: ["AssertionError"] },
        ],
      }),
    },
    lines: ["server: 1 files, 2 tests, 2 passed, 0 skipped, 0 todo, 0 failed"],
    problems: [
      {
        code: "PASSED_AFTER_FAILURE",
        suite: "server",
        file: a,
        test: "group case 1",
      },
    ],
  },
  {
    name: "an unknown status",
    entries: { server: report({ [a]: ["passed", "disabled"] }) },
    lines: ["server: 1 files, 2 tests, 1 passed, 0 skipped, 0 todo, 0 failed"],
    problems: [
      {
        code: "TEST_STATUS_UNKNOWN",
        suite: "server",
        file: a,
        test: "group case 1",
        status: "disabled",
      },
    ],
  },
  {
    name: "a missing report",
    entries: { server: report({ [a]: ["passed"] }) },
    expected: ["server", "server-files"],
    lines: ["server: 1 files, 1 tests, 1 passed, 0 skipped, 0 todo, 0 failed"],
    problems: [{ code: "NO_REPORT", suite: "server-files" }],
  },
  {
    name: "a report nobody expected",
    entries: {
      server: report({ [a]: ["passed"] }),
      web: report({ "apps/web/src/a.test.ts": ["passed"] }),
    },
    expected: ["server"],
    lines: ["server: 1 files, 1 tests, 1 passed, 0 skipped, 0 todo, 0 failed"],
    problems: [{ code: "UNEXPECTED_REPORT", suite: "web" }],
  },
];
for (const {
  name,
  entries,
  os = "linux",
  expected,
  lines,
  problems,
} of rejected) {
  test(`rejects ${name}`, () => {
    assert.deepEqual(
      judgeReports(reportsOf(entries), {
        os,
        expected: expected === undefined ? Object.keys(entries) : expected,
        files: filesIn(entries),
      }),
      { lines, problems }
    );
  });
}

test("rejects a suite whose report misses a test file the suite selects", () => {
  const files = [
    "packages/contracts/src/a.test.ts",
    "packages/contracts/src/b.test.ts",
    "packages/contracts/src/helper.ts",
  ];
  assert.deepEqual(
    judgeReports(
      reportsOf({
        contracts: report({ "packages/contracts/src/a.test.ts": ["passed"] }),
      }),
      { os: "linux", expected: ["contracts"], files }
    ),
    {
      lines: [
        "contracts: 1 files, 1 tests, 1 passed, 0 skipped, 0 todo, 0 failed",
      ],
      problems: [
        {
          code: "FILE_DID_NOT_RUN",
          suite: "contracts",
          file: "packages/contracts/src/b.test.ts",
        },
      ],
    }
  );
});

test("rejects a report that ran a test file its suite does not select", () => {
  const alone = "packages/process/src/lease-hidden.alone.test.ts";
  const files = ["packages/process/src/a.test.ts", alone];
  assert.deepEqual(
    judgeReports(
      reportsOf({
        process: report({
          "packages/process/src/a.test.ts": ["passed"],
          [alone]: ["passed"],
        }),
      }),
      { os: "linux", expected: ["process"], files }
    ),
    {
      lines: [
        "process: 2 files, 2 tests, 2 passed, 0 skipped, 0 todo, 0 failed",
      ],
      problems: [
        { code: "UNSELECTED_FILE_RAN", suite: "process", file: alone },
      ],
    }
  );
});

test("rejects an unknown system and names the system of this computer", () => {
  assert.throws(
    () => judgeReports(reportsOf({}), { os: "aix", expected: [], files: [] }),
    {
      name: "ReportCheckRefused",
      detail: { code: "UNKNOWN_SYSTEM", os: "aix" },
    }
  );
  assert.equal(systemOf("linux"), "linux");
  assert.equal(systemOf("darwin"), "macos");
  assert.equal(systemOf("win32"), "windows");
  assert.throws(() => systemOf("aix"), {
    name: "ReportCheckRefused",
    detail: { code: "UNSUPPORTED_PLATFORM", platform: "aix" },
  });
});

/** @typedef {import("./check-test-reports.mjs").ReportProblem} ReportProblem */
/** @typedef {import("./check-test-reports.mjs").Refusal} Refusal */
/** @type {{ [C in ReportProblem["code"]]: { problem: ReportProblem & { code: C }, text: string } }} */
const problemLines = {
  FILE_DID_NOT_RUN: {
    problem: { code: "FILE_DID_NOT_RUN", suite: "server", file: a },
    text: "server: apps/server/test/a.test.ts did not run, though the suite selects it (scripts/test-suites.ts)",
  },
  UNSELECTED_FILE_RAN: {
    problem: { code: "UNSELECTED_FILE_RAN", suite: "server", file: a },
    text: "server: ran apps/server/test/a.test.ts, which the suite does not select (scripts/test-suites.ts)",
  },
  NO_TEST_FILE_RAN: {
    problem: { code: "NO_TEST_FILE_RAN", suite: "server" },
    text: "server: no test file ran",
  },
  TEST_FAILED: {
    problem: {
      code: "TEST_FAILED",
      suite: "server",
      file: a,
      test: "group case",
    },
    text: "server: failed: apps/server/test/a.test.ts › group case",
  },
  TEST_TODO: {
    problem: {
      code: "TEST_TODO",
      suite: "server",
      file: a,
      test: "group case",
    },
    text: "server: unfinished (todo): apps/server/test/a.test.ts › group case; write the test out or leave it in an issue",
  },
  PASSED_AFTER_FAILURE: {
    problem: {
      code: "PASSED_AFTER_FAILURE",
      suite: "server",
      file: a,
      test: "group case",
    },
    text: "server: passed only after failing: apps/server/test/a.test.ts › group case; find what failed instead of running it again",
  },
  TEST_STATUS_UNKNOWN: {
    problem: {
      code: "TEST_STATUS_UNKNOWN",
      suite: "server",
      file: a,
      test: "group case",
      status: "disabled",
    },
    text: "server: unknown status disabled: apps/server/test/a.test.ts › group case",
  },
  SKIP_UNDECLARED: {
    problem: {
      code: "SKIP_UNDECLARED",
      suite: "server",
      file: a,
      test: "group case",
    },
    text: "server: apps/server/test/a.test.ts › group case: skipped without declaring what it needs",
  },
  SKIP_RECORD_INVALID: {
    problem: {
      code: "SKIP_RECORD_INVALID",
      record: { need: "luck" },
      suite: "server",
      file: a,
      test: "group case",
    },
    text: 'server: apps/server/test/a.test.ts › group case: carries a skip record that says nothing: {"need":"luck"}',
  },
  SKIP_NOT_ALLOWED: {
    problem: {
      code: "SKIP_NOT_ALLOWED",
      record: { need: "fifo", system: "linux" },
      suite: "server",
      file: a,
      test: "group case",
    },
    text: "server: apps/server/test/a.test.ts › group case: skipped for want of fifo on linux, which this system does not lack",
  },
  CASE_UNVERIFIED: {
    problem: {
      code: "CASE_UNVERIFIED",
      id: "C17",
      detail: "FAT",
      suite: "server",
      file: a,
      test: "group case",
    },
    text: "server: apps/server/test/a.test.ts › group case: could not check case C17: FAT",
  },
  PASSED_NO_TEST: {
    problem: {
      code: "PASSED_NO_TEST",
      suite: "server",
      file: a,
      os: "linux",
      tests: 2,
      statuses: ["skipped", "todo"],
    },
    text: "server: apps/server/test/a.test.ts passed no test on linux (2 tests: skipped, todo)",
  },
  NO_REPORT: {
    problem: { code: "NO_REPORT", suite: "server" },
    text: "server: no test report",
  },
  UNEXPECTED_REPORT: {
    problem: { code: "UNEXPECTED_REPORT", suite: "server" },
    text: "server: report this job did not expect",
  },
};

test("renders each report problem code as its own stderr line", () => {
  const entries = Object.values(problemLines);
  for (const { problem, text } of entries)
    assert.equal(renderCheck([problem]), `${text}\n`, problem.code);
  const texts = entries.map(({ text }) => text);
  assert.equal(new Set(texts).size, texts.length);
  assert.equal(renderCheck([]), "");
  assert.equal(
    renderCheck([
      problemLines.NO_REPORT.problem,
      problemLines.TEST_FAILED.problem,
    ]),
    `${problemLines.NO_REPORT.text}\n${problemLines.TEST_FAILED.text}\n`
  );
  // 시험이 하나도 없던 파일은 상태 대신 none을 적는다.
  assert.equal(
    renderCheck([
      { ...problemLines.PASSED_NO_TEST.problem, tests: 0, statuses: [] },
    ]),
    "server: apps/server/test/a.test.ts passed no test on linux (0 tests: none)\n"
  );
});

const unreadableCause = new SyntaxError("Unexpected token");

/** @type {{ [C in Refusal["code"]]: { detail: Extract<Refusal, { code: C }>, text: string } }} */
const refusalLines = {
  UNKNOWN_SYSTEM: {
    detail: { code: "UNKNOWN_SYSTEM", os: "aix" },
    text: 'unknown system "aix" (one of linux, macos, windows)',
  },
  UNSUPPORTED_PLATFORM: {
    detail: { code: "UNSUPPORTED_PLATFORM", platform: "aix" },
    text: 'unsupported platform "aix"',
  },
  USAGE: {
    detail: { code: "USAGE" },
    text: "usage: BABOJUBOT_TEST_REPORTS=<folder> node scripts/check-test-reports.mjs --expect <suite>[,<suite> ...]",
  },
  REPORT_UNREADABLE: {
    detail: {
      code: "REPORT_UNREADABLE",
      file: "/reports/core.json",
      cause: unreadableCause,
    },
    text: "cannot read test report /reports/core.json: Unexpected token",
  },
  UNKNOWN_SUITE: {
    detail: { code: "UNKNOWN_SUITE", suite: "aix" },
    text: `unknown test suite "aix" (scripts/test-suites.ts: ${testSuites.map((each) => each.name).join(", ")})`,
  },
};

/** @param {Refusal} detail */
function refusedWith(detail) {
  switch (detail.code) {
    case "UNKNOWN_SYSTEM":
    case "UNSUPPORTED_PLATFORM":
    case "USAGE":
    case "REPORT_UNREADABLE":
      return new ReportCheckRefused(detail);
    case "UNKNOWN_SUITE":
      return new UnknownSuite(detail);
  }
}

test("renders each refusal of the report checker as its stderr text", () => {
  const entries = Object.values(refusalLines);
  for (const { detail, text } of entries) {
    assert.equal(renderRefused(detail), `${text}\n`, detail.code);
    const refused = refusedWith(detail);
    assert.equal(refused.message, text, detail.code);
    assert.equal(refused.code, detail.code);
    assert.deepEqual(refused.detail, detail);
    assert.equal(
      Object.hasOwn(refused, "cause"),
      detail.code === "REPORT_UNREADABLE",
      detail.code
    );
    if (detail.code === "REPORT_UNREADABLE")
      assert.equal(refused.cause, detail.cause);
  }
  const texts = entries.map(({ text }) => text);
  assert.equal(new Set(texts).size, texts.length);
  assert.equal(
    new ReportCheckRefused(refusalLines.USAGE.detail).name,
    "ReportCheckRefused"
  );
  assert.equal(
    new UnknownSuite(refusalLines.UNKNOWN_SUITE.detail).name,
    "UnknownSuite"
  );
  // 원인이 Error가 아닌 값이면 그 값의 글을 싣는다.
  assert.equal(
    renderRefused({
      code: "REPORT_UNREADABLE",
      file: "/reports/core.json",
      cause: "gone",
    }),
    "cannot read test report /reports/core.json: gone\n"
  );
});

const checker = fileURLToPath(
  new URL("./check-test-reports.mjs", import.meta.url)
);
const runner = fileURLToPath(new URL("./run-node-tests.mjs", import.meta.url));
const fixtures = fileURLToPath(
  new URL("./fixtures/test-reports/", import.meta.url)
);

const fullReport = (name, statuses = ["passed"]) =>
  report(
    Object.fromEntries(
      suiteFiles(suiteNamed(name), repositoryFiles).map((file) => [
        file,
        statuses,
      ])
    )
  );

ownedTest(
  "fails the command for a rejected, unreadable or unnamed report, prints the counts and marks the folder judged",
  "process",
  async (owner) => {
    const dir = await owner.within(
      owner.make("test-reports-"),
      "SCRIPT_TEST_FOLDER"
    );
    const runWith = async (reports, ...args) => {
      const result = await ownedTreeRun(
        owner,
        {
          command: [process.execPath, checker],
          args,
          cwd: root,
          env: { ...process.env, BABOJUBOT_TEST_REPORTS: reports },
          limitMs: stageTierMs.step,
        },
        "the test-report checker"
      );
      return { ...result, status: result.code };
    };
    const run = (...args) => runWith(dir, ...args);
    const whole = ({ status, signal, stdout, stderr }) => ({
      status,
      signal,
      stdout,
      stderr,
    });
    const contracts = fullReport("contracts");
    writeFileSync(path.join(dir, "contracts.json"), JSON.stringify(contracts));
    const contractsLine = `contracts: ${contracts.testResults.length} files, ${contracts.testResults.length} tests, ${contracts.testResults.length} passed, 0 skipped, 0 todo, 0 failed\n`;
    const ok = await run("--expect", "contracts");
    assert.deepEqual(whole(ok), {
      status: 0,
      signal: null,
      stdout: contractsLine,
      stderr: "",
    });
    assert.equal(
      readFileSync(path.join(dir, judgedMarker), "utf8"),
      "judged contracts\n"
    );
    const [dropped, ...kept] = contracts.testResults;
    writeFileSync(
      path.join(dir, "contracts.json"),
      JSON.stringify({ testResults: kept })
    );
    const missingFile = await run("--expect", "contracts");
    assert.deepEqual(whole(missingFile), {
      status: 1,
      signal: null,
      stdout: `contracts: ${kept.length} files, ${kept.length} tests, ${kept.length} passed, 0 skipped, 0 todo, 0 failed\n`,
      stderr: renderCheck([
        {
          code: "FILE_DID_NOT_RUN",
          suite: "contracts",
          file: path
            .relative(root, dropped?.name ?? "")
            .split(path.sep)
            .join("/"),
        },
      ]),
    });
    writeFileSync(path.join(dir, "contracts.json"), JSON.stringify(contracts));
    writeFileSync(
      path.join(dir, "core.json"),
      JSON.stringify(fullReport("core", ["skipped"]))
    );
    const coreFiles = suiteFiles(suiteNamed("core"), repositoryFiles);
    assert.ok(coreFiles.length > 0);
    const skippedOnly = await run("--expect", "contracts,core");
    assert.deepEqual(whole(skippedOnly), {
      status: 1,
      signal: null,
      stdout: `${contractsLine}core: ${coreFiles.length} files, ${coreFiles.length} tests, 0 passed, ${coreFiles.length} skipped, 0 todo, 0 failed\n`,
      stderr: renderCheck(
        coreFiles.map((file) => ({
          code: "SKIP_UNDECLARED",
          suite: "core",
          file,
          test: "group case 0",
        }))
      ),
    });
    writeFileSync(path.join(dir, "core.json"), "not json");
    /** 보고서 해석 실패의 글은 Node가 만든다. 같은 입력을 직접 해석해 그 오류를 얻는다. */
    let notJson;
    assert.throws(
      () => JSON.parse("not json"),
      (error) => {
        notJson = error;
        return error instanceof SyntaxError;
      }
    );
    const unreadable = await run("--expect", "contracts,core");
    const usage = await run();
    const unknown = await run("--expect", "contracts,no-such-suite");
    const empty = await runWith(
      path.join(dir, "never-made"),
      "--expect",
      "server,web"
    );
    const noFolder = await runWith("", "--expect", "server");
    assert.deepEqual(
      {
        unreadable: whole(unreadable),
        usage: whole(usage),
        unknown: whole(unknown),
        empty: whole(empty),
        noFolder: whole(noFolder),
      },
      {
        unreadable: {
          status: 1,
          signal: null,
          stdout: "",
          stderr: renderRefused({
            code: "REPORT_UNREADABLE",
            file: path.join(dir, "core.json"),
            cause: notJson,
          }),
        },
        usage: {
          status: 1,
          signal: null,
          stdout: "",
          stderr: renderRefused({ code: "USAGE" }),
        },
        unknown: {
          status: 1,
          signal: null,
          stdout: "",
          stderr: renderRefused({
            code: "UNKNOWN_SUITE",
            suite: "no-such-suite",
          }),
        },
        empty: {
          status: 1,
          signal: null,
          stdout: "",
          stderr: renderCheck([
            { code: "NO_REPORT", suite: "server" },
            { code: "NO_REPORT", suite: "web" },
          ]),
        },
        noFolder: {
          status: 1,
          signal: null,
          stdout: "",
          stderr: renderRefused({ code: "USAGE" }),
        },
      }
    );
  }
);

/**
 * 자식 실행기의 환경. 이 시험을 돌리는 node:test의 자식 표시(NODE_TEST_CONTEXT)를 물려주면 자식이 시험을 돌리지 않는다. CI가 준
 * 보고서 필수 표시(BABOJUBOT_REQUIRE_TEST_REPORTS)도 물려주지 않는다: 그 표시가 있는 장면은 시험이 직접 켠다.
 */
function childEnv(reports) {
  const {
    NODE_TEST_CONTEXT: _context,
    BABOJUBOT_REQUIRE_TEST_REPORTS: _required,
    ...env
  } = process.env;
  return { ...env, BABOJUBOT_TEST_REPORTS: reports };
}

ownedTest(
  "runs node:test files, keeps their exit code and writes a report the checker reads",
  "process",
  async (owner) => {
    const dir = await owner.within(
      owner.make("test-reports-"),
      "SCRIPT_TEST_FOLDER"
    );
    // node:test의 run은 부모의 실행 인수(`-e` 등)를 시험 파일 프로세스에 물려주므로, 코드 글이 아니라 파일로 실행기를 부른다.
    const driver = path.join(dir, "driver.mjs");
    writeFileSync(
      driver,
      `import { runNodeTests } from ${JSON.stringify(pathToFileURL(runner).href)};\nawait runNodeTests({ name: process.argv[2], files: process.argv.slice(3), context: undefined, part: false });\n`
    );
    const runIn = async (env, name, ...files) => {
      const result = await ownedTreeRun(
        owner,
        {
          command: [process.execPath, driver],
          args: [name, ...files.map((file) => path.join(fixtures, file))],
          cwd: root,
          env,
          limitMs: stageTierMs.step,
        },
        "the node:test runner"
      );
      return { ...result, status: result.code };
    };
    const run = (name, ...files) => runIn(childEnv(dir), name, ...files);
    const written = (name) =>
      JSON.parse(readFileSync(path.join(dir, `${name}.json`), "utf8"));
    const system = testSystem();
    const missingNeed = {
      need: missingOn("windows-job", system)
        ? "windows-job"
        : "posix-tree-cleanup",
      system,
    };
    const passing = await run("fixture-pass", "passes.test.mjs");
    assert.deepEqual(
      {
        status: passing.status,
        signal: passing.signal,
        stderr: passing.stderr,
      },
      { status: 0, signal: null, stderr: "" }
    );
    assert.deepEqual(written("fixture-pass"), {
      testResults: [
        {
          name: path.join(fixtures, "passes.test.mjs"),
          assertionResults: [
            { title: "adds", fullName: "adds", status: "passed" },
            { title: "nested", fullName: "group > nested", status: "passed" },
            {
              title: "skipped on purpose",
              fullName: "skipped on purpose",
              status: "skipped",
              meta: { missingNeed },
            },
          ],
        },
      ],
    });
    // 시험 정의가 도움 모듈 안에 있어도(티어 소유자처럼) 보고서는 그 시험을 돌린 파일에 센다.
    writeFileSync(
      path.join(dir, "helper.mjs"),
      `import { test } from "node:test";\nexport const wrapped = (name, body) => test(name, body);\n`
    );
    const wrappedFile = path.join(dir, "wrapped.test.mjs");
    writeFileSync(
      wrappedFile,
      `import assert from "node:assert/strict";\nimport { wrapped } from "./helper.mjs";\nwrapped("through a helper", () => {\n  assert.equal(1 + 1, 2);\n});\n`
    );
    const throughHelper = await run(
      "fixture-helper",
      path.relative(fixtures, wrappedFile)
    );
    assert.deepEqual(
      {
        status: throughHelper.status,
        signal: throughHelper.signal,
        stderr: throughHelper.stderr,
      },
      { status: 0, signal: null, stderr: "" }
    );
    assert.deepEqual(written("fixture-helper"), {
      testResults: [
        {
          name: wrappedFile,
          assertionResults: [
            {
              title: "through a helper",
              fullName: "through a helper",
              status: "passed",
            },
          ],
        },
      ],
    });
    // 시험이 모두 건너뛰어져도 node:test는 0으로 끝난다. 건너뛴 까닭의 판정은 위 판정 표가 본다.
    const skipped = await run("fixture-skip", "skips.test.mjs");
    assert.deepEqual(
      {
        status: skipped.status,
        signal: skipped.signal,
        stderr: skipped.stderr,
      },
      { status: 0, signal: null, stderr: "" }
    );
    assert.deepEqual(written("fixture-skip"), {
      testResults: [
        {
          name: path.join(fixtures, "skips.test.mjs"),
          assertionResults: [
            {
              title: "never runs",
              fullName: "never runs",
              status: "skipped",
              meta: { missingNeed },
            },
          ],
        },
      ],
    });
    // 건너뛴 묶음은 그 행 하나로 남아, 옆에 통과한 시험이 있어도 까닭 없는 것이 판정에 걸린다.
    const grouped = await run("fixture-groups", "groups.test.ts");
    assert.equal(grouped.status, 0);
    const groups = written("fixture-groups");
    assert.deepEqual(groups, {
      testResults: [
        {
          name: path.join(fixtures, "groups.test.ts"),
          assertionResults: [
            {
              title: "passes beside them",
              fullName: "passes beside them",
              status: "passed",
            },
            {
              title: "declared",
              fullName: "declared",
              status: "skipped",
              meta: { missingNeed },
            },
            {
              title: "undeclared",
              fullName: "outer > undeclared",
              status: "skipped",
            },
          ],
        },
      ],
    });
    assert.deepEqual(
      judgeReports(new Map([["check-scripts", groups]]), {
        os: system,
        expected: ["check-scripts"],
        files: [],
      }).problems.filter(({ code }) => code === "SKIP_UNDECLARED"),
      [
        {
          code: "SKIP_UNDECLARED",
          suite: "check-scripts",
          file: "scripts/fixtures/test-reports/groups.test.ts",
          test: "outer > undeclared",
        },
      ]
    );
    const failing = await run("fixture-fail", "fails.test.mjs");
    assert.deepEqual(
      {
        status: failing.status,
        signal: failing.signal,
        stderr: failing.stderr,
      },
      { status: 1, signal: null, stderr: "" }
    );
    assert.deepEqual(written("fixture-fail"), {
      testResults: [
        {
          name: path.join(fixtures, "fails.test.mjs"),
          assertionResults: [
            { title: "breaks", fullName: "breaks", status: "failed" },
          ],
        },
      ],
    });
    // 미완성 표시(todo)는 lint가 시험 코드에서 막으므로 저장소의 시험 입력에 두지 않고 여기서 만든다. `node --test`와 달리 todo 시험의
    // 실패도 실행을 실패시키고, 보고서에는 todo로 남겨 검사기가 거부한다.
    const unfinished = path.join(dir, "unfinished.test.mjs");
    writeFileSync(
      unfinished,
      `import assert from "node:assert/strict";\nimport { describe, test } from "node:test";\ntest("adds", () => {\n  assert.equal(1 + 1, 2);\n});\ntest("breaks while unfinished", { todo: "this check shows a todo" }, () => {\n  assert.equal(1 + 1, 3);\n});\ndescribe("later", { todo: true }, () => {});\n`
    );
    const todo = await run("fixture-todo", path.relative(fixtures, unfinished));
    assert.deepEqual(
      { status: todo.status, signal: todo.signal, stderr: todo.stderr },
      { status: 1, signal: null, stderr: "" }
    );
    assert.deepEqual(written("fixture-todo"), {
      testResults: [
        {
          name: unfinished,
          assertionResults: [
            { title: "adds", fullName: "adds", status: "passed" },
            {
              title: "breaks while unfinished",
              fullName: "breaks while unfinished",
              status: "todo",
            },
            { title: "later", fullName: "later", status: "todo" },
          ],
        },
      ],
    });
    const missing = await run("fixture-missing", "missing.test.mjs");
    assert.deepEqual(
      {
        status: missing.status,
        signal: missing.signal,
        stderr: missing.stderr,
      },
      { status: 1, signal: null, stderr: "" }
    );
    // 불러오지 못한 파일은 node:test가 그 경로를 이름으로 한 실패 하나로 알리고, 실행기는 받은 이름을 그대로 옮긴다.
    const missingFile = path.join(fixtures, "missing.test.mjs");
    assert.deepEqual(written("fixture-missing"), {
      testResults: [
        {
          name: missingFile,
          assertionResults: [
            {
              title: missingFile,
              fullName: missingFile,
              status: "failed",
            },
          ],
        },
      ],
    });
    // 보고 폴더가 없으면(로컬) 보고서를 남기지 않고 줄 보고만 낸다.
    const local = await runIn(childEnv(""), "fixture-local", "passes.test.mjs");
    assert.deepEqual(
      { status: local.status, signal: local.signal, stderr: local.stderr },
      { status: 0, signal: null, stderr: "" }
    );
    assert.equal(entryState(path.join(dir, "fixture-local.json")), "absent");
  }
);

ownedTest(
  "prints the runner's usage failure or report refusal and ends with 1 before any test runs",
  "process",
  async (owner) => {
    const judged = await owner.within(
      owner.make("node-judged-"),
      "SCRIPT_TEST_FOLDER"
    );
    writeFileSync(path.join(judged, judgedMarker), "judged\n");
    /** @param {string[]} args @param {NodeJS.ProcessEnv} [env] */
    const usageRun = async (args, env = {}) => {
      const result = await ownedTreeRun(
        owner,
        {
          command: [process.execPath],
          args: [runner, ...args],
          cwd: root,
          env: { ...childEnv(""), ...env },
          limitMs: stageTierMs.step,
        },
        "the node:test runner"
      );
      return {
        status: result.code,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    };
    assert.deepEqual(
      {
        outside: await usageRun(["check-rules", "scripts/gh-post.test.mjs"]),
        vitest: await usageRun(["core"]),
        unreported: await usageRun(["check-rules"], {
          BABOJUBOT_REQUIRE_TEST_REPORTS: "1",
        }),
        afterJudging: await usageRun(["check-rules"], {
          BABOJUBOT_TEST_REPORTS: judged,
        }),
      },
      {
        outside: {
          status: 1,
          signal: null,
          stdout: "",
          stderr: renderUsage({
            code: "NOT_IN_SUITE",
            suite: "check-rules",
            file: "scripts/gh-post.test.mjs",
          }),
        },
        vitest: {
          status: 1,
          signal: null,
          stdout: "",
          stderr: renderUsage({ code: "NOT_NODE", suite: "core" }),
        },
        unreported: {
          status: 1,
          signal: null,
          stdout: "",
          stderr: renderRefusal({
            code: "REPORT_FOLDER_MISSING",
            suite: "check-rules",
          }),
        },
        afterJudging: {
          status: 1,
          signal: null,
          stdout: "",
          stderr: renderRefusal({
            code: "REPORTS_JUDGED",
            suite: "check-rules",
            marker: path.join(judged, judgedMarker),
          }),
        },
      }
    );
  }
);
