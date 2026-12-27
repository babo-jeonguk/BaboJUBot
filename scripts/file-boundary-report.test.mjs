import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  caseIds,
  failedLine,
  problemText,
  render,
  summarize,
} from "./file-boundary-report.mjs";
import {
  keptReport,
  VolumeNotStarted,
  volumeRun,
  volumeRunEnd,
} from "./file-boundary-command.ts";
import { ownedTest } from "@babojubot/process/owned-test";
import { stageTierMs } from "@babojubot/process/test-support";

const script = fileURLToPath(
  new URL("./file-boundary-report.mjs", import.meta.url)
);
const meta = {
  volume: "NTFS",
  fileSystem: "NTFS",
  dir: "D:\\files",
  exitCode: 0,
};
/** @param {Record<string, string>} [overrides] */
const recordedOutcomes = (overrides = {}) =>
  Object.fromEntries(
    caseIds.map((id) => {
      const outcome = overrides[id] ?? "pass";
      return [
        id,
        {
          outcome,
          detail: outcome === "pass" ? "" : "reason",
          source: "recorded",
        },
      ];
    })
  );

/** Vitest JSON 결과를 흉내 낸다. */
function report(outcomes = {}) {
  /** @type {{ title: string, status: string, meta: Record<string, unknown> }[]} */
  const tests = [
    {
      title: "ENV records the file system",
      status: "passed",
      meta: { environment: { platform: "win32" } },
    },
    ...caseIds.map((id) => {
      const outcome = outcomes[id] ?? "pass";
      return {
        title: `${id} case`,
        status:
          outcome === "pass" || outcome === "limitation" ? "passed" : "skipped",
        meta: {
          cases: [{ id, outcome, detail: outcome === "pass" ? "" : "reason" }],
        },
      };
    }),
  ];
  const skipped = tests.filter((t) => t.status === "skipped").length;
  return {
    numTotalTests: tests.length,
    numPassedTests: tests.length - skipped,
    numFailedTests: 0,
    numPendingTests: skipped,
    testResults: [{ name: "workspace-cases.test.ts", assertionResults: tests }],
  };
}

test("accepts passes, allowed limitations and features the file system lacks", () => {
  const summary = summarize(
    "NTFS",
    meta,
    report({ C05: "limitation", C17: "n/a" })
  );
  assert.deepEqual(summary, {
    volume: "NTFS",
    environment: { platform: "win32" },
    meta,
    totals: { passed: 38, failed: 0, skipped: 1, total: 39 },
    outcomes: recordedOutcomes({ C05: "limitation", C17: "n/a" }),
    failures: [],
    problems: [],
  });
});

test("fails a volume when a case could not be verified, even though Vitest exited 0", () => {
  const summary = summarize("NTFS", meta, report({ C26: "unverified" }));
  assert.deepEqual(summary, {
    volume: "NTFS",
    environment: { platform: "win32" },
    meta,
    totals: { passed: 38, failed: 0, skipped: 1, total: 39 },
    outcomes: recordedOutcomes({ C26: "unverified" }),
    failures: [],
    problems: [
      {
        code: "CASE_NOT_ACCEPTED",
        id: "C26",
        outcome: "unverified",
        detail: "reason",
      },
    ],
  });
});

test("fails a case that was skipped without recording why", () => {
  const skipped = report();
  const [results] = skipped.testResults;
  assert.ok(results, "no test file");
  const c18 = results.assertionResults.find((t) => t.title.startsWith("C18"));
  assert.ok(c18, "no C18 case");
  c18.status = "skipped";
  c18.meta = {};
  const summary = summarize("NTFS", meta, skipped);
  assert.deepEqual(summary, {
    volume: "NTFS",
    environment: { platform: "win32" },
    meta,
    totals: { passed: 39, failed: 0, skipped: 0, total: 39 },
    outcomes: {
      ...recordedOutcomes(),
      C18: {
        outcome: "unverified",
        detail: "test skipped without a recorded outcome",
        source: "status",
      },
    },
    failures: [],
    problems: [
      {
        code: "CASE_NOT_ACCEPTED",
        id: "C18",
        outcome: "unverified",
        detail: "test skipped without a recorded outcome",
      },
    ],
  });
});

ownedTest(
  "the command exits non-zero when one case is unverified",
  "quick",
  async (owner) => {
    const folder = await owner.within(
      owner.make("bj-report-"),
      "SCRIPT_TEST_FOLDER"
    );
    const volumeReport = report({ C34: "unverified" });
    writeFileSync(path.join(folder, "NTFS.meta.json"), JSON.stringify(meta));
    writeFileSync(path.join(folder, "NTFS.json"), JSON.stringify(volumeReport));
    const env = { ...process.env };
    delete env.GITHUB_STEP_SUMMARY;
    const result = spawnSync(
      process.execPath,
      [script, "--require", "NTFS", "--reports", folder],
      {
        encoding: "utf8",
        env,
        timeout: stageTierMs.step,
        killSignal: "SIGKILL",
      }
    );
    assert.ifError(result.error);
    assert.deepEqual(
      {
        status: result.status,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
      },
      {
        status: 1,
        signal: null,
        stdout: `${render([summarize("NTFS", meta, volumeReport)])}\n`,
        stderr: `${failedLine(["NTFS"])}\n`,
      }
    );
    assert.deepEqual(
      JSON.parse(readFileSync(path.join(folder, "summary.json"), "utf8")),
      [
        {
          volume: "NTFS",
          environment: { platform: "win32" },
          meta,
          totals: { passed: 38, failed: 0, skipped: 1, total: 39 },
          outcomes: recordedOutcomes({ C34: "unverified" }),
          failures: [],
          problems: [
            {
              code: "CASE_NOT_ACCEPTED",
              id: "C34",
              outcome: "unverified",
              detail: "reason",
            },
          ],
        },
      ]
    );
  }
);

/** @typedef {import("./file-boundary-report.mjs").SummaryProblem} SummaryProblem */

/** @type {{ [C in SummaryProblem["code"]]: { problem: Extract<SummaryProblem, { code: C }>, text: string } }} */
const problemLines = {
  NO_RUN_RECORD: {
    problem: { code: "NO_RUN_RECORD" },
    text: "no run record",
  },
  RUN_ERROR: {
    problem: { code: "RUN_ERROR", message: "Permission denied" },
    text: "Permission denied",
  },
  TESTS_EXIT: {
    problem: { code: "TESTS_EXIT", exitCode: 1 },
    text: "tests exited with 1",
  },
  NO_TEST_REPORT: {
    problem: { code: "NO_TEST_REPORT" },
    text: "no test report",
  },
  FAILED_TESTS: {
    problem: { code: "FAILED_TESTS", count: 2 },
    text: "2 failed tests",
  },
  ENVIRONMENT_UNKNOWN: {
    problem: { code: "ENVIRONMENT_UNKNOWN" },
    text: "environment not identified",
  },
  CASE_NOT_ACCEPTED: {
    problem: {
      code: "CASE_NOT_ACCEPTED",
      id: "C26",
      outcome: "unverified",
      detail: "reason",
    },
    text: "C26 unverified: reason",
  },
};

test("renders each file boundary problem as its notes line and names the failed volumes", () => {
  for (const { problem, text } of Object.values(problemLines))
    assert.equal(problemText(problem), text, problem.code);
  const texts = Object.values(problemLines).map(({ text }) => text);
  assert.equal(new Set(texts).size, texts.length);
  assert.equal(
    problemText({
      code: "CASE_NOT_ACCEPTED",
      id: "C27",
      outcome: "missing",
      detail: "",
    }),
    "C27 missing"
  );
  assert.equal(
    failedLine(["NTFS"]),
    "file boundary verification failed on NTFS"
  );
  assert.equal(
    failedLine(["NTFS", "FAT32"]),
    "file boundary verification failed on NTFS, FAT32"
  );
});

test("reads the volume run arguments only when each option is given once in its own word with an allowed value", () => {
  const given = [
    "--volume",
    "SMB",
    "--fs",
    "SMB 3.1.1 loopback to NTFS",
    "--dir",
    "D:\\files",
    "--case",
    "insensitive",
    "--nfd",
    "sensitive",
  ];
  assert.deepEqual(volumeRun(given), {
    volume: "SMB",
    fileSystem: "SMB 3.1.1 loopback to NTFS",
    dir: "D:\\files",
    expect: { caseSensitive: false, normalizationInsensitive: false },
  });
  assert.deepEqual(volumeRun(given.slice(0, 6)), {
    volume: "SMB",
    fileSystem: "SMB 3.1.1 loopback to NTFS",
    dir: "D:\\files",
    expect: {},
  });
  /** @type {(from: string, to: string[]) => string[]} */
  const replaced = (from, to) => {
    const at = given.indexOf(from);
    return [...given.slice(0, at), ...to, ...given.slice(at + 1)];
  };
  for (const refused of [
    // 옵션 모양의 값: 실행기가 다음 옵션을 값으로 읽으면 판정이 기록한 볼륨·폴더와 달라진다.
    replaced("SMB 3.1.1 loopback to NTFS", ["--dir", "--dir"]),
    replaced("D:\\files", ["--fs"]),
    [...given, "--volume", "NTFS"],
    [...given, "--extra", "value"],
    [...given, "left"],
    given.filter((word) => word !== "--dir" && word !== "D:\\files"),
    replaced("insensitive", ["maybe"]),
    replaced("SMB", ["SMB;true"]),
    replaced("D:\\files", [""]),
    ["--volume=SMB", ...given.slice(2)],
  ])
    assert.ok("refused" in volumeRun(refused), JSON.stringify(refused));
});

/**
 * 볼륨 실행의 시험 나무 대역. 각 결과는 Promise로 준다.
 * @type {(parts: { started?: Promise<import("@babojubot/process").TreeStart>, exited?: Promise<import("@babojubot/process").TreeExit>, stop?: () => Promise<void> }) => { tree: Parameters<typeof volumeRunEnd>[0], stops: () => number }}
 */
const fakeTree = ({
  started = Promise.resolve({ kind: "running", leaderPid: 1 }),
  exited = Promise.resolve({ code: 0, signal: null }),
  stop = () => Promise.resolve(),
}) => {
  let stops = 0;
  return {
    tree: {
      started,
      exited,
      stop: () => {
        stops += 1;
        return stop();
      },
    },
    stops: () => stops,
  };
};

test("succeeds a volume run only when the tests exit 0 and their tree is stopped", async () => {
  const passed = fakeTree({});
  assert.deepEqual(await volumeRunEnd(passed.tree), {
    exitCode: 0,
    signal: null,
    failures: [],
  });
  assert.equal(passed.stops(), 1);
  const leftOver = new Error("a process was left");
  const left = fakeTree({ stop: () => Promise.reject(leftOver) });
  const leftEnd = await volumeRunEnd(left.tree);
  assert.deepEqual(leftEnd, {
    exitCode: 0,
    signal: null,
    failures: [leftOver],
  });
  assert.equal(leftEnd.failures[0], leftOver);
});

test("keeps the start or exit result beside a failed stop, and stops the tree on every path", async () => {
  const notFound = Object.assign(new Error("spawn pnpm ENOENT"), {
    code: "ENOENT",
  });
  const leftOver = new Error("a process was left");
  const failedStart = fakeTree({
    started: Promise.resolve({
      kind: "not-started",
      reason: "pnpm was not found",
      error: notFound,
      failure: { code: "NOT_STARTED", errno: "ENOENT" },
    }),
    exited: Promise.resolve({ code: null, signal: null }),
    stop: () => Promise.reject(leftOver),
  });
  const startEnd = await volumeRunEnd(failedStart.tree);
  const [notStarted, stopFailure] = startEnd.failures;
  assert.ok(notStarted instanceof VolumeNotStarted);
  assert.deepEqual(notStarted.failure, {
    code: "NOT_STARTED",
    errno: "ENOENT",
  });
  assert.equal(notStarted.cause, notFound);
  assert.deepEqual(
    { ...startEnd, failures: startEnd.failures.length },
    { exitCode: null, signal: null, failures: 2 }
  );
  assert.equal(stopFailure, leftOver);
  assert.equal(failedStart.stops(), 1);
  const unreadExit = new Error("the exit could not be read");
  const unread = fakeTree({ exited: Promise.reject(unreadExit) });
  const unreadEnd = await volumeRunEnd(unread.tree);
  assert.deepEqual(unreadEnd, {
    exitCode: null,
    signal: null,
    failures: [unreadExit],
  });
  assert.equal(unreadEnd.failures[0], unreadExit);
  assert.equal(unread.stops(), 1);
});

test("records the signal that ended the tests, which leaves no exit code to pass", async () => {
  const signalled = fakeTree({
    exited: Promise.resolve({ code: null, signal: "SIGTERM" }),
  });
  assert.deepEqual(await volumeRunEnd(signalled.tree), {
    exitCode: null,
    signal: "SIGTERM",
    failures: [],
  });
  assert.equal(signalled.stops(), 1);
});

test("keeps the run's failures when moving its report fails, and adds that failure", async () => {
  const stopFailure = new Error("a process was left");
  const locked = Object.assign(new Error("the report is locked"), {
    code: "EBUSY",
  });
  const kept = await keptReport(
    { exitCode: 0, signal: null, failures: [stopFailure] },
    () => {
      throw locked;
    }
  );
  assert.deepEqual(kept, {
    exitCode: 0,
    signal: null,
    failures: [stopFailure, locked],
  });
  assert.equal(kept.failures[0], stopFailure);
  assert.equal(kept.failures[1], locked);
});
