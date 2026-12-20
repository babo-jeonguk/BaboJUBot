import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  combine,
  E2eReportRefused,
  expectedSpecs,
  judge,
  renderCheck,
  renderRefused,
} from "./check-e2e-report.mjs";
import { ownedTest } from "@babojubot/process/owned-test";
import { stageTierMs } from "@babojubot/process/test-support";

/**
 * @typedef {{ file: string, title: string, status: string, expectedStatus: string,
 *   annotations?: { type: string, description?: string }[] }} Case
 */

/** @typedef {{ current: number, total: number }} Shard */
/** @typedef {{ errors?: unknown[], shard?: Shard }} ReportOptions */
/** @typedef {{ total: number, passed: number, failed: number, flaky: number, skipped: number }} JudgeSummary */

/** @returns {Case} */
const passing = (file, title = "works") => ({
  file,
  title,
  status: "expected",
  expectedStatus: "passed",
});
/** @returns {Case} */
const skipped = (file, title, reason) => ({
  file,
  title,
  status: "skipped",
  expectedStatus: "skipped",
  annotations: [{ type: "skip", description: reason }],
});
/**
 * @param {Case[]} tests
 * @param {ReportOptions} [options]
 */
function report(tests, { errors = [], shard } = {}) {
  const byFile = new Map();
  for (const t of tests) {
    if (!byFile.has(t.file)) byFile.set(t.file, []);
    byFile.get(t.file).push({
      title: t.title,
      file: t.file,
      line: byFile.get(t.file).length + 1,
      column: 1,
      tests: [
        {
          status: t.status,
          expectedStatus: t.expectedStatus,
          annotations: t.annotations ?? [],
        },
      ],
    });
  }
  return {
    config: shard ? { shard } : { shard: null },
    suites: [...byFile].map(([file, specs]) => ({
      title: file,
      file,
      specs,
      suites: [],
    })),
    errors,
  };
}

const perf = "research-map-perf.spec.ts";
const perfTitle =
  "research map performance across node counts, secondary link ratios and widths";
const perfReason = "MAP_PERF=1일 때만 측정한다";
const helper = "support/server-process.spec.ts";
const helperTitle =
  "a server that ends before it is ready and whose folder cannot be removed reports both failures";
const helperReason = "Windows에서는 폴더 권한으로 삭제를 막을 수 없다";
// 판정이 예상하는 spec. 실제 목록(expectedSpecs)과 따로 두어 시험이 디스크의 spec 수에 묶이지 않게 한다.
const specs = ["home.spec.ts", helper, "support/shared-settings.spec.ts", perf];
const allPassing = () => [
  passing("home.spec.ts"),
  passing(helper),
  passing(helper, helperTitle),
  passing("support/shared-settings.spec.ts"),
  skipped(perf, perfTitle, perfReason),
];
test("accepts a run where every expected spec ran and passed", () => {
  assert.deepEqual(judge(report(allPassing()), { os: "linux", specs }), {
    summary: {
      total: 5,
      passed: 4,
      failed: 0,
      flaky: 0,
      skipped: 1,
    },
    skips: [`${perf} › ${perfTitle}: ${perfReason}`],
    problems: [],
  });
});

test("accepts the performance measurement skipped for its stated reason on every system", () => {
  for (const os of ["linux", "windows"])
    assert.deepEqual(
      judge(report(allPassing()), { os, specs }),
      {
        summary: {
          total: 5,
          passed: 4,
          failed: 0,
          flaky: 0,
          skipped: 1,
        },
        skips: [`${perf} › ${perfTitle}: ${perfReason}`],
        problems: [],
      },
      os
    );
});

test("keeps a run error record in the verdict", () => {
  assert.deepEqual(
    judge(
      report(allPassing(), {
        errors: [{ message: "boom", stack: "at x" }],
      }),
      { os: "linux", specs }
    ),
    {
      summary: { total: 5, passed: 4, failed: 0, flaky: 0, skipped: 1 },
      skips: [`${perf} › ${perfTitle}: ${perfReason}`],
      problems: [
        {
          code: "RUN_ERROR",
          error: { message: "boom", stack: "at x" },
        },
      ],
    }
  );
});

test("accepts the helper's folder permission check skipped on Windows for its stated reason", () => {
  const tests = allPassing().map((t) =>
    t.title === helperTitle ? skipped(helper, helperTitle, helperReason) : t
  );
  const expected = {
    summary: { total: 5, passed: 3, failed: 0, flaky: 0, skipped: 2 },
    skips: [
      `${helper} › ${helperTitle}: ${helperReason}`,
      `${perf} › ${perfTitle}: ${perfReason}`,
    ],
    problems: [],
  };
  assert.deepEqual(judge(report(tests), { os: "windows", specs }), expected);
  // Windows 보고서의 `\`도 같은 경로다.
  const backslashed = tests.map((t) => ({
    ...t,
    file: t.file.replaceAll("/", "\\"),
  }));
  assert.deepEqual(
    judge(report(backslashed), { os: "windows", specs }),
    expected
  );
});

test("reads the expected specs from the E2E folder", () => {
  const found = expectedSpecs();
  for (const spec of [
    "home.spec.ts",
    "support/shared-settings.spec.ts",
    "support/server-process.spec.ts",
    perf,
  ])
    assert.ok(found.includes(spec), `${spec} in ${found.join(", ")}`);
  assert.ok(found.every((spec) => spec.endsWith(".spec.ts")));
  assert.ok(found.every((spec) => !spec.includes("\\")));
});

const replace = (title, replacement) =>
  allPassing().map((t) => (t.title === title ? replacement : t));
/** @type {{ name: string, tests: Case[], os?: string, options?: ReportOptions, summary: JudgeSummary, skips: string[], problems: import("./check-e2e-report.mjs").E2eProblem[] }[]} */
const rejected = [
  {
    name: "a failed test",
    tests: [
      ...allPassing(),
      { ...passing("home.spec.ts", "b"), status: "unexpected" },
    ],
    summary: { total: 6, passed: 4, failed: 1, flaky: 0, skipped: 1 },
    skips: [`${perf} › ${perfTitle}: ${perfReason}`],
    problems: [{ code: "TEST_FAILED", file: "home.spec.ts", title: "b" }],
  },
  {
    name: "a flaky test",
    tests: [
      ...allPassing(),
      { ...passing("home.spec.ts", "b"), status: "flaky" },
    ],
    summary: { total: 6, passed: 4, failed: 0, flaky: 1, skipped: 1 },
    skips: [`${perf} › ${perfTitle}: ${perfReason}`],
    problems: [{ code: "TEST_FLAKY", file: "home.spec.ts", title: "b" }],
  },
  {
    name: "a skip without the stated reason",
    tests: [...allPassing(), skipped("home.spec.ts", "b", "later")],
    summary: { total: 6, passed: 4, failed: 0, flaky: 0, skipped: 2 },
    skips: ["home.spec.ts › b: later", `${perf} › ${perfTitle}: ${perfReason}`],
    problems: [
      {
        code: "UNEXPECTED_SKIP",
        file: "home.spec.ts",
        title: "b",
        os: "linux",
        reasons: ["later"],
      },
    ],
  },
  {
    name: "the performance file skipped for another reason",
    tests: replace(perfTitle, skipped(perf, perfTitle, "flaky")),
    summary: { total: 5, passed: 4, failed: 0, flaky: 0, skipped: 1 },
    skips: [`${perf} › ${perfTitle}: flaky`],
    problems: [
      {
        code: "UNEXPECTED_SKIP",
        file: perf,
        title: perfTitle,
        os: "linux",
        reasons: ["flaky"],
      },
      { code: "SPEC_PASSED_NO_TEST", spec: perf },
    ],
  },
  {
    name: "another test of the performance file skipped for its reason",
    tests: [...allPassing(), skipped(perf, "another measurement", perfReason)],
    summary: { total: 6, passed: 4, failed: 0, flaky: 0, skipped: 2 },
    skips: [
      `${perf} › ${perfTitle}: ${perfReason}`,
      `${perf} › another measurement: ${perfReason}`,
    ],
    problems: [
      {
        code: "UNEXPECTED_SKIP",
        file: perf,
        title: "another measurement",
        os: "linux",
        reasons: [perfReason],
      },
      { code: "SPEC_PASSED_NO_TEST", spec: perf },
    ],
  },
  // 실패 예정(test.fail)으로 표시한 시험은 실패해도 결과 상태가 expected다. 기대 상태와 주석으로 거부한다.
  {
    name: "a failure expected by test.fail",
    tests: [
      ...allPassing(),
      {
        ...passing("home.spec.ts", "b"),
        expectedStatus: "failed",
        annotations: [{ type: "fail" }],
      },
    ],
    summary: { total: 6, passed: 4, failed: 0, flaky: 0, skipped: 1 },
    skips: [`${perf} › ${perfTitle}: ${perfReason}`],
    problems: [
      {
        code: "EXPECTED_STATUS",
        file: "home.spec.ts",
        title: "b",
        expectedStatus: "failed",
        testFail: true,
      },
    ],
  },
  {
    name: "a test expected to fail without the annotation",
    tests: [
      ...allPassing(),
      { ...passing("home.spec.ts", "b"), expectedStatus: "failed" },
    ],
    summary: { total: 6, passed: 4, failed: 0, flaky: 0, skipped: 1 },
    skips: [`${perf} › ${perfTitle}: ${perfReason}`],
    problems: [
      {
        code: "EXPECTED_STATUS",
        file: "home.spec.ts",
        title: "b",
        expectedStatus: "failed",
        testFail: false,
      },
    ],
  },
  {
    name: "a test expected to time out",
    tests: [
      ...allPassing(),
      { ...passing("home.spec.ts", "b"), expectedStatus: "timedOut" },
    ],
    summary: { total: 6, passed: 4, failed: 0, flaky: 0, skipped: 1 },
    skips: [`${perf} › ${perfTitle}: ${perfReason}`],
    problems: [
      {
        code: "EXPECTED_STATUS",
        file: "home.spec.ts",
        title: "b",
        expectedStatus: "timedOut",
        testFail: false,
      },
    ],
  },
  {
    name: "a fail annotation on a passing test",
    tests: [
      ...allPassing(),
      { ...passing("home.spec.ts", "b"), annotations: [{ type: "fail" }] },
    ],
    summary: { total: 6, passed: 4, failed: 0, flaky: 0, skipped: 1 },
    skips: [`${perf} › ${perfTitle}: ${perfReason}`],
    problems: [
      {
        code: "EXPECTED_STATUS",
        file: "home.spec.ts",
        title: "b",
        expectedStatus: "passed",
        testFail: true,
      },
    ],
  },
  {
    name: "no test at all",
    tests: [],
    summary: { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0 },
    skips: [],
    problems: [
      { code: "NO_TEST_RAN" },
      { code: "SPEC_DID_NOT_RUN", spec: "home.spec.ts" },
      { code: "SPEC_DID_NOT_RUN", spec: helper },
      { code: "SPEC_DID_NOT_RUN", spec: "support/shared-settings.spec.ts" },
      { code: "SPEC_DID_NOT_RUN", spec: perf },
    ],
  },
  {
    name: "the Windows-only skip on Linux",
    tests: replace(helperTitle, skipped(helper, helperTitle, helperReason)),
    os: "linux",
    summary: { total: 5, passed: 3, failed: 0, flaky: 0, skipped: 2 },
    skips: [
      `${helper} › ${helperTitle}: ${helperReason}`,
      `${perf} › ${perfTitle}: ${perfReason}`,
    ],
    problems: [
      {
        code: "UNEXPECTED_SKIP",
        file: helper,
        title: helperTitle,
        os: "linux",
        reasons: [helperReason],
      },
    ],
  },
  {
    name: "the Windows reason on another test of the same file",
    tests: [...allPassing(), skipped(helper, "another check", helperReason)],
    os: "windows",
    summary: { total: 6, passed: 4, failed: 0, flaky: 0, skipped: 2 },
    skips: [
      `${helper} › another check: ${helperReason}`,
      `${perf} › ${perfTitle}: ${perfReason}`,
    ],
    problems: [
      {
        code: "UNEXPECTED_SKIP",
        file: helper,
        title: "another check",
        os: "windows",
        reasons: [helperReason],
      },
    ],
  },
  {
    name: "the Windows reason on a file that only ends with the same path",
    tests: [
      ...allPassing(),
      skipped(`other/${helper}`, helperTitle, helperReason),
    ],
    os: "windows",
    summary: { total: 6, passed: 4, failed: 0, flaky: 0, skipped: 2 },
    skips: [
      `${perf} › ${perfTitle}: ${perfReason}`,
      `other/${helper} › ${helperTitle}: ${helperReason}`,
    ],
    problems: [
      {
        code: "UNEXPECTED_SKIP",
        file: `other/${helper}`,
        title: helperTitle,
        os: "windows",
        reasons: [helperReason],
      },
      { code: "SPEC_OUTSIDE", file: `other/${helper}` },
    ],
  },
  {
    name: "a missing spec such as the shared settings one",
    tests: allPassing().filter(
      (t) => t.file !== "support/shared-settings.spec.ts"
    ),
    summary: { total: 4, passed: 3, failed: 0, flaky: 0, skipped: 1 },
    skips: [`${perf} › ${perfTitle}: ${perfReason}`],
    problems: [
      {
        code: "SPEC_DID_NOT_RUN",
        spec: "support/shared-settings.spec.ts",
      },
    ],
  },
  {
    name: "a spec whose every test was skipped",
    tests: [
      ...allPassing().filter((t) => t.file !== "home.spec.ts"),
      skipped("home.spec.ts", "works", perfReason),
    ],
    summary: { total: 5, passed: 3, failed: 0, flaky: 0, skipped: 2 },
    skips: [
      `${perf} › ${perfTitle}: ${perfReason}`,
      `home.spec.ts › works: ${perfReason}`,
    ],
    problems: [
      {
        code: "UNEXPECTED_SKIP",
        file: "home.spec.ts",
        title: "works",
        os: "linux",
        reasons: [perfReason],
      },
      { code: "SPEC_PASSED_NO_TEST", spec: "home.spec.ts" },
    ],
  },
  {
    name: "a spec the E2E folder does not have",
    tests: [...allPassing(), passing("gone.spec.ts")],
    summary: { total: 6, passed: 5, failed: 0, flaky: 0, skipped: 1 },
    skips: [`${perf} › ${perfTitle}: ${perfReason}`],
    problems: [{ code: "SPEC_OUTSIDE", file: "gone.spec.ts" }],
  },
  {
    name: "a run error such as a failed teardown",
    tests: allPassing(),
    os: "linux",
    options: { errors: [{ message: "공용 E2E 서버가 정리에 실패했다" }] },
    summary: { total: 5, passed: 4, failed: 0, flaky: 0, skipped: 1 },
    skips: [`${perf} › ${perfTitle}: ${perfReason}`],
    problems: [
      {
        code: "RUN_ERROR",
        error: { message: "공용 E2E 서버가 정리에 실패했다" },
      },
    ],
  },
];
for (const {
  name,
  tests,
  os = "linux",
  options,
  summary,
  skips,
  problems,
} of rejected) {
  test(`rejects ${name}`, () => {
    assert.deepEqual(
      judge(report(tests, options), { os, specs }),
      { summary, skips, problems },
      name
    );
  });
}

test("rejects a run without a known system", () => {
  assert.throws(() => judge(report(allPassing()), { os: "macos", specs }), {
    name: "E2eReportRefused",
    code: "UNKNOWN_SYSTEM",
    detail: { code: "UNKNOWN_SYSTEM", os: "macos" },
  });
});

test("judges shard reports together, with any spec in either shard", () => {
  const [first, ...rest] = allPassing();
  assert.ok(first, "no test case");
  const shards = [
    report([first], { shard: { current: 1, total: 2 } }),
    report(rest, { shard: { current: 2, total: 2 } }),
  ];
  assert.deepEqual(judge(combine(shards), { os: "linux", specs }), {
    summary: { total: 5, passed: 4, failed: 0, flaky: 0, skipped: 1 },
    skips: [`${perf} › ${perfTitle}: ${perfReason}`],
    problems: [],
  });
  assert.deepEqual(
    judge(combine([shards[1], shards[1]]), { os: "linux", specs }),
    {
      summary: { total: 8, passed: 6, failed: 0, flaky: 0, skipped: 2 },
      skips: [
        `${perf} › ${perfTitle}: ${perfReason}`,
        `${perf} › ${perfTitle}: ${perfReason}`,
      ],
      problems: [
        {
          code: "SHARD_SPLIT_MISMATCH",
          shards: [
            { current: 2, total: 2 },
            { current: 2, total: 2 },
          ],
        },
        {
          code: "SHARD_OVERLAP",
          key: `support/server-process.spec.ts:1:1 › works`,
        },
        {
          code: "SHARD_OVERLAP",
          key: `support/server-process.spec.ts:2:1 › ${helperTitle}`,
        },
        {
          code: "SHARD_OVERLAP",
          key: `support/shared-settings.spec.ts:1:1 › works`,
        },
        {
          code: "SHARD_OVERLAP",
          key: `${perf}:1:1 › ${perfTitle}`,
        },
        { code: "SPEC_DID_NOT_RUN", spec: "home.spec.ts" },
      ],
    }
  );
  assert.deepEqual(
    judge(
      combine([
        report(allPassing(), { shard: { current: 1, total: 2 } }),
        report([], { shard: { current: 2, total: 2 } }),
      ]),
      { os: "linux", specs }
    ),
    {
      summary: { total: 5, passed: 4, failed: 0, flaky: 0, skipped: 1 },
      skips: [`${perf} › ${perfTitle}: ${perfReason}`],
      problems: [{ code: "SHARD_PASSED_NO_TEST", index: 2 }],
    }
  );
  const perfOnly = allPassing().filter((t) => t.file === perf);
  assert.deepEqual(
    judge(
      combine([
        report(
          allPassing().filter((t) => t.file !== perf),
          { shard: { current: 1, total: 2 } }
        ),
        report(perfOnly, { shard: { current: 2, total: 2 } }),
      ]),
      { os: "linux", specs }
    ),
    {
      summary: { total: 5, passed: 4, failed: 0, flaky: 0, skipped: 1 },
      skips: [`${perf} › ${perfTitle}: ${perfReason}`],
      problems: [{ code: "SHARD_PASSED_NO_TEST", index: 2 }],
    }
  );
  // shard 번호가 겹치거나 빠지거나 없으면 나머지 절반을 돌았는지 알 수 없다.
  /** @type {[string, (Shard | undefined)[]][]} */
  const splits = [
    [
      "the same shard twice",
      [
        { current: 1, total: 2 },
        { current: 1, total: 2 },
      ],
    ],
    [
      "a shard of another split",
      [
        { current: 1, total: 2 },
        { current: 2, total: 3 },
      ],
    ],
    ["a report without its shard", [{ current: 1, total: 2 }, undefined]],
  ];
  for (const [name, numbers] of splits)
    assert.deepEqual(
      judge(
        combine([
          report([first], { shard: numbers[0] }),
          report(rest, { shard: numbers[1] }),
        ]),
        { os: "linux", specs }
      ),
      {
        summary: { total: 5, passed: 4, failed: 0, flaky: 0, skipped: 1 },
        skips: [`${perf} › ${perfTitle}: ${perfReason}`],
        problems: [
          {
            code: "SHARD_SPLIT_MISMATCH",
            shards: numbers.map((shard) => shard ?? null),
          },
        ],
      },
      name
    );
  assert.deepEqual(judge(report([first]), { os: "linux", specs }), {
    summary: { total: 1, passed: 1, failed: 0, flaky: 0, skipped: 0 },
    skips: [],
    problems: [
      { code: "SPEC_DID_NOT_RUN", spec: helper },
      { code: "SPEC_DID_NOT_RUN", spec: "support/shared-settings.spec.ts" },
      { code: "SPEC_DID_NOT_RUN", spec: perf },
    ],
  });
});

/** @typedef {import("./check-e2e-report.mjs").E2eProblem} E2eProblem */
/** @typedef {import("./check-e2e-report.mjs").E2eRefusal} E2eRefusal */

/** @type {{ [C in E2eProblem["code"]]: { problem: E2eProblem & { code: C }, text: string } }} */
const problemLines = {
  RUN_ERROR: {
    problem: {
      code: "RUN_ERROR",
      error: { message: "boom", stack: "at x" },
    },
    text: "run error: boom",
  },
  SHARD_SPLIT_MISMATCH: {
    problem: {
      code: "SHARD_SPLIT_MISMATCH",
      shards: [
        { current: 1, total: 2 },
        { current: 2, total: 3 },
      ],
    },
    text: 'run error: shard reports are not shards 1-2 of one split: [{"current":1,"total":2},{"current":2,"total":3}]',
  },
  SHARD_PASSED_NO_TEST: {
    problem: { code: "SHARD_PASSED_NO_TEST", index: 2 },
    text: "run error: shard report 2 passed no test",
  },
  SHARD_OVERLAP: {
    problem: { code: "SHARD_OVERLAP", key: "home.spec.ts:1:1 › works" },
    text: "run error: shard reports overlap: home.spec.ts:1:1 › works",
  },
  NO_TEST_RAN: {
    problem: { code: "NO_TEST_RAN" },
    text: "no E2E test ran",
  },
  TEST_FAILED: {
    problem: { code: "TEST_FAILED", file: "home.spec.ts", title: "b" },
    text: "failed: home.spec.ts › b",
  },
  TEST_FLAKY: {
    problem: { code: "TEST_FLAKY", file: "home.spec.ts", title: "b" },
    text: "flaky: home.spec.ts › b",
  },
  UNEXPECTED_SKIP: {
    problem: {
      code: "UNEXPECTED_SKIP",
      file: "home.spec.ts",
      title: "b",
      os: "linux",
      reasons: ["later"],
    },
    text: "unexpected skip on linux: home.spec.ts › b (later)",
  },
  STATUS_UNKNOWN: {
    problem: {
      code: "STATUS_UNKNOWN",
      file: "home.spec.ts",
      title: "b",
      status: "disabled",
    },
    text: "unknown status disabled: home.spec.ts › b",
  },
  EXPECTED_STATUS: {
    problem: {
      code: "EXPECTED_STATUS",
      file: "home.spec.ts",
      title: "b",
      expectedStatus: "failed",
      testFail: true,
    },
    text: 'expected status "failed" (test.fail) instead of "passed": home.spec.ts › b',
  },
  SPEC_DID_NOT_RUN: {
    problem: { code: "SPEC_DID_NOT_RUN", spec: "gone.spec.ts" },
    text: "expected spec did not run: gone.spec.ts",
  },
  SPEC_PASSED_NO_TEST: {
    problem: { code: "SPEC_PASSED_NO_TEST", spec: "gone.spec.ts" },
    text: "expected spec passed no test: gone.spec.ts",
  },
  SPEC_OUTSIDE: {
    problem: { code: "SPEC_OUTSIDE", file: "other.spec.ts" },
    text: "spec outside the E2E folder's specs: other.spec.ts",
  },
};

test("renders each E2E report problem code as its own stderr line", () => {
  const entries = Object.values(problemLines);
  for (const { problem, text } of entries)
    assert.equal(renderCheck([problem]), `${text}\n`, problem.code);
  assert.equal(
    renderCheck([{ code: "RUN_ERROR", error: { value: 3 } }]),
    'run error: {"value":3}\n'
  );
  const texts = entries.map(({ text }) => text);
  assert.equal(new Set(texts).size, texts.length);
  assert.equal(renderCheck([]), "");
  assert.equal(
    renderCheck([
      problemLines.NO_TEST_RAN.problem,
      problemLines.TEST_FAILED.problem,
    ]),
    `${problemLines.NO_TEST_RAN.text}\n${problemLines.TEST_FAILED.text}\n`
  );
  assert.equal(
    renderCheck([
      {
        code: "UNEXPECTED_SKIP",
        file: "home.spec.ts",
        title: "b",
        os: "linux",
        reasons: [],
      },
    ]),
    "unexpected skip on linux: home.spec.ts › b (no reason)\n"
  );
  assert.equal(
    renderCheck([
      {
        code: "EXPECTED_STATUS",
        file: "home.spec.ts",
        title: "b",
        expectedStatus: "failed",
        testFail: false,
      },
    ]),
    'expected status "failed" instead of "passed": home.spec.ts › b\n'
  );
});

const unreadableCause = new SyntaxError("Unexpected token");

/** @type {{ [C in E2eRefusal["code"]]: { detail: E2eRefusal & { code: C }, text: string } }} */
const refusalLines = {
  UNKNOWN_SYSTEM: {
    detail: { code: "UNKNOWN_SYSTEM", os: "macos" },
    text: 'unknown system "macos" (one of linux, windows)',
  },
  USAGE: {
    detail: { code: "USAGE" },
    text: "usage: node scripts/check-e2e-report.mjs --os <linux|windows> <report.json> [<report.json> ...]",
  },
  REPORT_UNREADABLE: {
    detail: {
      code: "REPORT_UNREADABLE",
      file: "/reports/core.json",
      cause: unreadableCause,
    },
    text: "cannot read E2E report /reports/core.json: Unexpected token",
  },
};

test("renders each refusal of the E2E report checker as its stderr text", () => {
  const entries = Object.values(refusalLines);
  for (const { detail, text } of entries) {
    assert.equal(renderRefused(detail), `${text}\n`, detail.code);
    const refused = new E2eReportRefused(detail);
    assert.equal(refused.name, "E2eReportRefused");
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
    renderRefused({
      code: "REPORT_UNREADABLE",
      file: "/reports/core.json",
      cause: "gone",
    }),
    "cannot read E2E report /reports/core.json: gone\n"
  );
});

const everySpec = () =>
  expectedSpecs().flatMap((file) =>
    file === perf ? [skipped(perf, perfTitle, perfReason)] : [passing(file)]
  );
const script = fileURLToPath(
  new URL("./check-e2e-report.mjs", import.meta.url)
);

ownedTest(
  "prints the counts and fails the command for a rejected or unreadable report",
  "quick",
  async (owner) => {
    const dir = await owner.within(
      owner.make("e2e-report-"),
      "SCRIPT_TEST_FOLDER"
    );
    const file = path.join(dir, "report.json");
    const run = (data, ...args) => {
      writeFileSync(file, data);
      const result = spawnSync(process.execPath, [script, ...args, file], {
        timeout: stageTierMs.step,
        killSignal: "SIGKILL",
        encoding: "utf8",
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null, result.stderr);
      return {
        status: result.status,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    };
    const total = everySpec().length;
    const skippedLine = `skipped: ${perf} › ${perfTitle}: ${perfReason}\n`;
    assert.deepEqual(
      run(JSON.stringify(report(everySpec())), "--os", "linux"),
      {
        status: 0,
        signal: null,
        stdout: `E2E on linux: ${total} tests, ${total - 1} passed, 0 failed, 0 flaky, 1 skipped\n${skippedLine}`,
        stderr: "",
      }
    );
    assert.deepEqual(
      run(
        JSON.stringify(
          report([
            ...everySpec(),
            { ...passing("home.spec.ts", "b"), status: "unexpected" },
          ])
        ),
        "--os",
        "linux"
      ),
      {
        status: 1,
        signal: null,
        stdout: `E2E on linux: ${total + 1} tests, ${total - 1} passed, 1 failed, 0 flaky, 1 skipped\n${skippedLine}`,
        stderr: renderCheck([
          { code: "TEST_FAILED", file: "home.spec.ts", title: "b" },
        ]),
      }
    );
    let notJson;
    assert.throws(
      () => JSON.parse("not json"),
      (error) => {
        notJson = error;
        return error instanceof SyntaxError;
      }
    );
    assert.deepEqual(run("not json", "--os", "linux"), {
      status: 1,
      signal: null,
      stdout: "",
      stderr: renderRefused({
        code: "REPORT_UNREADABLE",
        file,
        cause: notJson,
      }),
    });
    // 어느 시스템의 실행인지 밝히지 않으면 시스템별 건너뜀을 판정할 수 없다.
    assert.deepEqual(run(JSON.stringify(report(everySpec()))), {
      status: 1,
      signal: null,
      stdout: "",
      stderr: renderRefused({ code: "USAGE" }),
    });
  }
);

ownedTest(
  "fails the command when one of several reports is unreadable or none is given",
  "quick",
  async (owner) => {
    const dir = await owner.within(
      owner.make("e2e-report-"),
      "SCRIPT_TEST_FOLDER"
    );
    const [first, ...rest] = everySpec();
    assert.ok(first, "no test case");
    const good = path.join(dir, "good.json");
    const other = path.join(dir, "other.json");
    const bad = path.join(dir, "bad.json");
    writeFileSync(
      good,
      JSON.stringify(report([first], { shard: { current: 1, total: 2 } }))
    );
    writeFileSync(
      other,
      JSON.stringify(report(rest, { shard: { current: 2, total: 2 } }))
    );
    writeFileSync(bad, "not json");
    const run = (...args) => {
      const result = spawnSync(
        process.execPath,
        [script, "--os", "windows", ...args],
        {
          timeout: stageTierMs.step,
          killSignal: "SIGKILL",
          encoding: "utf8",
        }
      );
      assert.ifError(result.error);
      assert.equal(result.signal, null, result.stderr);
      return {
        status: result.status,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    };
    const total = everySpec().length;
    assert.deepEqual(run(good, good), {
      status: 1,
      signal: null,
      stdout:
        "E2E on windows: 2 tests, 2 passed, 0 failed, 0 flaky, 0 skipped\n",
      stderr: renderCheck([
        {
          code: "SHARD_SPLIT_MISMATCH",
          shards: [
            { current: 1, total: 2 },
            { current: 1, total: 2 },
          ],
        },
        { code: "SHARD_OVERLAP", key: `${first.file}:1:1 › ${first.title}` },
        ...expectedSpecs()
          .filter((spec) => spec !== first.file)
          .map(
            (spec) =>
              /** @type {E2eProblem} */ ({
                code: "SPEC_DID_NOT_RUN",
                spec,
              })
          ),
      ]),
    });
    assert.deepEqual(run(good, other), {
      status: 0,
      signal: null,
      stdout: `E2E on windows: ${total} tests, ${total - 1} passed, 0 failed, 0 flaky, 1 skipped\nskipped: ${perf} › ${perfTitle}: ${perfReason}\n`,
      stderr: "",
    });
    let notJson;
    assert.throws(
      () => JSON.parse("not json"),
      (error) => {
        notJson = error;
        return error instanceof SyntaxError;
      }
    );
    assert.deepEqual(run(good, bad), {
      status: 1,
      signal: null,
      stdout: "",
      stderr: renderRefused({
        code: "REPORT_UNREADABLE",
        file: bad,
        cause: notJson,
      }),
    });
    assert.deepEqual(run(), {
      status: 1,
      signal: null,
      stdout: "",
      stderr: renderRefused({ code: "USAGE" }),
    });
  }
);
