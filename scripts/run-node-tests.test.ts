import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import "@babojubot/process/launcher-setup-node";
import { ownedTest } from "@babojubot/process/owned-test";
import { ownedTreeRun } from "@babojubot/process/test-cleanup";
import { missingOn, testSystem } from "@babojubot/process/test-needs";
import {
  nodeTestMs,
  runnerTestMs,
  stageTierMs,
  suiteContextVariable,
} from "@babojubot/process/test-tiers";
import {
  NodeRunUsage,
  nodeRunOptions,
  nodeRunPlan,
  renderUsage,
  reportTarget,
  suiteEnv,
  type UsageDetail,
} from "./run-node-tests.mjs";
import {
  judgedMarker,
  ReportRefused,
  renderRefusal,
  suiteNamed,
  type ReportRefusal,
} from "./test-suites.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runner = fileURLToPath(new URL("./run-node-tests.mjs", import.meta.url));
const fixtures = fileURLToPath(
  new URL("./fixtures/test-reports/", import.meta.url)
);

type Report = {
  testResults: {
    name: string;
    assertionResults: { title: string; fullName: string; status: string }[];
    diagnostics?: string[];
  }[];
};
const isReport = (value: unknown): value is Report =>
  typeof value === "object" &&
  value !== null &&
  Array.isArray((value as { testResults?: unknown }).testResults);

const planned = (name: string) => {
  const suite = suiteNamed(name);
  assert.ok(suite.runner === "node", name);
  return {
    name,
    files: suite.files,
    context: { name, tier: suite.tier, owner: suite.owner },
    part: false,
  };
};

const usageOf = (args: string[]): unknown => {
  try {
    nodeRunPlan(args);
  } catch (error) {
    if (error instanceof NodeRunUsage) return error.detail;
    throw error;
  }
  return undefined;
};

test("plans a suite by name, a comma list in its order, and a part of one suite", () => {
  assert.deepEqual(nodeRunPlan(["check-rules"]), [planned("check-rules")]);
  assert.deepEqual(nodeRunPlan(["check-agents,check-rules"]), [
    planned("check-agents"),
    planned("check-rules"),
  ]);
  const [file] = planned("check-scripts").files;
  assert.ok(file);
  assert.deepEqual(nodeRunPlan(["check-scripts", file]), [
    { ...planned("check-scripts"), files: [file], part: true },
  ]);
});

test("refuses a run plan without a suite, with an unknown suite, a suite that is not node:test, named twice, a list with files, or a file outside the suite", () => {
  assert.deepEqual(
    {
      none: usageOf([]),
      unknown: usageOf(["check-nothing"]),
      trailingComma: usageOf(["check-rules,"]),
      vitest: usageOf(["core"]),
      twice: usageOf(["check-rules,check-rules"]),
      listWithFiles: usageOf([
        "check-rules,check-agents",
        "scripts/lint-rules.test.mjs",
      ]),
      outside: usageOf(["check-rules", "scripts/gh-post.test.mjs"]),
    },
    {
      none: { code: "NO_SUITE" },
      unknown: { code: "UNKNOWN_SUITE", suite: "check-nothing" },
      trailingComma: { code: "UNKNOWN_SUITE", suite: "" },
      vitest: { code: "NOT_NODE", suite: "core" },
      twice: { code: "REPEATED", suite: "check-rules" },
      listWithFiles: { code: "LIST_WITH_FILES" },
      outside: {
        code: "NOT_IN_SUITE",
        suite: "check-rules",
        file: "scripts/gh-post.test.mjs",
      },
    }
  );
});

const usage =
  "usage: node scripts/run-node-tests.mjs <suite>[,<suite>...] | <suite> <file>... (files come from scripts/test-suites.ts)";

const usageLines: {
  [code in UsageDetail["code"]]: {
    detail: UsageDetail & { code: code };
    text: string;
  };
} = {
  NO_SUITE: { detail: { code: "NO_SUITE" }, text: "no test suite is named" },
  LIST_WITH_FILES: {
    detail: { code: "LIST_WITH_FILES" },
    text: "files can follow one test suite, not a list",
  },
  UNKNOWN_SUITE: {
    detail: { code: "UNKNOWN_SUITE", suite: "check-rules" },
    text: 'scripts/test-suites.ts has no test suite named "check-rules"',
  },
  REPEATED: {
    detail: { code: "REPEATED", suite: "check-rules" },
    text: "test suite check-rules is named twice",
  },
  NOT_NODE: {
    detail: { code: "NOT_NODE", suite: "check-rules" },
    text: "test suite check-rules is not a node:test suite",
  },
  NOT_IN_SUITE: {
    detail: { code: "NOT_IN_SUITE", suite: "check-rules", file: "a.test.mjs" },
    text: "a.test.mjs is not a file of test suite check-rules",
  },
};

test("renders each run plan refusal as its reason and the usage line", () => {
  const entries = Object.values(usageLines);
  for (const { detail, text } of entries) {
    assert.equal(renderUsage(detail), `${text}\n${usage}\n`, detail.code);
    const refused = new NodeRunUsage(detail);
    assert.equal(refused.name, "NodeRunUsage");
    assert.equal(refused.message, text, detail.code);
    assert.deepEqual(refused.detail, detail);
  }
  const texts = entries.map(({ text }) => text);
  assert.equal(new Set(texts).size, texts.length);
});

const refusalLines: {
  [code in ReportRefusal["code"]]: {
    detail: Extract<ReportRefusal, { code: code }>;
    text: string;
  };
} = {
  REPORT_FOLDER_MISSING: {
    detail: { code: "REPORT_FOLDER_MISSING", suite: "check-rules" },
    text: "test suite check-rules runs where CI requires a report (BABOJUBOT_REQUIRE_TEST_REPORTS=1) but no report folder is given (BABOJUBOT_TEST_REPORTS); run it in a job that gives one and checks the counts (scripts/check-test-reports.mjs)",
  },
  REPORTS_JUDGED: {
    detail: {
      code: "REPORTS_JUDGED",
      suite: "check-rules",
      marker: "/reports/judged",
    },
    text: "test suite check-rules runs after this job's reports were judged (/reports/judged); run it before the job's \"Check test counts\" step",
  },
  PART_WITH_REPORTS: {
    detail: { code: "PART_WITH_REPORTS", suite: "check-rules" },
    text: "a part of test suite check-rules runs where reports are collected (BABOJUBOT_TEST_REPORTS); run the whole suite there, or the part where no report folder is given",
  },
};

test("renders each report refusal of a suite as its stderr text", () => {
  const entries = Object.values(refusalLines);
  for (const { detail, text } of entries) {
    assert.equal(renderRefusal(detail), `${text}\n`, detail.code);
    const refused = new ReportRefused(detail);
    assert.equal(refused.name, "ReportRefused");
    assert.equal(refused.message, text, detail.code);
    assert.equal(refused.code, detail.code);
    assert.deepEqual(refused.detail, detail);
  }
  const texts = entries.map(({ text }) => text);
  assert.equal(new Set(texts).size, texts.length);
});

test("gives each test file process the suite context it runs, never one it inherited", () => {
  const context = planned("check-rules").context;
  const inherited = {
    PATH: "kept",
    [suiteContextVariable]: JSON.stringify({ name: "elsewhere" }),
  };
  assert.deepEqual(suiteEnv(inherited, context), {
    PATH: "kept",
    [suiteContextVariable]: JSON.stringify(context),
  });
  assert.deepEqual(suiteEnv(inherited, undefined), { PATH: "kept" });
});

test("gives a test without its own limit the quick tier's runner limit", () => {
  const context = planned("check-rules").context;
  const options = nodeRunOptions(["a.test.mjs"], context);
  assert.deepEqual(options, {
    files: ["a.test.mjs"],
    concurrency: true,
    timeout: runnerTestMs("quick"),
    env: suiteEnv(process.env, context),
  });
});

ownedTest(
  "checks the report policy before any run, and runs a part of a suite only where no report is collected",
  "quick",
  async (owner) => {
    const open = await owner.within(
      owner.make("node-reports-"),
      "SCRIPT_TEST_FOLDER"
    );
    const judged = await owner.within(
      owner.make("node-judged-"),
      "SCRIPT_TEST_FOLDER"
    );
    const marker = path.join(judged, judgedMarker);
    writeFileSync(marker, "judged\n");
    const outcome = (part: boolean, env: NodeJS.ProcessEnv): unknown => {
      try {
        return { folder: reportTarget({ name: "check-rules", part }, env) };
      } catch (error) {
        if (error instanceof ReportRefused)
          return {
            name: error.name,
            code: error.code,
            detail: error.detail,
          };
        throw error;
      }
    };
    const required = { BABOJUBOT_REQUIRE_TEST_REPORTS: "1" };
    assert.deepEqual(
      {
        partRequiredWithoutFolder: outcome(true, required),
        partRequiredWithFolder: outcome(true, {
          ...required,
          BABOJUBOT_TEST_REPORTS: open,
        }),
        partAfterJudging: outcome(true, { BABOJUBOT_TEST_REPORTS: judged }),
        partWithFolder: outcome(true, { BABOJUBOT_TEST_REPORTS: open }),
        partLocal: outcome(true, {}),
        wholeRequiredWithoutFolder: outcome(false, required),
        wholeAfterJudging: outcome(false, { BABOJUBOT_TEST_REPORTS: judged }),
        wholeWithFolder: outcome(false, { BABOJUBOT_TEST_REPORTS: open }),
        wholeLocal: outcome(false, {}),
      },
      {
        partRequiredWithoutFolder: {
          name: "ReportRefused",
          code: "REPORT_FOLDER_MISSING",
          detail: { code: "REPORT_FOLDER_MISSING", suite: "check-rules" },
        },
        partRequiredWithFolder: {
          name: "ReportRefused",
          code: "PART_WITH_REPORTS",
          detail: { code: "PART_WITH_REPORTS", suite: "check-rules" },
        },
        partAfterJudging: {
          name: "ReportRefused",
          code: "REPORTS_JUDGED",
          detail: { code: "REPORTS_JUDGED", suite: "check-rules", marker },
        },
        partWithFolder: {
          name: "ReportRefused",
          code: "PART_WITH_REPORTS",
          detail: { code: "PART_WITH_REPORTS", suite: "check-rules" },
        },
        partLocal: { folder: undefined },
        wholeRequiredWithoutFolder: {
          name: "ReportRefused",
          code: "REPORT_FOLDER_MISSING",
          detail: { code: "REPORT_FOLDER_MISSING", suite: "check-rules" },
        },
        wholeAfterJudging: {
          name: "ReportRefused",
          code: "REPORTS_JUDGED",
          detail: { code: "REPORTS_JUDGED", suite: "check-rules", marker },
        },
        wholeWithFolder: { folder: open },
        wholeLocal: { folder: undefined },
      }
    );
  }
);

ownedTest(
  "runs every suite of a list after one fails with the context it plans, never an inherited one, writes each report and fails the run",
  "process",
  async (owner) => {
    const dir = await owner.within(
      owner.make("node-runs-"),
      "SCRIPT_TEST_FOLDER"
    );
    // node:test의 run은 부모의 실행 인수(`-e` 등)를 시험 파일 프로세스에 물려주므로, 코드 글이 아니라 파일로 실행기를 부른다.
    const driver = path.join(dir, "driver.mjs");
    writeFileSync(
      driver,
      `import { runNodeSuites } from ${JSON.stringify(pathToFileURL(runner).href)};\nawait runNodeSuites(JSON.parse(process.argv[2]));\n`
    );
    const owners = { test: true, suite: false };
    const suite = (
      name: string,
      file: string,
      tier?: "quick" | "process" | "system"
    ) => ({
      name,
      files: [path.join(fixtures, file)],
      context: tier === undefined ? undefined : { name, tier, owner: owners },
      part: false,
    });
    const {
      NODE_TEST_CONTEXT: _context,
      BABOJUBOT_REQUIRE_TEST_REPORTS: _required,
      ...env
    } = process.env;
    const result = await ownedTreeRun(
      owner,
      {
        command: [process.execPath, driver],
        args: [
          JSON.stringify([
            suite("fixture-fail", "fails.test.mjs"),
            suite("fixture-pass", "passes.test.mjs"),
            suite("fixture-owned", "owned.test.ts", "process"),
            suite("fixture-low", "owned.test.ts", "quick"),
            suite("fixture-bare", "owned.test.ts"),
          ]),
        ],
        cwd: root,
        env: {
          ...env,
          BABOJUBOT_TEST_REPORTS: dir,
          // 물려받으면 문맥 없는 스위트의 소유자 시험이 통과한다.
          [suiteContextVariable]: JSON.stringify({
            name: "inherited",
            tier: "system",
            owner: owners,
          }),
        },
        limitMs: stageTierMs.step,
      },
      "the node:test runner"
    );
    const report = (name: string): unknown => {
      const parsed: unknown = JSON.parse(
        readFileSync(path.join(dir, `${name}.json`), "utf8")
      );
      assert.ok(isReport(parsed), name);
      return {
        ...parsed,
        testResults: parsed.testResults.map((file) =>
          file.diagnostics === undefined
            ? file
            : {
                ...file,
                diagnostics: file.diagnostics.map((each): unknown =>
                  JSON.parse(each)
                ),
              }
        ),
      };
    };
    const system = testSystem();
    const missingNeed = {
      need: missingOn("windows-job", system)
        ? "windows-job"
        : "posix-tree-cleanup",
      system,
    };
    const refused = (code: string) => ({
      tier: "process",
      runnerMs: nodeTestMs("process"),
      failures: [code],
    });
    assert.deepEqual(
      {
        code: result.code,
        signal: result.signal,
        stderr: result.stderr,
        fail: report("fixture-fail"),
        pass: report("fixture-pass"),
        owned: report("fixture-owned"),
        low: report("fixture-low"),
        bare: report("fixture-bare"),
      },
      {
        code: 1,
        signal: null,
        stderr: "",
        fail: {
          testResults: [
            {
              name: path.join(fixtures, "fails.test.mjs"),
              assertionResults: [
                { title: "breaks", fullName: "breaks", status: "failed" },
              ],
            },
          ],
        },
        pass: {
          testResults: [
            {
              name: path.join(fixtures, "passes.test.mjs"),
              assertionResults: [
                { title: "adds", fullName: "adds", status: "passed" },
                {
                  title: "nested",
                  fullName: "group > nested",
                  status: "passed",
                },
                {
                  title: "skipped on purpose",
                  fullName: "skipped on purpose",
                  status: "skipped",
                  meta: { missingNeed },
                },
              ],
            },
          ],
        },
        owned: {
          testResults: [
            {
              name: path.join(fixtures, "owned.test.ts"),
              assertionResults: [
                {
                  title: "a process test",
                  fullName: "a process test",
                  status: "passed",
                },
              ],
            },
          ],
        },
        low: {
          testResults: [
            {
              name: path.join(fixtures, "owned.test.ts"),
              assertionResults: [
                {
                  title: "a process test",
                  fullName: "a process test",
                  status: "failed",
                },
              ],
              diagnostics: [refused("SUITE_TIER")],
            },
          ],
        },
        bare: {
          testResults: [
            {
              name: path.join(fixtures, "owned.test.ts"),
              assertionResults: [
                {
                  title: "a process test",
                  fullName: "a process test",
                  status: "failed",
                },
              ],
              diagnostics: [refused("SUITE_UNDECLARED")],
            },
          ],
        },
      }
    );
  }
);
