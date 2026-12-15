import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import "@babojubot/process/launcher-setup-node";
import {
  fileListMs,
  intendedExclusions,
  judgeReports,
  systemOf,
} from "./check-test-reports.mjs";
import {
  isTestInput,
  judgedMarker,
  suiteFiles,
  suiteNamed,
  testSuites,
} from "./test-suites.ts";
import { renderUsage } from "./run-node-tests.mjs";
import { codeFormatPattern } from "./test-files.mjs";
import {
  childCommandMs,
  folderMakeMs,
  folderRemoveMs,
  ownedTreeRun,
  ownedTreeRunMs,
  ownedTreeRunOwner,
  withOwner,
} from "@babojubot/process/test-cleanup";
import { outerMarginMs } from "@babojubot/process/test-support";

const root = fileURLToPath(new URL("..", import.meta.url));
const at = (file) => path.join(root, file);

function report(files) {
  return {
    testResults: Object.entries(files).map(([file, statuses]) => ({
      name: at(file),
      assertionResults: statuses.map((status, i) => ({
        title: `case ${i}`,
        fullName: `group case ${i}`,
        status,
      })),
    })),
  };
}
const repositoryFiles = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  {
    cwd: root,
    encoding: "utf8",
    timeout: childCommandMs,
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
const problemsOf = (entries, os = "linux", expected = Object.keys(entries)) =>
  judgeReports(reportsOf(entries), { os, expected, files: filesIn(entries) })
    .problems;

const jobObject = "packages/runtime/src/providers/process-windows.test.ts";
const docker = "packages/runtime/src/providers/container.docker.test.ts";

test("accepts reports where every test file passed a test, skips beside passes included", () => {
  const entries = {
    server: report({
      "apps/server/test/a.test.ts": ["passed", "skipped"],
      "apps/server/test/b.test.ts": ["passed"],
    }),
  };
  const { problems, lines } = judgeReports(reportsOf(entries), {
    os: "linux",
    expected: ["server"],
    files: filesIn(entries),
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(lines, [
    "server: 2 files, 3 tests, 2 passed, 1 skipped, 0 todo, 0 failed",
  ]);
});

// 미완성으로 표시한 시험(node:test·Vitest의 todo)은 실패해도 실행이 통과하거나 돌지 않는다. lint가 보지 못하는 모양(계산한 이름 등)으로
// 남은 것은 보고서의 todo로 여기서 거부한다.
test("rejects a todo test even beside passing ones", () => {
  assert.deepEqual(
    problemsOf({
      server: report({ "apps/server/test/a.test.ts": ["passed", "todo"] }),
    }),
    [
      "server: unfinished (todo): apps/server/test/a.test.ts › group case 1; write the test out or leave it in an issue",
    ]
  );
});

test("accepts a test file skipped on purpose on a system listed with its reason", () => {
  assert.deepEqual(
    problemsOf({
      runtime: report({
        [jobObject]: ["skipped", "skipped"],
        "packages/runtime/src/a.test.ts": ["passed"],
      }),
    }),
    []
  );
  assert.deepEqual(
    problemsOf(
      {
        runtime: report({
          [jobObject]: ["skipped"],
          [docker]: ["skipped"],
          "packages/runtime/src/a.test.ts": ["passed"],
        }),
      },
      "macos"
    ),
    []
  );
});

test("lists each intended exclusion with its suite, systems and reason, and only for files that exist", () => {
  for (const exclusion of intendedExclusions) {
    assert.ok(exclusion.report && exclusion.reason, JSON.stringify(exclusion));
    assert.ok(exclusion.systems.length > 0, exclusion.file);
    assert.ok(
      exclusion.systems.every((os) =>
        ["linux", "macos", "windows"].includes(os)
      ),
      exclusion.file
    );
    assert.ok(
      readFileSync(at(exclusion.file), "utf8").length > 0,
      exclusion.file
    );
  }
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

test("lists intended exclusions only for files their suite selects", () => {
  for (const exclusion of intendedExclusions)
    assert.ok(
      suiteFiles(suiteNamed(exclusion.report), repositoryFiles).includes(
        exclusion.file
      ),
      `${exclusion.report}: ${exclusion.file}`
    );
});

/** @type {[string, Record<string, ReturnType<typeof report>>, string?, string[]?][]} */
const rejected = [
  // 이 파일의 시험이 모두 건너뛰어져도 Vitest는 0으로 끝난다(재현: test.skip만 있는 파일).
  [
    "a test file whose every test was skipped",
    {
      server: report({
        "apps/server/test/a.test.ts": ["passed"],
        "apps/server/test/b.test.ts": ["skipped", "skipped"],
      }),
    },
  ],
  [
    "a test file with only todo tests",
    { server: report({ "apps/server/test/a.test.ts": ["todo"] }) },
  ],
  [
    "a test file with no test",
    {
      server: report({
        "apps/server/test/a.test.ts": ["passed"],
        "apps/server/test/b.test.ts": [],
      }),
    },
  ],
  ["a report with no test file", { server: report({}) }],
  [
    "a todo test beside a passing one",
    { server: report({ "apps/server/test/a.test.ts": ["passed", "todo"] }) },
  ],
  [
    "a failed test",
    { server: report({ "apps/server/test/a.test.ts": ["passed", "failed"] }) },
  ],
  [
    "an unknown status",
    {
      server: report({ "apps/server/test/a.test.ts": ["passed", "disabled"] }),
    },
  ],
  [
    "the Windows-only launcher test skipped on Windows",
    { runtime: report({ [jobObject]: ["skipped"] }) },
    "windows",
  ],
  [
    "a listed file skipped in another suite",
    { server: report({ [jobObject]: ["skipped"] }) },
  ],
  [
    "the Docker test skipped on Linux, where CI requires Docker",
    { runtime: report({ [docker]: ["skipped"], [jobObject]: ["skipped"] }) },
  ],
  [
    "a listed file that now passes on its system",
    {
      runtime: report({
        [jobObject]: ["passed"],
        "packages/runtime/src/a.test.ts": ["passed"],
      }),
    },
  ],
  [
    "a listed file missing from its suite",
    { runtime: report({ "packages/runtime/src/a.test.ts": ["passed"] }) },
  ],
  [
    "a missing report",
    { server: report({ "apps/server/test/a.test.ts": ["passed"] }) },
    "linux",
    ["server", "server-files"],
  ],
  [
    "a report nobody expected",
    {
      server: report({ "apps/server/test/a.test.ts": ["passed"] }),
      web: report({ "apps/web/src/a.test.ts": ["passed"] }),
    },
    "linux",
    ["server"],
  ],
];
for (const [name, entries, os = "linux", expected] of rejected) {
  test(`rejects ${name}`, () => {
    assert.notDeepEqual(problemsOf(entries, os, expected), [], name);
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
    ).problems,
    [
      "contracts: packages/contracts/src/b.test.ts did not run, though the suite selects it (scripts/test-suites.ts)",
    ]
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
    ).problems,
    [
      `process: ran ${alone}, which the suite does not select (scripts/test-suites.ts)`,
    ]
  );
});

test("rejects an intended exclusion that ran no test at all", () => {
  const relay = "packages/runtime/src/providers/relay.test.ts";
  const skippedOnWindows = Object.fromEntries(
    intendedExclusions
      .filter(
        (e) =>
          e.report === "runtime" &&
          e.systems.includes("windows") &&
          e.file !== relay
      )
      .map((e) => [e.file, ["skipped"]])
  );
  const runtime = {
    "packages/runtime/src/a.test.ts": ["passed"],
    [jobObject]: ["passed"],
    ...skippedOnWindows,
    [relay]: [],
  };
  const files = Object.keys(runtime);
  assert.deepEqual(
    judgeReports(reportsOf({ runtime: report(runtime) }), {
      os: "windows",
      expected: ["runtime"],
      files,
    }).problems,
    [
      `runtime: ${relay} is listed as skipped on windows but recorded no test; a skipped file still reports its skipped tests`,
    ]
  );
});

test("rejects an unknown system and names the system of this computer", () => {
  assert.throws(
    () => judgeReports(reportsOf({}), { os: "aix", expected: [], files: [] }),
    /unknown system "aix"/
  );
  assert.equal(systemOf("linux"), "linux");
  assert.equal(systemOf("darwin"), "macos");
  assert.equal(systemOf("win32"), "windows");
  assert.throws(() => systemOf("aix"), /aix/);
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

/**
 * 검사기 한 번(check-test-reports.mjs와 그것이 띄우는 git, 트리)의 상한: 파일 목록 git 한 번(`fileListMs`)과 검사기 자기
 * 몫(`childCommandMs`). 보고서를 못 읽거나 인수·묶음 이름을 거절하는 실행은 git 전에 끝나지만 같은 도움으로 돌려 같은 상한을 쓴다.
 */
const checkerLimitMs = fileListMs + childCommandMs;
/** 검사기 시험의 검사기 실행 횟수: 판정 여섯 번과 보고 폴더 없는 장면 두 번. */
const checkerRuns = 8;
const runsTestMs = (limitMs, runs) =>
  folderMakeMs +
  runs * ownedTreeRunMs(limitMs) +
  ownedTreeRunOwner(limitMs).stopTimeoutMs +
  folderRemoveMs +
  outerMarginMs;

test(
  "fails the command for a rejected, unreadable or unnamed report, prints the counts and marks the folder judged",
  { timeout: runsTestMs(checkerLimitMs, checkerRuns) },
  () =>
    withOwner(async (owner) => {
      const dir = await owner.within(
        owner.make("test-reports-"),
        folderMakeMs,
        "the test-reports folder was not made"
      );
      const runWith = async (reports, ...args) => {
        const result = await ownedTreeRun(
          owner,
          {
            command: [process.execPath, checker],
            args,
            cwd: root,
            env: { ...process.env, BABOJUBOT_TEST_REPORTS: reports },
            limitMs: checkerLimitMs,
          },
          "the test-report checker"
        );
        return { ...result, status: result.code };
      };
      const run = (...args) => runWith(dir, ...args);
      const contracts = fullReport("contracts");
      writeFileSync(
        path.join(dir, "contracts.json"),
        JSON.stringify(contracts)
      );
      const ok = await run("--expect", "contracts");
      assert.equal(ok.status, 0, ok.stderr);
      assert.match(
        ok.stdout,
        new RegExp(
          `^contracts: ${contracts.testResults.length} files, ${contracts.testResults.length} tests, ${contracts.testResults.length} passed`,
          "m"
        )
      );
      assert.match(
        readFileSync(path.join(dir, judgedMarker), "utf8"),
        /contracts/
      );
      const [dropped, ...kept] = contracts.testResults;
      writeFileSync(
        path.join(dir, "contracts.json"),
        JSON.stringify({ testResults: kept })
      );
      const missingFile = await run("--expect", "contracts");
      assert.equal(missingFile.status, 1);
      assert.match(
        missingFile.stderr,
        new RegExp(
          `contracts: ${path
            .relative(root, dropped?.name ?? "")
            .split(path.sep)
            .join("/")
            .replaceAll(".", "\\.")} did not run`
        )
      );
      writeFileSync(
        path.join(dir, "contracts.json"),
        JSON.stringify(contracts)
      );
      writeFileSync(
        path.join(dir, "core.json"),
        JSON.stringify(fullReport("core", ["skipped"]))
      );
      const skippedOnly = await run("--expect", "contracts,core");
      assert.equal(skippedOnly.status, 1);
      assert.match(
        skippedOnly.stderr,
        /^core: packages\/core\/.* passed no test/m
      );
      writeFileSync(path.join(dir, "core.json"), "not json");
      const unreadable = await run("--expect", "contracts,core");
      assert.equal(unreadable.status, 1);
      assert.match(unreadable.stderr, /cannot read test report .*core\.json/);
      assert.equal((await run()).status, 1);
      const unknown = await run("--expect", "contracts,no-such-suite");
      assert.notEqual(unknown.status, 0);
      assert.match(unknown.stderr, /unknown test suite "no-such-suite"/);
      const empty = await runWith(
        path.join(dir, "never-made"),
        "--expect",
        "server,web"
      );
      assert.equal(empty.status, 1, empty.stderr);
      assert.match(empty.stderr, /^server: no test report$/m);
      assert.match(empty.stderr, /^web: no test report$/m);
      const noFolder = await runWith("", "--expect", "server");
      assert.equal(noFolder.status, 1);
      assert.match(noFolder.stderr, /BABOJUBOT_TEST_REPORTS/);
    }, ownedTreeRunOwner(checkerLimitMs))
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

/**
 * 실행기 한 번(드라이버 node와 그것이 띄우는 시험 파일 프로세스, 트리)의 상한. node:test의 `run`에는 이름 있는 상한이 없어 차례로
 * 거치는 프로그램마다 `childCommandMs`를 더한다: 드라이버 자기 몫과 입력 파일 하나의 프로세스(이 시험은 실행마다 파일을 하나만 준다).
 */
const driverLimitMs = 2 * childCommandMs;
/** 실행기 시험의 실행 횟수: 통과·도움 모듈·건너뜀·실패·미완성·없는 파일·보고 폴더 없음·보고서 필수·판정 뒤. */
const driverRuns = 9;

test(
  "runs node:test files, keeps their exit code and writes a report the checker reads",
  { timeout: runsTestMs(driverLimitMs, driverRuns) },
  () =>
    withOwner(async (owner) => {
      const dir = await owner.within(
        owner.make("test-reports-"),
        folderMakeMs,
        "the test-reports folder was not made"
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
            limitMs: driverLimitMs,
          },
          "the node:test runner"
        );
        return { ...result, status: result.code };
      };
      const run = (name, ...files) => runIn(childEnv(dir), name, ...files);
      const passing = await run("fixture-pass", "passes.test.mjs");
      assert.equal(passing.status, 0, passing.stderr);
      assert.match(passing.stdout, /✔ adds/);
      const written = JSON.parse(
        readFileSync(path.join(dir, "fixture-pass.json"), "utf8")
      );
      assert.deepEqual(
        written.testResults.map((file) => [
          path.basename(file.name),
          file.assertionResults.map((t) => [t.fullName, t.status]),
        ]),
        [
          [
            "passes.test.mjs",
            [
              ["adds", "passed"],
              ["group > nested", "passed"],
              ["skipped on purpose", "skipped"],
            ],
          ],
        ]
      );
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
      assert.equal(throughHelper.status, 0, throughHelper.stderr);
      assert.deepEqual(
        JSON.parse(
          readFileSync(path.join(dir, "fixture-helper.json"), "utf8")
        ).testResults.map((file) => [
          file.name,
          file.assertionResults.map((t) => [t.fullName, t.status]),
        ]),
        [[wrappedFile, [["through a helper", "passed"]]]]
      );
      // 시험이 모두 건너뛰어져도 node:test는 0으로 끝난다. 그 보고서를 검사기가 거부한다.
      const skipped = await run("fixture-skip", "skips.test.mjs");
      assert.equal(skipped.status, 0, skipped.stderr);
      const failing = await run("fixture-fail", "fails.test.mjs");
      assert.equal(failing.status, 1);
      assert.deepEqual(
        JSON.parse(
          readFileSync(path.join(dir, "fixture-fail.json"), "utf8")
        ).testResults.map((file) =>
          file.assertionResults.map((t) => [t.fullName, t.status])
        ),
        [[["breaks", "failed"]]]
      );
      // 미완성 표시(todo)는 lint가 시험 코드에서 막으므로 저장소의 시험 입력에 두지 않고 여기서 만든다. `node --test`와 달리 todo 시험의
      // 실패도 실행을 실패시키고, 보고서에는 todo로 남겨 검사기가 거부한다.
      const unfinished = path.join(dir, "unfinished.test.mjs");
      writeFileSync(
        unfinished,
        `import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("adds", () => {\n  assert.equal(1 + 1, 2);\n});\ntest("breaks while unfinished", { todo: "this check shows a todo" }, () => {\n  assert.equal(1 + 1, 3);\n});\n`
      );
      const todo = await run(
        "fixture-todo",
        path.relative(fixtures, unfinished)
      );
      assert.equal(todo.status, 1, todo.stdout);
      assert.deepEqual(
        JSON.parse(
          readFileSync(path.join(dir, "fixture-todo.json"), "utf8")
        ).testResults.map((file) =>
          file.assertionResults.map((t) => [t.fullName, t.status])
        ),
        [
          [
            ["adds", "passed"],
            ["breaks while unfinished", "todo"],
          ],
        ]
      );
      const missing = await run("fixture-missing", "missing.test.mjs");
      assert.equal(missing.status, 1);
      const judged = JSON.parse(
        readFileSync(path.join(dir, "fixture-skip.json"), "utf8")
      );
      const skipFile = path
        .relative(root, path.join(fixtures, "skips.test.mjs"))
        .split(path.sep)
        .join("/");
      assert.match(
        judgeReports(reportsOf({ boot: judged }), {
          os: "linux",
          expected: [],
          files: [skipFile],
        }).problems.join("\n"),
        /boot: report this job did not expect/
      );
      // 보고 폴더가 없으면(로컬) 보고서를 남기지 않고 줄 보고만 낸다.
      const local = await runIn(
        childEnv(""),
        "fixture-local",
        "passes.test.mjs"
      );
      assert.equal(local.status, 0, local.stderr);
      assert.equal(existsSync(path.join(dir, "fixture-local.json")), false);
      const unreported = await runIn(
        { ...childEnv(""), BABOJUBOT_REQUIRE_TEST_REPORTS: "1" },
        "fixture-unreported",
        "passes.test.mjs"
      );
      assert.notEqual(unreported.status, 0);
      assert.match(
        unreported.stderr,
        /test suite fixture-unreported runs where CI requires a report/
      );
      assert.doesNotMatch(unreported.stdout, /✔ adds/);
      // 그 job의 판정이 끝난 뒤에 남긴 보고서는 아무도 판정하지 않는다.
      writeFileSync(path.join(dir, judgedMarker), "judged\n");
      const afterJudging = await run("fixture-late", "passes.test.mjs");
      assert.notEqual(afterJudging.status, 0);
      assert.match(
        afterJudging.stderr,
        /test suite fixture-late runs after this job's reports were judged/
      );
    }, ownedTreeRunOwner(driverLimitMs))
);

test("prints the runner's usage failure for a file outside the suite or a suite that is not node:test, and ends with 1", () => {
  /** @param {string[]} args */
  const usageRun = (args) => {
    const result = spawnSync(process.execPath, [runner, ...args], {
      timeout: childCommandMs,
      killSignal: "SIGKILL",
      encoding: "utf8",
      env: childEnv(""),
    });
    assert.ifError(result.error);
    return {
      status: result.status,
      signal: result.signal,
      stderr: result.stderr,
    };
  };
  assert.deepEqual(
    {
      outside: usageRun(["check-rules", "scripts/gh-post.test.mjs"]),
      vitest: usageRun(["core"]),
    },
    {
      outside: {
        status: 1,
        signal: null,
        stderr: renderUsage({
          code: "NOT_IN_SUITE",
          suite: "check-rules",
          file: "scripts/gh-post.test.mjs",
        }),
      },
      vitest: {
        status: 1,
        signal: null,
        stderr: renderUsage({ code: "NOT_NODE", suite: "core" }),
      },
    }
  );
});
