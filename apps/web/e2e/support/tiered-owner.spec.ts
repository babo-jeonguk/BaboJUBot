import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import {
  missingOn,
  readSkipText,
  testSystem,
} from "@babojubot/process/test-needs";
import { runnerTestMs } from "@babojubot/process/test-support";
import { combine, judge } from "../../../../scripts/check-e2e-report.mjs";
import { e2eStepCommand } from "../../../../scripts/e2e-step.ts";
import { requires } from "./needs.ts";
import { test } from "./owner.ts";
import { resultsOf, runPlaywright } from "./playwright-run.ts";
import { suiteMetadata } from "./suite-context.ts";

const childConfig = fileURLToPath(
  new URL("./tiered-owner-run/playwright.config.ts", import.meta.url)
);

/** 안쪽 Playwright로 시험 파일 하나를 돌려 시험마다 상태·실패 수·기록을 돌려준다. */
async function childRun(
  owner: TieredOwner,
  file: string,
  suite: unknown = suiteMetadata("e2e").testSuite
) {
  const { code, output, report } = await runPlaywright(owner, {
    config: childConfig,
    prefix: "TIERED_OWNER_RUN_",
    env: (): Record<string, string> =>
      suite === null ? {} : { TIERED_OWNER_RUN_SUITE: JSON.stringify(suite) },
    args: [file],
  });
  return {
    code,
    output,
    // 안쪽 실행은 다시 시도하지 않으므로 시험 하나에 결과 하나다.
    tests: resultsOf(report.suites).flatMap(({ title, results }) =>
      results.map(({ status, errors, annotations }) => ({
        title,
        status,
        errors: errors.length,
        round: annotations
          .filter(({ type }) => type === "test-round")
          .map(({ description }): unknown => JSON.parse(description ?? "null")),
        received: annotations
          .filter(({ type }) => type === "received")
          .map(({ description }): unknown => JSON.parse(description ?? "null")),
      }))
    ),
  };
}

// 티어 예산(60 s)을 실제로 기다리는 두 길이라 한 시험에서 자식 둘을 함께 돌린다.
test("records its tier's failure from its owner's own cleanup slot for a test past its budget, whether it waited in a stage or not", async ({
  owner,
}) => {
  const runs = await Promise.all(
    ["stuck-body.check.ts", "in-stage.check.ts"].map((file) =>
      childRun(owner, file)
    )
  );
  const round = (waiting: { code: string; progress: string }[]) => [
    {
      tier: "quick",
      runnerMs: 65_000,
      budget: { ms: 60_000, stages: { waiting, inProgress: [] } },
      failures: [],
    },
  ];
  expect(
    runs.map(({ code, tests }) => ({ code, tests })),
    runs.map(({ output }) => output).join("\n")
  ).toEqual([
    {
      code: 1,
      tests: [
        {
          title: "stays outside any stage past its tier",
          status: "timedOut",
          errors: 2,
          round: round([]),
          received: [],
        },
      ],
    },
    {
      code: 1,
      tests: [
        {
          title: "waits in a stage past its tier",
          status: "failed",
          errors: 1,
          round: round([{ code: "TIERED_NEVER_SIGNALLED", progress: "none" }]),
          // 본문이 실제로 받은 실패: 회차의 기록은 기한이 지났음을, 이것은 받은 것이 그 기한의 실패였음을 보인다.
          received: [{ budget: "test", tier: "quick", ms: 60_000 }],
        },
      ],
    },
  ]);
});

test("refuses at its cleanup a test whose runner timeout is not its tier's", async ({
  owner,
}) => {
  const run = await childRun(owner, "runner-timeout.check.ts");
  expect({ code: run.code, tests: run.tests }, run.output).toEqual({
    code: 1,
    tests: [
      {
        title: "changes its own timeout",
        status: "failed",
        errors: 1,
        round: [
          { tier: "quick", runnerMs: 65_000, failures: ["RUNNER_STATE"] },
        ],
        received: [],
      },
      {
        title: "keeps the tier's timeout",
        status: "passed",
        errors: 0,
        round: [],
        received: [],
      },
    ],
  });
});

test("refuses before its body a test whose suite declares no context or a smaller tier", async ({
  owner,
}) => {
  const smaller = {
    name: "smaller",
    tier: "quick",
    owner: { test: true, suite: true },
  };
  const runs = await Promise.all(
    [null, smaller].map((suite) => childRun(owner, "refused.check.ts", suite))
  );
  expect(
    runs.map(({ code, tests }) => ({ code, tests })),
    runs.map(({ output }) => output).join("\n")
  ).toEqual(
    ["SUITE_UNDECLARED", "SUITE_TIER"].map((refusal) => ({
      code: 1,
      tests: [
        {
          title: "runs in a suite that does not cover its tier",
          status: "failed",
          errors: 1,
          round: [
            {
              tier: "process",
              runnerMs: runnerTestMs("process"),
              failures: [refusal],
            },
          ],
          received: [],
        },
      ],
    }))
  );
});

test("leaves the need a test lacks in the report, and runs on when it has it", async ({
  owner,
}) => {
  const { code, output, report } = await runPlaywright(owner, {
    config: childConfig,
    prefix: "TIERED_OWNER_RUN_",
    env: () => ({
      TIERED_OWNER_RUN_SUITE: JSON.stringify(suiteMetadata("e2e").testSuite),
    }),
    args: ["needs.check.ts"],
  });
  const tests = report.suites.flatMap(({ specs }) =>
    specs.flatMap((spec) =>
      spec.tests.map(({ status, expectedStatus, annotations }) => ({
        title: spec.title,
        status,
        expectedStatus,
        skips: annotations
          .filter(({ type }) => type === "skip")
          .map(({ description }) => readSkipText(description)),
      }))
    )
  );
  const system = testSystem();
  const need = missingOn("windows-job", system)
    ? "windows-job"
    : "posix-tree-cleanup";
  expect({ code, tests }, output).toEqual({
    code: 0,
    tests: [
      {
        title: "needs what this system lacks",
        status: "skipped",
        expectedStatus: "skipped",
        skips: [{ need, system }],
      },
      {
        title: "needs what this system has",
        status: "expected",
        expectedStatus: "passed",
        skips: [],
      },
    ],
  });
});

test("the CI step cut by its limit still leaves a report that names the test it cut", async ({
  owner,
}) => {
  requires("signal-handling");
  const spec = "cut.check.ts";
  const { reportFile } = await runPlaywright(owner, {
    config: childConfig,
    prefix: "TIERED_OWNER_RUN_",
    env: () => ({
      TIERED_OWNER_RUN_SUITE: JSON.stringify(suiteMetadata("e2e").testSuite),
    }),
    args: [spec],
    step: {
      command: e2eStepCommand.linux,
      cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
    },
    // 러너는 단계의 셸에만 신호를 보낸다. Playwright 1.65.1은 시험이 본문에 들어가기 직전에 받은 신호로는 그 본문을 끊지 못한다.
    stepBegan: (shell) => shell.kill("SIGINT"),
  });
  const report: unknown = JSON.parse(
    await owner.step("PLAYWRIGHT_CHILD_REPORT", () =>
      readFile(reportFile, "utf8")
    )
  );
  const { problems } = judge(combine([report]), { os: "linux", specs: [spec] });
  expect(problems).toEqual([
    {
      code: "TEST_INTERRUPTED",
      file: spec,
      title: "still runs when the run is cut",
      ranMs: expect.any(Number),
    },
    { code: "TESTS_NOT_STARTED", count: 1 },
    { code: "SPEC_PASSED_NO_TEST", spec },
  ]);
});
