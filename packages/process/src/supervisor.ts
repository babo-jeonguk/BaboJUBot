import { randomUUID } from "node:crypto";
import {
  failureCode,
  failureMessage,
  invariantBroken,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  superviseTree,
  endLimitMs,
  stopGraceMs,
  supervisorOwnEndMs,
  supervisorStopLimitMs,
  stopProblemOf,
  trialLimitMs,
  TreeStopFailure,
  windowsLaunch,
  type EndConfirmed,
  type NotStarted,
  type RecordedSupervisor,
  type StartUnknown,
  type SupervisorCommand,
  type TreeExit,
  type TreeStopProblem,
} from "./supervised.ts";
import { windowsCommand } from "./windows-command.ts";
import type { Timers } from "./within.ts";

export { supervisorProtocol } from "./supervised.ts";

const windows = () => process.platform === "win32";

type System = { platform: string; arch: string };

function buildTarget({ platform, arch }: System) {
  const targets: unknown = JSON.parse(
    readFileSync(new URL("../supervisor/targets.json", import.meta.url), "utf8")
  );
  if (typeof targets !== "object" || targets === null) return undefined;
  const target: unknown = Reflect.get(targets, `${platform} ${arch}`);
  return typeof target === "string" ? target : undefined;
}

/** 시험 실행을 끄기 전에 본 것. */
export type TrialStage =
  | { stage: "NOT_STARTED"; start: NotStarted }
  | { stage: "START_UNKNOWN"; start: StartUnknown }
  | { stage: "EXIT"; exit: TreeExit }
  | { stage: "PASSED" };

/** 시험 실행이 기다리던 것. 끄기면 그 전에 본 것과 함께다. */
export type TrialWait =
  { for: "START" } | { for: "EXIT" } | { for: "STOP"; after: TrialStage };

/** 감독 실행기를 쓸 수 없는 까닭. 사람이 읽는 `reason`과 함께 다닌다. `failure`는 던져진 것의 code나 class 이름이다. */
export type SupervisorProblem =
  | { code: "NOT_PREPARED" }
  | { code: "NO_BUILD"; platform: string; arch: string }
  | { code: "NOT_FOUND"; file: string }
  | { code: "PREPARE_THREW"; failure: string }
  | { code: "TRIAL_NOT_STARTED"; start: NotStarted }
  | { code: "TRIAL_EXIT"; exit: TreeExit }
  | { code: "TRIAL_STOP_FAILED"; after: TrialStage; stop: TreeStopProblem }
  | { code: "TRIAL_THREW"; failure: string }
  | {
      code: "TRIAL_TIMEOUT";
      limitMs: number;
      endConfirmed: boolean;
      waiting: TrialWait;
    };
export type SupervisorUnavailable = {
  reason: string;
  problem: SupervisorProblem;
  /** 준비 중에 던져진 것이 있으면 그 원래 오류. */
  cause?: unknown;
};

/** 그 체제의 실행기 빌드 파일, 빌드가 없는 체제면 그 까닭. 준비는 이 프로세스의 체제로 부른다. */
export function supervisorBuild(
  system: System = { platform: process.platform, arch: process.arch }
): { file: string } | SupervisorUnavailable {
  const target = buildTarget(system);
  if (target === undefined)
    return {
      reason: `this system (${system.platform} ${system.arch}) has no supervisor build`,
      problem: { code: "NO_BUILD", ...system },
    };
  const name =
    system.platform === "win32"
      ? "babojubot-supervisor.exe"
      : "babojubot-supervisor";
  return {
    file: fileURLToPath(
      new URL(`../supervisor/target/${target}/release/${name}`, import.meta.url)
    ),
  };
}

export type Supervisor =
  | { ok: true; file: string; boot?: string }
  | ({ ok: false } & SupervisorUnavailable);
let supervisor: Supervisor | undefined;

export type SupervisorLaunch =
  | { kind: "launch"; launch: SupervisorCommand }
  | ({ kind: "unavailable" } & SupervisorUnavailable)
  /** Windows에서 프로그램을 찾지 못했다(ENOENT 시작 실패로 알린다). */
  | { kind: "not-found" };

function unavailableOf(
  prepared: Extract<Supervisor, { ok: false }> | undefined
): SupervisorUnavailable {
  return prepared
    ? {
        reason: prepared.reason,
        problem: prepared.problem,
        ...("cause" in prepared && { cause: prepared.cause }),
      }
    : {
        reason:
          "the supervisor was not prepared in this process (prepareSupervisor)",
        problem: { code: "NOT_PREPARED" },
      };
}

export function supervisorUnavailable() {
  return supervisor?.ok ? undefined : unavailableOf(supervisor);
}

/** 이 부팅의 식별자. 식별자가 없는 체제(Windows)이거나 준비·읽기에 실패했으면 `undefined`다. */
export const supervisorBoot = () =>
  supervisor?.ok ? supervisor.boot : undefined;

/** 가장 긴 길: 기록된 실행기의 끝(제 상한을 넘기면 끝낸 뒤 다시) → 표식을 가진 프로그램의 끄기(확인할 수 없는 것의 다시 보기까지). */
export const cleanupAnswerMs =
  supervisorOwnEndMs + endLimitMs + stopGraceMs + supervisorStopLimitMs;

/**
 * 서버와 실행기가 함께 죽은 실행이 남긴 것을 끝내고, 무엇을 확인했는지 돌려준다. `supervisor-gone`이면 남은 것이 끝났다고 보지 않는다.
 * 끝내지 못했거나 답을 받지 못하면 까닭과 함께 던진다.
 */
export async function cleanThroughSupervisor({
  lease,
  recorded,
  clock,
}: {
  lease: string;
  recorded: RecordedSupervisor;
  /** 답을 기다리는 상한을 잰다. */
  clock: Timers;
}): Promise<EndConfirmed> {
  if (!supervisor?.ok) {
    const { reason, problem } = unavailableOf(supervisor);
    throw new TreeStopFailure(
      "SUPERVISOR_UNAVAILABLE",
      `the supervisor cannot clean up: ${reason}`,
      { supervisorProblem: problem }
    );
  }
  const { answered } = superviseTree(
    { file: supervisor.file, args: [], options: {} },
    {
      command: [supervisor.file],
      args: [],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "ignore", "ignore"],
      clock,
    },
    lease,
    { inherited: {}, clean: recorded }
  );
  return answered(cleanupAnswerMs);
}

export function supervisorLaunch(
  command: readonly [string, ...string[]],
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd: string }
): SupervisorLaunch {
  // Windows에서 찾지 못한 프로그램은 준비와 상관없이 먼저 가려 둔다(ENOENT 시작 실패로 알린다).
  const resolved = windows()
    ? windowsCommand(command[0], [...command.slice(1), ...args], options)
    : undefined;
  if (windows() && !resolved) return { kind: "not-found" };
  if (!supervisor?.ok)
    return { kind: "unavailable", ...unavailableOf(supervisor) };
  return {
    kind: "launch",
    launch: resolved
      ? windowsLaunch(
          supervisor.file,
          resolved.application,
          resolved.commandLine
        )
      : { file: supervisor.file, args: [...command, ...args], options: {} },
  };
}

const windowsFolder = () =>
  process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";

async function trial(file: string, clock: Timers): Promise<Supervisor> {
  const command = windows()
    ? windowsLaunch(
        file,
        path.join(windowsFolder(), "System32", "cmd.exe"),
        "cmd.exe /d /c exit 7"
      )
    : { file, args: ["/bin/sh", "-c", "exit 7"], options: {} };
  const { tree, boot, abandon } = superviseTree(
    command,
    {
      command: windows() ? ["cmd.exe"] : ["/bin/sh"],
      args: [],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      stdio: ["ignore", "ignore", "ignore"],
      clock,
    },
    randomUUID(),
    // 시험 프로그램에는 이 프로세스가 물려받은 바깥 표식을 넘기지 않는다. 표식의 모양은 실제 실행이 확인한다.
    { inherited: {} }
  );
  let waiting: TrialWait = { for: "START" };
  const stopAfter = (after: TrialStage) => {
    waiting = { for: "STOP", after };
  };
  /** 끄기가 던진 실패는 끄기 전에 본 것과 함께, 그 밖에 던진 것은 그 code나 class 이름으로 남긴다. */
  const thrownProblem = (error: unknown): SupervisorProblem => {
    if (!(error instanceof TreeStopFailure))
      return { code: "TRIAL_THREW", failure: failureCode(error) };
    switch (waiting.for) {
      case "START":
      case "EXIT":
        return { code: "TRIAL_THREW", failure: failureCode(error) };
      case "STOP":
        return {
          code: "TRIAL_STOP_FAILED",
          after: waiting.after,
          stop: stopProblemOf(error),
        };
    }
  };
  const run = async (): Promise<Supervisor> => {
    const start = await tree.started;
    switch (start.kind) {
      case "not-started":
        stopAfter({ stage: "NOT_STARTED", start: start.failure });
        await tree.stop();
        return {
          ok: false,
          reason: start.reason,
          problem: { code: "TRIAL_NOT_STARTED", start: start.failure },
          ...(start.error !== undefined && { cause: start.error }),
        };
      case "start-unknown":
        stopAfter({ stage: "START_UNKNOWN", start: start.failure });
        await tree.stop();
        return invariantBroken(
          "a trial whose start is unknown was stopped as if it had ended"
        );
      case "running":
        break;
    }
    waiting = { for: "EXIT" };
    const exit = await tree.exited;
    if (exit.code !== 7) {
      stopAfter({ stage: "EXIT", exit });
      await tree.stop();
      return {
        ok: false,
        reason: `the supervisor's trial program ended with ${exit.signal ?? `code ${exit.code}`}, not code 7`,
        problem: { code: "TRIAL_EXIT", exit },
      };
    }
    stopAfter({ stage: "PASSED" });
    try {
      await tree.stop({ graceMs: 0 });
    } catch (error) {
      // 시험 프로그램은 아무것도 띄우지 않아, 확인하지 못한 프로그램은 이 시험의 것이 아니다.
      if (
        !(error instanceof TreeStopFailure) ||
        error.leftReason !== "UNCHECKED"
      )
        throw error;
    }
    const known = await boot;
    return { ok: true, file, ...(known !== undefined && { boot: known }) };
  };
  const { promise: limitPassed, resolve: passLimit } =
    Promise.withResolvers<void>();
  const timer = clock.setTimeout(passLimit, trialLimitMs);
  try {
    return await Promise.race([
      run().catch((error: unknown): Supervisor => ({
        ok: false,
        reason: `the supervisor's trial did not end as it should: ${failureMessage(error)}`,
        problem: thrownProblem(error),
        cause: error,
      })),
      limitPassed.then(async (): Promise<Supervisor> => {
        // 끄기가 실행기를 끝내면 기다리던 시작·끝이 알려져 `waiting`이 바뀌므로 시한 때의 값을 먼저 잡는다.
        const waited = waiting;
        const unconfirmed = await abandon().then(
          () => undefined,
          (error: unknown) => error
        );
        return {
          ok: false,
          reason: `the supervisor's trial did not finish within ${trialLimitMs} ms; ${
            unconfirmed === undefined
              ? "the supervisor was ended"
              : `and the supervisor's end could not be confirmed: ${failureMessage(unconfirmed)}`
          }`,
          problem: {
            code: "TRIAL_TIMEOUT",
            limitMs: trialLimitMs,
            endConfirmed: unconfirmed === undefined,
            waiting: waited,
          },
        };
      }),
    ]);
  } finally {
    clock.clearTimeout(timer);
  }
}

/** `clock`은 시험 실행의 상한과 그 끄기를 잰다. */
export async function prepareSupervisor(options: {
  clock: Timers;
  file?: string;
}): Promise<Supervisor> {
  try {
    const build =
      options.file === undefined ? supervisorBuild() : { file: options.file };
    supervisor =
      "problem" in build
        ? { ok: false, ...build }
        : !existsSync(build.file)
          ? {
              ok: false,
              reason: `the supervisor program was not found at ${build.file}; build it with "pnpm --filter @babojubot/process run build"`,
              problem: { code: "NOT_FOUND", file: build.file },
            }
          : await trial(build.file, options.clock);
  } catch (error) {
    supervisor = {
      ok: false,
      reason: `the supervisor could not be prepared: ${failureMessage(error)}`,
      problem: { code: "PREPARE_THREW", failure: failureCode(error) },
      cause: error,
    };
  }
  if (!supervisor.ok)
    diagnostic(
      "warn",
      "process.supervisor-unavailable",
      'the supervisor is not available, so runs are refused until it is; if its program is missing, build it with "pnpm --filter @babojubot/process run build"',
      { fields: { problem: supervisor.problem } }
    );
  return supervisor;
}
