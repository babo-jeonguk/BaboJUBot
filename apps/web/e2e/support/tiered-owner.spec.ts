import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import type { JSONReport } from "@playwright/test/reporter";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { cleanupLimitMs, stageTierMs } from "@babojubot/process/test-support";
import { tieredTest } from "./owner.ts";
import { resultsOf, runEnv } from "./playwright-run.ts";
import { endedLine, readyLine } from "./tiered-owner-run/stage-lines.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 자식 실행이 보고서를 쓸 폴더를 만드는 단계. */
    PLAYWRIGHT_CHILD_FOLDER: Record<string, never>;
    /** 자식 실행이 시험을 시작하기까지. */
    PLAYWRIGHT_CHILD_READY: Record<string, never>;
    /** 자식 시험이 정리까지 끝나기까지. 자식의 시험 칸과 소유자 칸이 이 안에서 선다. */
    PLAYWRIGHT_CHILD_TEST: Record<string, never>;
    /** 자식 실행의 종료. */
    PLAYWRIGHT_CHILD_EXIT: Record<string, never>;
    /** 자식 실행이 쓴 보고서를 읽는 단계. */
    PLAYWRIGHT_CHILD_REPORT: Record<string, never>;
  }
}

const test = tieredTest("process");

const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
const childConfig = fileURLToPath(
  new URL("./tiered-owner-run/playwright.config.ts", import.meta.url)
);

/** 자식 Playwright로 시험 파일 하나를 돌린다. 준비 → 시험 → 종료를 단계로 기다리고 보고서의 시험마다 상태·실패 수·기록을 돌려준다. */
async function childRun(owner: TieredOwner, file: string) {
  const folder = await owner.within(
    owner.make("tiered-owner-run-"),
    "PLAYWRIGHT_CHILD_FOLDER"
  );
  const report = path.join(folder, "report.json");
  const output: string[] = [];
  const child = owner.ownChild(() =>
    spawn(process.execPath, [cli, "test", "--config", childConfig, file], {
      cwd: path.dirname(childConfig),
      env: runEnv("TIERED_OWNER_RUN_", {
        TIERED_OWNER_RUN_REPORT: report,
        TIERED_OWNER_RUN_OUTPUT: path.join(folder, "results"),
      }),
      stdio: ["ignore", "pipe", "pipe"],
    })
  );
  child.stderr.on("data", (chunk: Buffer) => output.push(String(chunk)));
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line: string) => output.push(line));
  const ready = owner.observe(lines, "line", {
    until: ([line]) => line === readyLine,
  });
  const ended = owner.observe(lines, "line", {
    until: ([line]) => line === endedLine,
  });
  const closed = owner.observe(child, "close");
  await owner.wait(ready, "PLAYWRIGHT_CHILD_READY", { cap: stageTierMs.boot });
  await owner.wait(ended, "PLAYWRIGHT_CHILD_TEST", { cap: cleanupLimitMs });
  const [code] = await owner.wait(closed, "PLAYWRIGHT_CHILD_EXIT");
  const { suites } = JSON.parse(
    await owner.step("PLAYWRIGHT_CHILD_REPORT", () => readFile(report, "utf8"))
  ) as JSONReport;
  return {
    code,
    output: output.join("\n"),
    // 안쪽 실행은 다시 시도하지 않으므로 시험 하나에 결과 하나다.
    tests: resultsOf(suites).flatMap(({ title, results }) =>
      results.map(({ status, errors, annotations }) => ({
        title,
        status,
        errors: errors.length,
        round: annotations
          .filter(({ type }) => type === "test-round")
          .map(({ description }) => JSON.parse(description ?? "null")),
        received: annotations
          .filter(({ type }) => type === "received")
          .map(({ description }) => JSON.parse(description ?? "null")),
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
