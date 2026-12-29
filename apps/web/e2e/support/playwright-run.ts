import { present } from "@babojubot/contracts/testing";
import { spawn, type ChildProcess } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import {
  lineMatching,
  OutputLines,
  stageTierMs,
} from "@babojubot/process/test-support";
import { bodyTierMs } from "@babojubot/process/test-tiers";
import { z } from "zod";
import {
  runEndedLine,
  stepBeganLine,
  testBeganLine,
} from "./playwright-stage-lines.ts";

const annotationsSchema = z.array(
  z.object({ type: z.string(), description: z.string().optional() })
);
const outcomeSchema = z.enum([
  "passed",
  "failed",
  "timedOut",
  "skipped",
  "interrupted",
]);
const resultSchema = z.object({
  // 시험이 끝나지 못한 결과에는 없다.
  status: outcomeSchema.optional(),
  errors: z.array(z.object({ message: z.string() })),
  annotations: annotationsSchema,
});
const suiteSchema = z.object({
  specs: z.array(
    z.object({
      title: z.string(),
      tests: z.array(
        z.object({
          status: z.enum(["skipped", "expected", "unexpected", "flaky"]),
          expectedStatus: outcomeSchema,
          annotations: annotationsSchema,
          results: z.array(resultSchema),
        })
      ),
    })
  ),
  get suites() {
    return z.array(suiteSchema).optional();
  },
});
/** Playwright의 JSON 보고서에서 바깥 시험이 보는 것. */
const reportSchema = z.object({
  suites: z.array(suiteSchema),
  errors: z.array(z.object({ message: z.string().optional() })),
  stats: z.object({
    expected: z.number(),
    unexpected: z.number(),
    flaky: z.number(),
    skipped: z.number(),
  }),
});
export type RunReport = z.infer<typeof reportSchema>;
type ReportedSuite = z.infer<typeof suiteSchema>;
export type ReportedResult = z.infer<typeof resultSchema>;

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

type InnerRunFailureDetail =
  | { code: "FOREIGN_KEYS"; prefix: string; keys: string[] }
  /** `output`은 그때까지 받은 안쪽 실행의 출력이다. */
  | { code: "NOT_ENDED"; output: string };

function innerRunMessage(detail: InnerRunFailureDetail) {
  switch (detail.code) {
    case "FOREIGN_KEYS":
      return `안쪽 실행의 시험 전용 키는 ${detail.prefix}로 시작한다: ${detail.keys.join(", ")}`;
    case "NOT_ENDED":
      return `the inner Playwright run did not run to its end. Output so far:\n${detail.output}`;
  }
}

/** 안쪽 Playwright 실행을 띄우지 못했거나, 보고서를 읽을 때까지 가지 못했다. */
export class InnerRunFailure extends Error {
  override readonly name = "InnerRunFailure";
  readonly code: InnerRunFailureDetail["code"];
  readonly detail: InnerRunFailureDetail;
  constructor(detail: InnerRunFailureDetail, options?: ErrorOptions) {
    super(innerRunMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 안쪽 실행의 환경. 바깥 Playwright의 실행 설정(`TEST_`·`PW_`)과 안쪽 실행이 읽는 시험 전용 키(`prefix`로 시작하는 것)는
 * 부모에서 물려받지 않는다. 시험 전용 키는 `env`에 준 것만 있으므로, 부모 셸에 남은 실패 스위치가 성공 실행을 실패시키지 않는다.
 */
export function runEnv(prefix: string, env: Record<string, string>) {
  const outside = Object.keys(env).filter((name) => !name.startsWith(prefix));
  if (outside.length > 0)
    throw new InnerRunFailure({ code: "FOREIGN_KEYS", prefix, keys: outside });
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
    /** CI 러너처럼 이 명령을 적은 파일을 `bash -e`로 돌려 띄운다. 셸이 자리를 내주지 않으면 자식은 Playwright가 아니라 그 셸이다. */
    step?: { command: string; cwd: string };
    /** 안쪽 시험의 본문이 첫 `test.step`을 시작한 뒤에 한 번 부른다. */
    stepBegan?: (child: ChildProcess) => void;
  }
) {
  const {
    config,
    prefix,
    env = () => ({}),
    args = [],
    step,
    stepBegan,
  } = options;
  const folder = await owner.within(
    owner.make("babojubot-inner-run-"),
    "PLAYWRIGHT_CHILD_FOLDER"
  );
  const reportFile = path.join(folder, "report.json");
  const script = path.join(folder, "step.sh");
  if (step !== undefined)
    await owner.step("PLAYWRIGHT_CHILD_FOLDER", () =>
      writeFile(script, `${step.command} "$@"\n`)
    );
  const { program, first } =
    step === undefined
      ? { program: process.execPath, first: [cli, "test"] }
      : { program: "bash", first: ["-e", script] };
  const child = owner.ownChild(() =>
    spawn(program, [...first, "--config", config, ...args], {
      cwd: step?.cwd ?? path.dirname(config),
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
  const testBegan = lineMatching(testBeganLine);
  const ended = lineMatching(runEndedLine);
  // 단계마다 자기 관찰을 쓴다: 기다림이 끝나면 그 관찰의 듣기를 떼므로 다음 단계가 다시 쓰지 못한다.
  const closed = () => owner.observe(child, "close");
  const started = owner.observe(lines, "line", {
    until: (line) => testBegan(line) || ended(line),
  });
  const stepped =
    stepBegan &&
    owner.observe(lines, "line", { until: lineMatching(stepBeganLine) });
  const finished = owner.observe(lines, "line", { until: ended });
  const closes = [closed(), closed(), closed(), closed()] as const;
  try {
    await owner.wait(started, "PLAYWRIGHT_CHILD_READY", {
      cap: stageTierMs.boot,
      unless: closes[0],
    });
    if (stepped) {
      await owner.wait(stepped, "PLAYWRIGHT_CHILD_READY", {
        unless: closes[3],
      });
      stepBegan(child);
    }
    await owner.wait(finished, "PLAYWRIGHT_CHILD_TEST", {
      cap: bodyTierMs.process,
      unless: closes[1],
    });
    const [code] = await owner.wait(closes[2], "PLAYWRIGHT_CHILD_EXIT");
    const report = reportSchema.parse(
      JSON.parse(
        await owner.step("PLAYWRIGHT_CHILD_REPORT", () =>
          readFile(reportFile, "utf8")
        )
      )
    );
    return { code, output, folder, report, reportFile };
  } catch (failure) {
    throw new InnerRunFailure(
      { code: "NOT_ENDED", output },
      { cause: failure }
    );
  }
}

/** 보고서의 시험마다 제목과 실행 결과. */
export function resultsOf(suites: ReportedSuite[] | undefined): {
  title: string;
  results: ReportedResult[];
}[] {
  return (suites ?? []).flatMap((suite) => [
    ...suite.specs.flatMap((spec) =>
      spec.tests.map((t) => ({ title: spec.title, results: t.results }))
    ),
    ...resultsOf(suite.suites),
  ]);
}

const roundsSchema = z.array(z.object({ failures: z.array(z.string()) }));

/** 안쪽 시험의 회차(본문 뒤의 정리)가 낸 실패의 식별 값(owner.ts의 `test-round` 기록). */
export const cleanupFailures = ({ annotations }: ReportedResult) =>
  roundsSchema
    .parse(
      annotations
        .filter(({ type }) => type === "test-round")
        .map(({ description }): unknown =>
          JSON.parse(present(description, "the record of the inner round"))
        )
    )
    .flatMap(({ failures }) => failures);
