import { spawn } from "node:child_process";
import { combinedFailure } from "@babojubot/contracts/failure";
import type { Clock } from "./clock.ts";
import { collectOutput } from "./collect-output.ts";
import type { Timers } from "./within.ts";

/**
 * Node.js `timeout`은 신호만 보내고 끝을 기다려, 신호를 무시하면 끝나지 않는다. 그래서 시한에 SIGKILL을 보내고 유예 뒤에도 끝나지 않으면 던진다.
 * 트리가 아니라 띄운 프로세스 하나만 끈다.
 */

export const killGraceMs = 5_000;
export const drainMs = 1_000;

export type BoundedExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** 시한·취소로 SIGKILL을 보냈다. */
  killed: boolean;
  /** A post-launch error does not tell us how the child ended. */
  childError?: unknown;
};

export type WatchedChild = {
  readonly pid?: number | undefined;
  kill(signal: NodeJS.Signals): boolean;
  on(event: "error", listener: (error: Error) => void): unknown;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): unknown;
};

type BoundChildDetail = {
  code: "NOT_ENDED_AFTER_KILL";
  pid: number | undefined;
  graceMs: number;
};

/** 시한·취소로 SIGKILL을 보낸 뒤 유예 안에 프로세스의 끝을 보지 못했다. */
export class BoundChildFailure extends Error {
  override readonly name = "BoundChildFailure";
  readonly code: BoundChildDetail["code"];
  readonly detail: BoundChildDetail;
  constructor(detail: BoundChildDetail, options?: ErrorOptions) {
    super(
      `process ${detail.pid} did not end within ${detail.graceMs} ms after SIGKILL`,
      options
    );
    this.code = detail.code;
    this.detail = detail;
  }
}

export function boundChild(
  child: WatchedChild,
  {
    clock,
    limitMs,
    signal,
    graceMs = killGraceMs,
  }: {
    clock: Timers;
    limitMs: number;
    signal?: AbortSignal;
    graceMs?: number;
  }
): Promise<BoundedExit> {
  return new Promise((resolve, reject) => {
    let killed = false;
    let settled = false;
    let grace: unknown;
    let childError: unknown;
    const finish = (done: () => void) => {
      if (settled) return;
      settled = true;
      clock.clearTimeout(limit);
      clock.clearTimeout(grace);
      signal?.removeEventListener("abort", kill);
      done();
    };
    const kill = () => {
      if (killed || settled) return;
      killed = true;
      // 이미 끝나 신호를 보내지 못해도 끝은 아래 exit가 알린다.
      grace = clock.setTimeout(
        () =>
          finish(() =>
            reject(
              new BoundChildFailure(
                { code: "NOT_ENDED_AFTER_KILL", pid: child.pid, graceMs },
                childError === undefined ? undefined : { cause: childError }
              )
            )
          ),
        graceMs
      );
      child.kill("SIGKILL");
    };
    const limit = clock.setTimeout(kill, limitMs);
    // An already-aborted signal can make kill emit an error synchronously.
    child.on("error", (error) => {
      // 띄운 뒤의 오류(신호를 보내지 못함)는 끝이 아니다. 끝은 exit와 유예가 정한다.
      if (child.pid === undefined) finish(() => reject(error));
      else if (!settled)
        childError =
          childError === undefined
            ? error
            : combinedFailure([childError, error], "child process errors");
    });
    child.once("exit", (code, exitSignal) =>
      finish(() => {
        const exit = { code, signal: exitSignal, killed };
        resolve(childError === undefined ? exit : { ...exit, childError });
      })
    );
    signal?.addEventListener("abort", kill, { once: true });
    if (signal?.aborted) kill();
  });
}

type CommandOptions = {
  /** 시한과, 끝을 기다리는 유예를 잰다. */
  clock: Clock;
  limitMs: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
};

/** 출력을 받지 않는 짧은 명령. 답은 종료 code뿐이다. */
export async function runCommand(
  file: string,
  args: readonly string[],
  { cwd, env, ...bound }: CommandOptions
): Promise<BoundedExit> {
  const child = spawn(file, [...args], {
    cwd,
    env,
    stdio: "ignore",
    windowsHide: true,
  });
  const exit = await boundChild(child, bound);
  if (exit.childError !== undefined) throw exit.childError;
  return exit;
}

export type BoundedRun = BoundedExit & {
  stdout: string;
  stderr: string;
  /** 상한을 넘어 뒤를 버린 스트림. 정확히 상한이면 넘은 것이 아니다. */
  excess: { stdout: boolean; stderr: boolean };
};

/** 명령은 끝났는데 출력이 닫히지 않았다: 자손이 쥐고 있어 출력이 다 왔는지 모른다. `run`은 그때까지의 끝과 출력이다. */
export class CommandOutputOpen extends Error {
  override readonly name = "CommandOutputOpen";
  readonly code = "OUTPUT_OPEN_AFTER_END";
  readonly run: BoundedRun;
  constructor(run: BoundedRun) {
    super(
      "the output did not close after the command ended",
      run.childError === undefined ? undefined : { cause: run.childError }
    );
    this.run = run;
  }
}

/** 상한에 걸친 글자는 뺀다. */
const textOf = (output: ReturnType<typeof collectOutput>) =>
  new TextDecoder("utf-8", { ignoreBOM: true }).decode(output.bytes(), {
    stream: output.excess(),
  });

/** 닫혔는지 답한다. 기다리는 중에 취소되면 더 기다리지 않는다. */
async function closesWithin(
  clock: Timers,
  closed: Promise<unknown>,
  ms: number,
  signal: AbortSignal | undefined
) {
  let timer: unknown;
  let giveUp = () => {};
  try {
    return await Promise.race([
      closed.then(() => true),
      new Promise<false>((resolve) => {
        giveUp = () => resolve(false);
        timer = clock.setTimeout(giveUp, ms);
        signal?.addEventListener("abort", giveUp, { once: true });
      }),
    ]);
  } finally {
    clock.clearTimeout(timer);
    signal?.removeEventListener("abort", giveUp);
  }
}

/** 출력을 받는 짧은 명령. 돌려주면 명령이 끝났고 두 출력이 닫혔다. 닫힘은 남은 시한 동안 기다린다(적어도 `drainMs`). */
export async function readCommand(
  file: string,
  args: readonly string[],
  {
    cwd,
    env,
    maxOutputBytes,
    ...bound
  }: CommandOptions & { maxOutputBytes: number }
): Promise<BoundedRun> {
  const deadline = bound.clock.now() + bound.limitMs;
  const child = spawn(file, [...args], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const stdout = collectOutput(child.stdout, maxOutputBytes);
  const stderr = collectOutput(child.stderr, maxOutputBytes);
  try {
    const exit = await boundChild(child, bound);
    const closed = await closesWithin(
      bound.clock,
      Promise.all([stdout.closed, stderr.closed]),
      exit.killed ? drainMs : Math.max(drainMs, deadline - bound.clock.now()),
      bound.signal
    );
    const run: BoundedRun = {
      ...exit,
      stdout: textOf(stdout),
      stderr: textOf(stderr),
      excess: { stdout: stdout.excess(), stderr: stderr.excess() },
    };
    if (!closed) throw new CommandOutputOpen(run);
    return run;
  } finally {
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
