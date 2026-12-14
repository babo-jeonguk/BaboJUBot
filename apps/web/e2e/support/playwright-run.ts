import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type {
  JSONReport,
  JSONReportSuite,
  JSONReportTestResult,
} from "@playwright/test/reporter";
import { attemptEach, combinedFailure } from "@babojubot/contracts";
import type { ResourceOwner } from "@babojubot/process/test-cleanup";
import { within } from "@babojubot/process/test-support";

// 시험 하나 안에서 Playwright 실행을 따로 띄운다. 안쪽 실행이 끝난 뒤에야 보이는 것(fixture·globalSetup 정리 뒤의 상태, 종료 코드,
// 실패 문구)을 바깥 시험이 확인할 때 쓴다(공용 서버 수명 shared-server.spec.ts, 전역 설정 정리 shared-settings.spec.ts).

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

export async function runPlaywright(
  owner: Pick<ResourceOwner, "ownChild">,
  options: {
    config: string;
    prefix: string;
    env: Record<string, string>;
    timeoutMs: number;
    args?: string[];
  }
) {
  const { config, prefix, env, timeoutMs, args = [] } = options;
  const child = owner.ownChild(() =>
    spawn(process.execPath, [cli, "test", "--config", config, ...args], {
      cwd: path.dirname(config),
      env: runEnv(prefix, env),
      stdio: ["ignore", "pipe", "pipe"],
    })
  );
  return runToEnd(child, {
    timeoutMs,
    what: "안쪽 Playwright 실행",
  });
}

/** 안쪽 실행이 JSON 보고서(설정의 `json` reporter)로 남긴 결과. */
export function readReport(file: string) {
  return JSON.parse(readFileSync(file, "utf8")) as JSONReport;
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
 * 안쪽 Playwright 실행이 설정과 시험 파일을 읽고 worker(와 쓰는 시험이면 브라우저)를 띄워 첫 시험에 닿기까지의 몫. 셀 수 없는 몫이라
 * 시험이 정한 값이다. 안쪽 실행의 시한을 셈하는 시험이 이 이름을 더한다.
 */
export const playwrightStartMs = 30_000;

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
