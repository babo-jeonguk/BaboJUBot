import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  isJsonObject,
  isListOf,
  isObjectOf,
  isText,
  readJson,
} from "./json-read-support.ts";
import { testFolders } from "./test-folders.ts";
import { missingOn, testSystem } from "./test-needs-support.ts";
import { bodyTierMs, stageTierMs } from "./test-tiers.ts";
import { bodyEndedLine, readyLine } from "./vitest-adapter-run/stage-lines.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 자식 실행이 보고서를 쓸 폴더를 만드는 단계. */
    VITEST_CHILD_FOLDER: Record<string, never>;
    /** 자식 실행이 시험을 시작하기까지. */
    VITEST_CHILD_READY: Record<string, never>;
    /** 자식 시험의 본문이 끝나기까지. 자식의 러너 시한이 이 안에서 선다. */
    VITEST_CHILD_BODY: Record<string, never>;
    /** 자식 시험의 정리와 자식 실행의 종료. */
    VITEST_CHILD_EXIT: Record<string, never>;
    /** 자식 실행이 쓴 보고서를 읽는 단계. */
    VITEST_CHILD_REPORT: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

const vitestCli = path.join(
  path.dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
  "vitest.mjs"
);
const childConfig = fileURLToPath(
  new URL("./vitest-adapter-run/vitest.config.ts", import.meta.url)
);

const isChildReport = isObjectOf({
  testResults: isListOf(
    isObjectOf({
      assertionResults: isListOf(
        isObjectOf({
          title: isText,
          fullName: isText,
          status: isText,
          failureMessages: isListOf(isText),
          meta: isJsonObject,
        })
      ),
    })
  ),
});

/** 자식 vitest로 시험 파일 하나를 돌린다. 준비 → 본문 → 정리·종료를 단계로 기다리고 보고서의 시험마다 상태·실패 수·기록을 돌려준다. */
async function childRun(file: string) {
  const folder = await owner.within(
    owner.make("vitest-adapter-"),
    "VITEST_CHILD_FOLDER"
  );
  const report = path.join(folder, "report.json");
  const output: string[] = [];
  const child = owner.ownChild(() =>
    spawn(process.execPath, [vitestCli, "run", "--config", childConfig, file], {
      cwd: path.dirname(childConfig),
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        ADAPTER_REPORT: report,
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
  );
  child.stderr.on("data", (chunk: Buffer) => output.push(String(chunk)));
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line: string) => output.push(line));
  const ready = owner.observe(lines, "line", {
    until: ([line]) => line === readyLine,
  });
  const bodyEnded = owner.observe(lines, "line", {
    until: ([line]) => line === bodyEndedLine,
  });
  const closed = owner.observe(child, "close");
  await owner.wait(ready, "VITEST_CHILD_READY", { cap: stageTierMs.boot });
  await owner.wait(bodyEnded, "VITEST_CHILD_BODY", { cap: stageTierMs.boot });
  const [code] = await owner.wait(closed, "VITEST_CHILD_EXIT", {
    cap: bodyTierMs.process,
  });
  const { testResults } = readJson(
    await owner.step("VITEST_CHILD_REPORT", () => readFile(report, "utf8")),
    isChildReport,
    report
  );
  return {
    code,
    output: output.join("\n"),
    tests: testResults.flatMap(({ assertionResults }) =>
      assertionResults.map(({ title, status, failureMessages, meta }) => ({
        title,
        status,
        failures: failureMessages.length,
        round: meta.testRound,
        received: meta.received,
      }))
    ),
    skips: testResults.flatMap(({ assertionResults }) =>
      assertionResults.map(({ fullName, status, meta }) => ({
        test: fullName,
        status,
        record: meta.missingNeed,
        cases: meta.cases,
      }))
    ),
  };
}

// 실제 러너 시한(65 s)이나 티어 예산(60 s)을 기다리는 길들이라 한 시험에서 자식들을 함께 돌린다.
it("records the failure of its tier for a test past its budget, whether it waited in a stage or not and whether its round failed it", async () => {
  const runs = await Promise.all(
    [
      "stuck-body.check.ts",
      "stuck-hook.check.ts",
      "in-stage.check.ts",
      "hook-stage.check.ts",
      "caught-budget.check.ts",
    ].map(childRun)
  );
  const round = (waiting: { code: string; progress: string }[]) => ({
    tier: "quick",
    runnerMs: 65_000,
    budget: { ms: 60_000, stages: { waiting, inProgress: [] } },
    failures: [],
  });
  const inStage = round([
    { code: "ADAPTER_NEVER_SIGNALLED", progress: "none" },
  ]);
  // 자식의 본문이나 hook이 실제로 받은 실패: 회차의 기록은 기한이 지났음을, 이것은 받은 것이 그 기한의 실패였음을 보인다.
  const received = { budget: "test", tier: "quick", ms: 60_000 };
  const failed = (
    title: string,
    failures: number,
    recorded: unknown,
    receivedBudget?: unknown
  ) => ({
    code: 1,
    tests: [
      {
        title,
        status: "failed",
        failures,
        round: recorded,
        received: receivedBudget,
      },
    ],
  });
  expect(
    runs.map(({ code, tests }) => ({ code, tests })),
    runs.map(({ output }) => output).join("\n")
  ).toEqual([
    failed("stays outside any stage past its tier", 2, round([])),
    failed("never starts its body", 2, round([])),
    failed("waits in a stage past its tier", 1, inStage, received),
    failed(
      "never starts its body after a stage in its hook",
      1,
      inStage,
      received
    ),
    failed(
      "ends with another failure after catching its tier's failure",
      1,
      inStage,
      received
    ),
  ]);
});

it("refuses a test whose runner timeout is not its tier's", async () => {
  const run = await childRun("runner-timeout.check.ts");
  const refused = {
    tier: "quick",
    runnerMs: 65_000,
    failures: ["RUNNER_STATE"],
  };
  expect({ code: run.code, tests: run.tests }, run.output).toEqual({
    code: 1,
    tests: [
      {
        title: "is declared before its owner",
        status: "failed",
        failures: 1,
        round: refused,
      },
      {
        title: "sets its own timeout",
        status: "failed",
        failures: 1,
        round: refused,
      },
      {
        title: "keeps the tier's timeout",
        status: "passed",
        failures: 0,
        round: undefined,
      },
    ],
  });
});

it("refuses every test of a file whose tier is larger than its suite's and records why", async () => {
  const run = await childRun("suite-tier.check.ts");
  expect({ code: run.code, tests: run.tests }, run.output).toEqual({
    code: 1,
    tests: [
      {
        title: "runs a process file in a quick suite",
        status: "failed",
        failures: 1,
        round: { tier: "process", runnerMs: 305_000, failures: ["SUITE_TIER"] },
      },
    ],
  });
});

it("records what a skipped test lacked, keeping the outer group's record when the test's own need is met", async () => {
  const run = await childRun("needs.check.ts");
  const system = testSystem();
  const missing = {
    need: missingOn("windows-job", system)
      ? "windows-job"
      : "posix-tree-cleanup",
    system,
  };
  const ran = (test: string) => ({ test, status: "passed" });
  const lacked = (test: string) => ({
    test,
    status: "skipped",
    record: missing,
  });
  expect({ code: run.code, skips: run.skips }, run.output).toEqual({
    code: 0,
    skips: [
      ran("outer present inner present"),
      lacked("outer present inner absent"),
      lacked("outer absent inner present"),
      lacked("outer absent inner absent"),
      lacked("outer absent row a"),
      lacked("outer absent row b"),
      lacked("row a"),
      lacked("row b"),
      {
        test: "a case the volume lacks",
        status: "skipped",
        cases: [
          { id: "C01", outcome: "pass", detail: "" },
          { id: "C02", outcome: "n/a", detail: "no links" },
        ],
      },
    ],
  });
});
