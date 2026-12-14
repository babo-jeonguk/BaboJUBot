import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { testFolders } from "./test-folders.ts";
import { cleanupLimitMs, stageTierMs } from "./test-tiers.ts";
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

type ChildReport = {
  testResults: {
    assertionResults: {
      title: string;
      status: string;
      failureMessages: string[];
      meta: Record<string, unknown>;
    }[];
  }[];
};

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
    cap: cleanupLimitMs,
  });
  const { testResults } = JSON.parse(
    await owner.step("VITEST_CHILD_REPORT", () => readFile(report, "utf8"))
  ) as ChildReport;
  return {
    code,
    output: output.join("\n"),
    tests: testResults.flatMap(({ assertionResults }) =>
      assertionResults.map(({ title, status, failureMessages, meta }) => ({
        title,
        status,
        failures: failureMessages.length,
        round: meta.testRound,
      }))
    ),
  };
}

// 실제 러너 시한(65 s)을 기다리는 두 길이라 한 시험에서 두 자식을 함께 돌린다.
it("fails a test stuck outside any stage, in its body or in a per-test hook, with the failure of its tier", async () => {
  const [body, hook] = await Promise.all([
    childRun("stuck-body.check.ts"),
    childRun("stuck-hook.check.ts"),
  ]);
  const round = {
    tier: "quick",
    runnerMs: 65_000,
    budget: { ms: 60_000, stages: { waiting: [], inProgress: [] } },
    failures: [],
  };
  expect({ code: body.code, tests: body.tests }, body.output).toEqual({
    code: 1,
    tests: [
      {
        title: "stays outside any stage past its tier",
        status: "failed",
        failures: 2,
        round,
      },
    ],
  });
  expect({ code: hook.code, tests: hook.tests }, hook.output).toEqual({
    code: 1,
    tests: [
      {
        title: "never starts its body",
        status: "failed",
        failures: 2,
        round,
      },
    ],
  });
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
