import { failureMessage } from "@babojubot/contracts";
import type { NotReleased } from "@babojubot/db/admin";
import type { TreeStart } from "@babojubot/process";

type StartFailure = Exclude<TreeStart, { kind: "running" }>["failure"];

/** boot-check가 멈춘 이유. 시한이 지났거나 신호를 받았다. */
export type StopReason =
  { code: "DEADLINE"; ms: number } | { code: "SIGNAL"; signal: string };

/** 폴더가 놓인 것을 보지 못했을 때 본 것. 쥔 프로세스를 본 것은 `held`뿐이다. */
type Unreleased = NotReleased["state"];

/** 실패의 결과 줄. 사람용 글은 `render`만 만들고, 실행마다 바뀌는 진단(pid·출력 꼬리)은 detail, 받은 외부 오류는 cause로 stderr에 간다. */
export type BootCheckFailureResult =
  | { code: "BAD_PORT"; name: string; value: string }
  | { code: "BAD_TIMEOUT"; name: string; value: string }
  | { code: "STEP_STOPPED"; step: string; stop: StopReason }
  | { code: "STOPPED"; stop: StopReason }
  | { code: "SERVER_NOT_STARTED"; step: string; start: StartFailure }
  | { code: "SERVER_START_UNKNOWN"; step: string; start: StartFailure }
  | { code: "SERVER_START_UNREPORTED"; step: string; ms: number }
  | {
      code: "SERVER_EXITED_BEFORE_READY";
      step: string;
      exitCode: number | null;
      signal: string | null;
      output: "draining" | "closed" | "open";
    }
  | {
      code: "SERVER_EXITED_BEFORE_OVERVIEW";
      step: string;
      exitCode: number | null;
      signal: string | null;
      output: "draining" | "closed" | "open";
    }
  | { code: "OVERVIEW_FAILED"; step: string; status: number | null }
  | { code: "OVERVIEW_NOT_JSON"; step: string }
  | { code: "OVERVIEW_CONTRACT"; step: string }
  | { code: "SERVER_NOT_KILLED"; step: string; ms: number }
  | { code: "POSTGRES_OUTLIVED_SERVER"; ms: number; seen: Unreleased }
  | { code: "NOT_CLEAN_START"; step: string }
  | { code: "RUNNING_NOT_SEEN" }
  | { code: "STILL_RUNNING_AFTER_CLOSE"; seen: Unreleased }
  | { code: "NOT_CLOSED_NORMALLY" }
  | { code: "POSTGRES_NOT_STOPPED"; ms: number; seen: Unreleased }
  | { code: "STEP_FAILED"; step: string }
  | { code: "FOLDER_LEFT"; folder: string }
  | { code: "TREE_MAY_REMAIN" }
  | { code: "GRACE_EXPIRED"; ms: number };

/** stdout에 찍는 boot-check의 결과 줄 하나. */
export type BootCheckResult =
  | { code: "SERVER_READY"; step: string; platform: string; fields: number }
  | { code: "CLEAN_START"; step: string }
  | { code: "STARTED_AFTER_KILL"; step: string }
  | { code: "CLOSED_NORMALLY" }
  | BootCheckFailureResult;

export type BootCheckDiagnosis = {
  cause?: unknown;
  detail?: string;
};

export class BootCheckFailure extends Error {
  override readonly name = "BootCheckFailure";
  readonly code: BootCheckFailureResult["code"];
  readonly result: BootCheckFailureResult;
  readonly detail: string | undefined;

  constructor(
    result: BootCheckFailureResult,
    diagnosis: BootCheckDiagnosis = {}
  ) {
    super(
      line(result),
      "cause" in diagnosis ? { cause: diagnosis.cause } : undefined
    );
    this.code = result.code;
    this.result = result;
    this.detail = diagnosis.detail;
  }
}

export function noteOf(failure: BootCheckFailure): string | undefined {
  const lines: string[] = [];
  if (Object.hasOwn(failure, "cause")) {
    const cause = failure.cause;
    lines.push(failureMessage(cause));
  }
  if (failure.detail !== undefined) lines.push(failure.detail);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

const startCodes = {
  "not-started": "SERVER_NOT_STARTED",
  "start-unknown": "SERVER_START_UNKNOWN",
} as const;

// launch 결과에 error가 있으면 reason은 그 message라 글은 한 번만 찍는다.
export function serverStartFailed(
  step: string,
  started: Exclude<TreeStart, { kind: "running" }>,
  tail: string
): BootCheckFailure {
  return new BootCheckFailure(
    { code: startCodes[started.kind], step, start: started.failure },
    started.error !== undefined
      ? { cause: started.error, detail: tail }
      : { detail: `${started.reason}\n${tail}` }
  );
}

/** 결과 줄들의 stdout 글. 줄마다 끝에 줄바꿈이 붙는다. */
export function render(results: readonly BootCheckResult[]): string {
  return results.map((result) => `${line(result)}\n`).join("");
}

function stopText(stop: StopReason): string {
  switch (stop.code) {
    case "DEADLINE":
      return `boot check did not finish in ${stop.ms / 1000}s`;
    case "SIGNAL":
      return `stopped by ${stop.signal}`;
    default:
      return stop satisfies never;
  }
}

function unreleased(seen: Unreleased, when: string, ms?: number): string {
  const unconfirmed = (why: string) =>
    `whether the folder of the embedded Postgres was let go could not be confirmed (${why}) ${when}`;
  switch (seen) {
    case "held":
      return `the folder of the embedded Postgres was still held ${ms === undefined ? "" : `${ms}ms `}${when}`;
    case "no-evidence":
      return unconfirmed("there is nothing to see it by");
    case "unreadable":
      return unconfirmed("it could not be looked at");
  }
}

function line(result: BootCheckResult): string {
  switch (result.code) {
    case "SERVER_READY":
      return `${result.step}: server ready on ${result.platform}: ${result.fields} overview fields`;
    case "CLEAN_START":
      return `${result.step}: Postgres started from a normal stop`;
    case "STARTED_AFTER_KILL":
      return `${result.step}: Postgres started after a killed server`;
    case "CLOSED_NORMALLY":
      return "embedded Postgres stopped normally on close";
    case "BAD_PORT":
      return `${result.name} must be a whole number from 0 to 65535, got "${result.value}"`;
    case "BAD_TIMEOUT":
      return `${result.name} must be a whole number of milliseconds from 1 to 2147483647, got "${result.value}"`;
    case "STEP_STOPPED":
      return `${result.step}: ${stopText(result.stop)}`;
    case "STOPPED":
      return stopText(result.stop);
    case "SERVER_NOT_STARTED":
      return `${result.step}: could not start the server`;
    case "SERVER_START_UNKNOWN":
      return `${result.step}: it is not known whether the server started`;
    case "SERVER_START_UNREPORTED":
      return `${result.step}: the server tree did not report its start within ${result.ms} ms`;
    case "SERVER_EXITED_BEFORE_READY":
      return `${result.step}: server exited before it was ready`;
    case "SERVER_EXITED_BEFORE_OVERVIEW":
      return `${result.step}: server exited before /api/overview answered`;
    case "OVERVIEW_FAILED":
      return result.status === null
        ? `${result.step}: /api/overview gave no answer`
        : `${result.step}: /api/overview answered HTTP ${result.status}`;
    case "OVERVIEW_NOT_JSON":
      return `${result.step}: /api/overview answered a body that is not JSON`;
    case "OVERVIEW_CONTRACT":
      return `${result.step}: /api/overview answered a body that breaks the overview contract`;
    case "SERVER_NOT_KILLED":
      return `${result.step}: the killed server did not exit within ${result.ms}ms`;
    case "POSTGRES_OUTLIVED_SERVER":
      return unreleased(result.seen, "after its server was killed", result.ms);
    case "NOT_CLEAN_START":
      return `${result.step}: Postgres did not start from a normal stop`;
    case "RUNNING_NOT_SEEN":
      return "the running embedded Postgres was not seen to hold its folder";
    case "STILL_RUNNING_AFTER_CLOSE":
      return unreleased(result.seen, "after close");
    case "NOT_CLOSED_NORMALLY":
      return "the embedded Postgres did not shut down normally on close";
    case "POSTGRES_NOT_STOPPED":
      return unreleased(
        result.seen,
        "after its servers were stopped",
        result.ms
      );
    case "STEP_FAILED":
      return `${result.step}: failed with an unexpected error (details on stderr)`;
    case "FOLDER_LEFT":
      return `left the boot check folder for inspection: ${result.folder}`;
    case "TREE_MAY_REMAIN":
      return "a server tree could not be confirmed stopped and may remain";
    case "GRACE_EXPIRED":
      return `the boot check did not stop within ${result.ms / 1000}s of the stop request`;
    default:
      return result satisfies never;
  }
}
