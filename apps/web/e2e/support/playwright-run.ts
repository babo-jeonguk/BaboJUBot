import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type {
  JSONReport,
  JSONReportSuite,
  JSONReportTestResult,
} from "@playwright/test/reporter";
import { attemptEach, combinedFailure } from "@babojubot/contracts";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import {
  cleanupLimitMs,
  lineMatching,
  OutputLines,
  stageTierMs,
  within,
} from "@babojubot/process/test-support";
import { runEndedLine, testBeganLine } from "./playwright-stage-lines.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 안쪽 실행이 보고서를 쓸 폴더를 만드는 단계. */
    PLAYWRIGHT_CHILD_FOLDER: Record<string, never>;
    /** 안쪽 실행이 시험을 시작하거나, 시험 없이(준비 실패) 끝나기까지. */
    PLAYWRIGHT_CHILD_READY: Record<string, never>;
    /** 안쪽 실행이 정리까지 끝나기까지. 안쪽의 시험 칸과 소유자 칸이 이 안에서 선다. */
    PLAYWRIGHT_CHILD_TEST: Record<string, never>;
    /** 안쪽 실행의 종료와 출력의 끝. */
    PLAYWRIGHT_CHILD_EXIT: Record<string, never>;
    /** 안쪽 실행이 쓴 보고서를 읽는 단계. */
    PLAYWRIGHT_CHILD_REPORT: Record<string, never>;
  }
}

// 시험 하나 안에서 Playwright 실행을 따로 띄운다. 안쪽 실행이 끝난 뒤에야 보이는 것(fixture·globalSetup 정리 뒤의 상태, 종료 코드,
// 실패의 기록)을 바깥 시험이 확인할 때 쓴다(공용 서버 수명 shared-server.spec.ts, 전역 설정 정리 shared-settings.spec.ts, 티어 회차
// tiered-owner.spec.ts).

const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");

/**
 * 안쪽 실행의 환경. 바깥 Playwright의 실행 설정(`TEST_`·`PW_`)과 안쪽 실행이 읽는 시험 전용 키(`prefix`로 시작하는 것)는
 * 부모에서 물려받지 않는다. 시험 전용 키는 `env`에 준 것만 있으므로, 부모 셸에 남은 실패 스위치가 성공 실행을 실패시키지 않는다.
 */
export function runEnv(prefix: string, env: Record<string, string>) {
  const outside = Object.keys(env).filter((name) => !name.startsWith(prefix));
  if (outside.length > 0)
    throw new Error(
      `안쪽 실행의 시험 전용 키는 ${prefix}로 시작한다: ${outside.join(", ")}`
    );
  const inherited: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = name.toUpperCase();
    if (
      upper.startsWith("TEST_") ||
      upper.startsWith("PW_") ||
      upper.startsWith(prefix.toUpperCase())
    )
      continue;
    inherited[name] = value;
  }
  return { ...inherited, ...env };
}

/**
 * 안쪽 실행을 준비 → 시험 → 종료로 나눠 기다리고 그 보고서를 읽는다. 설정은 `./playwright-stage-lines.ts` 보고와 JSON 보고
 * (`<prefix>REPORT`)를 두고, 결과 폴더는 `<prefix>OUTPUT`으로 받는다. 끝까지 돌지 못하면 그때까지의 출력과 함께 원인으로 실패한다.
 */
export async function runPlaywright(
  owner: TieredOwner,
  options: {
    config: string;
    prefix: string;
    /** 이 실행의 폴더(`folder`) 안의 자리를 넘길 때 함수로 준다. */
    env?: (folder: string) => Record<string, string>;
    args?: string[];
  }
) {
  const { config, prefix, env = () => ({}), args = [] } = options;
  const folder = await owner.within(
    owner.make("babojubot-inner-run-"),
    "PLAYWRIGHT_CHILD_FOLDER"
  );
  const reportFile = path.join(folder, "report.json");
  const child = owner.ownChild(() =>
    spawn(process.execPath, [cli, "test", "--config", config, ...args], {
      cwd: path.dirname(config),
      env: runEnv(prefix, {
        ...env(folder),
        [`${prefix}REPORT`]: reportFile,
        [`${prefix}OUTPUT`]: path.join(folder, "results"),
      }),
      stdio: ["ignore", "pipe", "pipe"],
    })
  );
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk: Buffer) => (output += String(chunk)));
  const lines = new OutputLines(child);
  const began = lineMatching(testBeganLine);
  const ended = lineMatching(runEndedLine);
  // 단계마다 자기 관찰을 쓴다: 기다림이 끝나면 그 관찰의 듣기를 떼므로 다음 단계가 다시 쓰지 못한다.
  const closed = () => owner.observe(child, "close");
  const started = owner.observe(lines, "line", {
    until: (args) => began(args) || ended(args),
  });
  const finished = owner.observe(lines, "line", { until: ended });
  const closes = [closed(), closed(), closed()] as const;
  try {
    await owner.wait(started, "PLAYWRIGHT_CHILD_READY", {
      cap: stageTierMs.boot,
      unless: closes[0],
    });
    await owner.wait(finished, "PLAYWRIGHT_CHILD_TEST", {
      cap: cleanupLimitMs,
      unless: closes[1],
    });
    const [code] = await owner.wait(closes[2], "PLAYWRIGHT_CHILD_EXIT");
    const report = JSON.parse(
      await owner.step("PLAYWRIGHT_CHILD_REPORT", () =>
        readFile(reportFile, "utf8")
      )
    ) as JSONReport;
    return { code, output, folder, report };
  } catch (failure) {
    throw new Error(
      `the inner Playwright run did not run to its end. Output so far:\n${output}`,
      { cause: failure }
    );
  }
}

/** 보고서의 시험마다 제목과 실행 결과. */
export function resultsOf(suites: JSONReportSuite[] | undefined): {
  title: string;
  results: JSONReportTestResult[];
}[] {
  return (suites ?? []).flatMap((suite) => [
    ...suite.specs.flatMap((spec) =>
      spec.tests.map((t) => ({ title: spec.title, results: t.results }))
    ),
    ...resultsOf(suite.suites),
  ]);
}

/**
 * `runToEnd`가 끝까지 돌지 못한 자식을 끈 뒤 그 종료와 출력 닫힘을 각각 확인하는 상한. 부르는 시험의 시한은 최악의 길(`timeoutMs` +
 * 이 상한 둘)보다 길어야 그 길에서 모은 원인(시한 실패·끄기 실패)이 시험 시한보다 먼저 보고된다.
 */
export const runToEndStopMs = 10_000;

/**
 * 끝은 종료와 출력의 끝을 함께 본다(`exit` 때는 출력이 아직 열려 있을 수 있다, Node 문서 child_process `'exit'`). `output`은 stdout·stderr를 받은 차례대로다.
 * 대기가 어떤 이유로든(`timeoutMs` 시한, 출력 읽기 오류, 시작 실패) 끝나지 않으면 자식을 끄고, 그 종료와 출력 닫힘을 각각 상한 안에 확인한다.
 * 출력이 닫히지 않으면 그 출력을 물려받은 자손이 남은 것이다.
 */
export async function runToEnd(
  child: ChildProcess,
  { timeoutMs, what }: { timeoutMs: number; what: string }
) {
  let output = "";
  let stdout = "";
  child.stdout!.on("data", (chunk) => {
    output += chunk;
    stdout += chunk;
  });
  child.stderr!.on("data", (chunk) => (output += chunk));
  // 끈 뒤의 확인에 쓰는 끝의 기록. 거절하지 않는다: 출력 오류로 끝나도 stdout·stderr는 각각 닫힌다. 사건을 그대로 넘기는 기다림이다.
  const exited = new Promise<void>((resolve) =>
    child.once("exit", () => resolve())
  );
  const stdoutClosed = new Promise<void>((resolve) =>
    child.stdout!.once("close", () => resolve())
  );
  const stderrClosed = new Promise<void>((resolve) =>
    child.stderr!.once("close", () => resolve())
  );
  const outcome = await within(
    Promise.all([
      once(child, "exit") as Promise<[number | null]>,
      once(child.stdout!, "end"),
      once(child.stderr!, "end"),
    ]),
    timeoutMs,
    `${what} did not end`
  ).then(
    ([[code]]) => ({ ended: true as const, code }),
    (failure: unknown) => ({ ended: false as const, failure })
  );
  if (outcome.ended) return { code: outcome.code, output, stdout };
  // 띄우지 못한 자식(번호 없음)은 끌 것도, 기다릴 끝도 없다. Node가 이미 끝을 본 자식에는 `kill()`이 신호를 보내지 않으므로, 끝난
  // 자식의 번호가 다른 프로세스에 다시 쓰였어도 신호가 그쪽으로 가지 않는다.
  const failures =
    child.pid === undefined
      ? []
      : await attemptEach([
          async () => {
            child.kill("SIGKILL");
            await within(
              exited,
              runToEndStopMs,
              `${what}: the stopped child did not exit`
            );
          },
          () =>
            within(
              Promise.all([stdoutClosed, stderrClosed]),
              runToEndStopMs,
              `${what}: the output of the stopped child did not close`
            ),
        ]);
  throw new Error(`${what} did not run to its end. Output so far:\n${output}`, {
    cause: combinedFailure(
      [outcome.failure, ...failures],
      `${what} did not run to its end`
    ),
  });
}
