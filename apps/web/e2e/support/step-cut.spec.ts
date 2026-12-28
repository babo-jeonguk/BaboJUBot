import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import { combine, judge } from "../../../../scripts/check-e2e-report.mjs";
import { e2eStepCommand } from "../../../../scripts/e2e-step.ts";
import { requires } from "./needs.ts";
import { test } from "./owner.ts";
import { runPlaywright } from "./playwright-run.ts";
import { suiteMetadata } from "./suite-context.ts";

const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const spec = "cut.check.ts";

test("the CI step cut by its limit still leaves a report that names the test it cut", async ({
  owner,
}) => {
  requires("signal-handling");
  const { reportFile } = await runPlaywright(owner, {
    config: fileURLToPath(
      new URL("./tiered-owner-run/playwright.config.ts", import.meta.url)
    ),
    prefix: "TIERED_OWNER_RUN_",
    env: () => ({
      TIERED_OWNER_RUN_SUITE: JSON.stringify(suiteMetadata("e2e").testSuite),
    }),
    args: [spec],
    step: { command: e2eStepCommand.linux, cwd: repository },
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
