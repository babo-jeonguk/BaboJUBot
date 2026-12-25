// node:net·node:http는 값으로 불러오지 않는다(runtime `connect-failure-support.ts` 머리의 대역 경로 제약).
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { symlinkSync, unlinkSync } from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { attemptAll, hasErrorCode } from "@babojubot/contracts";
import { removeFolder } from "./remove-folder.ts";
import {
  missingOn,
  probedNeed,
  testSystem,
  type Probed,
  type ProbedNeed,
  type TestSystem,
} from "./test-needs-support.ts";

export { entryState } from "./entry-state-support.ts";
export { insideFolder, realPlace } from "./inside-folder.ts";

export type { StageCodes } from "./within-support.ts";

export { StageTimeout, stagesOf, testBudgetOf } from "./stage-timeout.ts";
export {
  cleanupLimitMs,
  nestedReserveMs,
  ownerCleanupMs,
  runnerTestMs,
  stageTierMs,
  type TierName,
} from "./test-tiers.ts";

// 실패를 그 class와 필드로 견주는 판정. 틀마다의 어댑터(vitest `failureOf`, Playwright e2e 매처)가 같은 판정을 쓴다.
export {
  failureNodes,
  failureShape,
  isFailureOf,
  type FailureFields,
  type FailureKind,
} from "./failure-match.ts";

// 자식이 아닌 프로세스와 그룹의 상태.
export {
  groupExited,
  groupGone,
  nextStartSecond,
  observedProcess,
  processesLeft,
  processExited,
  processGone,
  processRuns,
  processStopped,
  type ObservedProcess,
} from "./process-end-support.ts";
export {
  lineMatching,
  OutputLines,
  ReadyLineFailure,
} from "./ready-line-support.ts";
// 시험 대상 회차를 바깥 티어 소유자에 맡겨 연다: 도움이 정리에서 내는 실패를 본문이 직접 닫아 받는다. 시계는 부른 쪽이 준다.
export { testedRoundsOn } from "./tiered-owner-support.ts";

export function manualClock() {
  let now = 0,
    sequence = 0;
  const timers = new Map<
    number,
    { at: number; setAt: number; callback: () => void }
  >();
  const waiters: { ms: number; arrived: () => void }[] = [];
  const onlyWaiters: { ms: number[]; arrived: () => void }[] = [];
  const scheduled = () =>
    [...timers.values()].map((timer) => timer.at - timer.setAt);
  const sameTimers = (ms: number[]) => {
    const set = scheduled().sort((a, b) => a - b);
    return (
      set.length === ms.length &&
      [...ms].sort((a, b) => a - b).every((m, i) => m === set[i])
    );
  };
  const settleOnly = () => {
    for (const waiter of onlyWaiters.splice(0))
      if (sameTimers(waiter.ms)) waiter.arrived();
      else onlyWaiters.push(waiter);
  };
  return {
    now: () => now,
    setTimeout: (callback: () => void, ms: number) => {
      timers.set(++sequence, { at: now + ms, setAt: now, callback });
      for (const waiter of waiters.splice(0))
        if (waiter.ms === ms) waiter.arrived();
        else waiters.push(waiter);
      settleOnly();
      return sequence;
    },
    /** `ms` 타이머가 걸리면(이미 걸려 있으면 곧) 이행한다: 기다림이 타이머에 닿은 때를 시험이 사건으로 받는다. */
    whenScheduled: (ms: number) =>
      new Promise<void>((arrived) => {
        if ([...timers.values()].some((timer) => timer.at - timer.setAt === ms))
          arrived();
        else waiters.push({ ms, arrived });
      }),
    /** 걸린 타이머가 정확히 이 `ms`들뿐이 되면(이미 그렇다면 곧) 이행한다: 다른 타이머가 지워지거나 돌 때까지 기다린다. */
    whenOnlyScheduled: (...ms: number[]) =>
      new Promise<void>((arrived) => {
        if (sameTimers(ms)) arrived();
        else onlyWaiters.push({ ms, arrived });
      }),
    clearTimeout: (handle: unknown) => {
      timers.delete(handle as number);
      settleOnly();
    },
    scheduled,
    untilNext: () =>
      timers.size
        ? Math.min(...[...timers.values()].map((timer) => timer.at)) - now
        : undefined,
    /** Runs due timers in order, including ones a callback sets on the way (a stop timer that sets a kill timer runs both). */
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const next = [...timers]
          .filter(([, timer]) => timer.at <= until)
          .sort(([ha, a], [hb, b]) => a.at - b.at || ha - hb)[0];
        if (!next) break;
        const [handle, timer] = next;
        timers.delete(handle);
        now = timer.at;
        timer.callback();
        settleOnly();
      }
      now = until;
    },
  };
}

type CommandCheckDetail = { command: string; stderr: string } & (
  | { code: "TIMED_OUT"; limitMs: number }
  | { code: "SIGNALLED"; signal: NodeJS.Signals }
  | { code: "NOT_RUN" }
);

function commandCheckMessage(detail: CommandCheckDetail) {
  switch (detail.code) {
    case "TIMED_OUT":
      return `${detail.command} did not end within ${detail.limitMs} ms`;
    case "SIGNALLED":
      return `${detail.command} was ended by ${detail.signal}`;
    case "NOT_RUN":
      return `${detail.command} could not be run`;
  }
}

/** 쓸 수 있는지 보려고 띄운 명령이 스스로 답하지 못했다. 없다는 답이 아니다. */
export class CommandCheckFailure extends Error {
  override readonly name = "CommandCheckFailure";
  readonly code: CommandCheckDetail["code"];
  readonly detail: CommandCheckDetail;
  constructor(detail: CommandCheckDetail, options?: ErrorOptions) {
    super(
      `${commandCheckMessage(detail)}; stderr: ${detail.stderr || "(none)"}`,
      options
    );
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 확인 명령을 돌려, 쓸 수 없으면 그 까닭을 답한다: 명령이 없거나 스스로 실패로 끝났다. 시한을 넘기거나 신호로 끝나거나 띄우지 못한 것은
 * 재지 못한 것이라 던진다. `limitMs`는 그 명령 한 번의 상한이고, 지나면 SIGKILL로 끝낸다.
 */
export function commandFailure(
  command: string,
  args: string[],
  limitMs: number
): string | undefined {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: limitMs,
    killSignal: "SIGKILL",
  });
  const line = [command, ...args].join(" ");
  const seen = { command: line, stderr: result.stderr?.trim() ?? "" };
  const { error } = result;
  if (error !== undefined) {
    if (hasErrorCode("ENOENT")(error)) return `${line}: 명령이 없다(ENOENT)`;
    throw new CommandCheckFailure(
      hasErrorCode("ETIMEDOUT")(error)
        ? { code: "TIMED_OUT", limitMs, ...seen }
        : { code: "NOT_RUN", ...seen },
      { cause: error }
    );
  }
  if (result.signal !== null)
    throw new CommandCheckFailure({
      code: "SIGNALLED",
      signal: result.signal,
      ...seen,
    });
  if (result.status === 0) return undefined;
  return `${line}, 종료 코드 ${result.status}, stderr: ${seen.stderr || "(없음)"}`;
}

/** 권한을 뺀 자리에 그 일을 해 본다. 거절되면 막히는 것이고 되면 막히지 않는 것이다. 다른 실패는 재지 못한 것이라 그대로 나간다. */
async function stoppedByMode(
  at: string,
  mode: number,
  work: () => Promise<unknown>
): Promise<boolean> {
  let stopped = false;
  await attemptAll(
    [
      async () => {
        await chmod(at, mode);
        try {
          await work();
        } catch (error) {
          if (!hasErrorCode("EACCES", "EPERM")(error)) throw error;
          stopped = true;
        }
      },
      () => chmod(at, 0o700),
    ],
    "the permission check failed"
  );
  return stopped;
}

/** 파일 하나가 든 임시 폴더에서 재고 그 자리에서 치운다. 시험 파일을 읽는 때 재므로 소유자가 없다. */
async function inModeFolder<T>(
  look: (folder: string, file: string) => Promise<T>
): Promise<T> {
  const folder = await mkdtemp(path.join(tmpdir(), "babojubot-mode-"));
  let seen: { value: T } | undefined;
  await attemptAll(
    [
      async () => {
        const file = path.join(folder, "file");
        await writeFile(file, "x");
        seen = { value: await look(folder, file) };
      },
      () => removeFolder(folder),
    ],
    "the permission check failed"
  );
  return seen!.value;
}

/** 쓰기 권한을 뺀 파일에 쓰지 못하는가. Windows의 읽기 전용 표시도 쓰기를 막는다. */
export async function unwritableByMode(): Promise<Probed<true>> {
  const stopped = await inModeFolder((_folder, file) =>
    stoppedByMode(file, 0o400, () => appendFile(file, "y"))
  );
  return probeEnvironment<true>({
    need: "unwritable-by-mode",
    probe: () =>
      stopped
        ? { value: true }
        : { missing: "쓰기 권한을 뺀 파일에도 쓸 수 있다" },
  });
}

/** 권한 비트로 읽기와 폴더 안 바꾸기를 막을 수 있는가. */
export async function unreadableByMode(): Promise<Probed<true>> {
  const stopped = await inModeFolder(async (folder, file) => ({
    read: await stoppedByMode(file, 0o000, () => readFile(file)),
    change: await stoppedByMode(folder, 0o500, () =>
      mkdir(path.join(folder, "added"))
    ),
  }));
  return probeEnvironment<true>({
    need: "unreadable-by-mode",
    probe: () => {
      if (!stopped.read)
        return { missing: "읽기 권한을 뺀 파일도 읽을 수 있다" };
      return stopped.change
        ? { value: true }
        : { missing: "쓰기 권한을 뺀 폴더도 바꿀 수 있다" };
    },
  });
}

/** Windows는 링크 만들기 권한(관리자·개발자 모드)이 없으면 EPERM이다. 폴더 링크(junction)는 권한 없이 만들어 이 확인이 필요 없다. */
export const fileLinks = ({ say }: { say?: (line: string) => void } = {}) =>
  probeEnvironment({
    ...(say === undefined ? {} : { say }),
    need: "file-links",
    probe: () => {
      const link = path.join(tmpdir(), `babojubot-link-${randomUUID()}`);
      try {
        symlinkSync(`${link}.target`, link, "file");
      } catch (error) {
        if (hasErrorCode("EPERM")(error))
          return {
            missing:
              "파일 링크를 만들 권한이 없다(EPERM). Windows는 관리자 권한이나 개발자 모드에서만 만든다",
            cause: error,
          };
        throw error;
      }
      unlinkSync(link);
      return { value: true as const };
    },
  });

type RequiredTestDetail =
  | { code: "BAD_SETTING"; variable: string; value: string }
  | { code: "UNAVAILABLE"; variable: string; what: string; missing: string };

function requiredTestMessage(detail: RequiredTestDetail) {
  switch (detail.code) {
    case "BAD_SETTING":
      return `${detail.variable}는 1(필수)이거나 비어 있어야 한다: ${JSON.stringify(detail.value)}`;
    case "UNAVAILABLE":
      return `${detail.variable}=1이라 ${detail.what} 시험은 필수인데 쓸 수 없다: ${detail.missing}`;
  }
}

/** 환경 변수가 필수로 정한 시험을 이 컴퓨터에서 돌릴 수 없거나, 그 변수 값이 잘못됐다. */
export class RequiredTestFailure extends Error {
  override readonly name = "RequiredTestFailure";
  readonly code: RequiredTestDetail["code"];
  readonly detail: RequiredTestDetail;
  constructor(detail: RequiredTestDetail, options?: ErrorOptions) {
    super(requiredTestMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 읽은 값이 프로세스 번호(양의 정수)가 아니다. */
export class NotAProcessNumber extends Error {
  override readonly name = "NotAProcessNumber";
  readonly what: string;
  readonly value: unknown;
  constructor(what: string, value: unknown) {
    super(`${what} is not a process number: ${JSON.stringify(value)}`);
    this.what = what;
    this.value = value;
  }
}

/**
 * 그 필요조건을 이 컴퓨터에서 잰다. CI가 그 단계에 필요조건의 변수를 `1`로 두면 없다는 결과를 던져 시험 파일이 실패하고, 없으면(로컬) 까닭을
 * 출력하고 건너뛸 기록을 돌려준다. 표가 없다고 한 OS에서는 재지 않는다. 변수의 `1`·빈 값 밖의 값은 던진다.
 */
export function probeEnvironment<T>({
  need,
  probe,
  say = console.log,
  system = testSystem(),
}: {
  need: ProbedNeed;
  probe: () => { value: T } | { missing: string; cause?: unknown };
  /** 건너뛰는 까닭을 남기는 곳. */
  say?: (line: string) => void;
  system?: TestSystem;
}): Probed<T> {
  const { what, variable } = probedNeed(need);
  const required = process.env[variable] ?? "";
  if (required !== "" && required !== "1")
    throw new RequiredTestFailure({
      code: "BAD_SETTING",
      variable,
      value: required,
    });
  const found = missingOn(need, system)
    ? { missing: `${system}에는 없다` }
    : probe();
  if ("value" in found) return { value: found.value };
  const { missing } = found;
  if (required === "1")
    throw new RequiredTestFailure(
      { code: "UNAVAILABLE", variable, what, missing },
      "cause" in found ? { cause: found.cause } : undefined
    );
  say(`[${what}] 쓸 수 없어 건너뜁니다: ${missing}`);
  return { absent: { need, system, detail: missing } };
}

/** 그대로 `Number`로 바꾸면 빈 글자는 0(프로세스 그룹 전체에 가는 신호)이, 잘린 글자는 NaN(대상 없이 지나가는 확인)이 된다. 그래서 숫자이거나 숫자 글자인 양의 정수만 받는다. */
export function reportedPid(value: unknown, what: string): number {
  const pid =
    typeof value === "string" && /^\s*\d+\s*$/.test(value)
      ? Number(value)
      : value;
  if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0)
    return pid;
  throw new NotAProcessNumber(what, value);
}

/** 진단 줄 하나에서 시험이 보는 것. 글은 사람이 읽는 안내라 돌려주지 않는다. 줄에 없는 칸은 여기에도 없다. */
export type LoggedDiagnostic = {
  event: string;
  fields?: Record<string, unknown>;
  cause?: string;
};

function readDiagnostic(line: string): LoggedDiagnostic | undefined {
  const [, event, fields, cause] =
    /^\[([^\s[\].]+\.[^\s[\].]+)\] [^{}\r\n]+?(?: (\{.*\}))?(?: \(([^()\s]+)\))?$/.exec(
      line
    ) ?? [];
  if (event === undefined) return undefined;
  return {
    event,
    ...(fields !== undefined && {
      fields: JSON.parse(fields) as Record<string, unknown>,
    }),
    ...(cause !== undefined && { cause }),
  };
}

/** 로그 호출마다의 진단. `diagnostic`이 남긴 줄이 아닌 호출이 섞여 있으면 던진다. */
export function loggedDiagnostics(
  calls: readonly (readonly unknown[])[]
): LoggedDiagnostic[] {
  return calls.map((call) => {
    const [line, ...rest] = call;
    const read =
      typeof line === "string" && rest.length === 0
        ? readDiagnostic(line)
        : undefined;
    if (!read)
      throw new Error(
        `a log call did not pass one diagnostic line: ${call.map(String).join(", ")}`
      );
    return read;
  });
}

/** 다른 프로그램의 출력에 든 진단. `[묶음.사건]`으로 시작하지 않는 줄(준비 줄, 다른 프로그램의 글)은 건너뛰고, 그렇게 시작하면서 진단 모양이 아닌 줄은 던진다. */
export const diagnosticsIn = (output: string): LoggedDiagnostic[] =>
  output.split(/\r?\n/).flatMap((line) => {
    const read = readDiagnostic(line);
    if (!read && /^\[[^\s[\]]+\.[^\s[\]]+\]/.test(line))
      throw new Error(`a printed line is not one diagnostic line: ${line}`);
    return read ?? [];
  });
