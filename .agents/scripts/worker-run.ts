import { attemptAll, failureMessage } from "@babojubot/contracts";
import type { Clock, TreeExit, TreeStart } from "@babojubot/process";

export type SendFailure =
  | { code: "WRITE_FAILED"; errno: string }
  | { code: "NO_STDIN" }
  | { code: "UNFINISHED" };

/**
 * `delivered` settles with why the brief could not be sent, or undefined once sent; it settles on its own once the tree is
 * confirmed stopped. `abandonBrief` ends a write still going and returns at once why the send failed, or undefined.
 */
export interface WorkerTree {
  started: Promise<TreeStart>;
  exited: Promise<TreeExit>;
  stop: () => Promise<void>;
  delivered: Promise<SendFailure | undefined>;
  abandonBrief: () => SendFailure | undefined;
}

export type StopSignal = "SIGHUP" | "SIGINT" | "SIGTERM";

export const maxAttempts = 2;

const signalNumbers: Record<StopSignal, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGTERM: 15,
};

const isStopSignal = (reason: string | undefined): reason is StopSignal =>
  reason === "SIGHUP" || reason === "SIGINT" || reason === "SIGTERM";

/** Why an attempt was being stopped; `exit` means its worker ended on its own. */
export type StopReason = "start-check" | "limit" | "exit" | StopSignal;

function stoppedAtLimit(stopped: StopReason | undefined): boolean {
  switch (stopped) {
    case "limit":
      return true;
    case "start-check":
    case "exit":
    case "SIGHUP":
    case "SIGINT":
    case "SIGTERM":
    case undefined:
      return false;
    default:
      return stopped satisfies never;
  }
}

type StartFailure = Extract<TreeStart, { kind: "not-started" }>["failure"];

export type SpawnFailure =
  | { code: "LAUNCH_REFUSED"; cause: unknown }
  | {
      code: "NOT_STARTED";
      failure: StartFailure;
      reason: string;
      cause?: unknown;
    };

export type Outcome =
  | { code: "FINISHED" }
  | { code: "SPAWN_FAILED"; failure: SpawnFailure }
  | { code: "STOP_UNCONFIRMED"; when: StopReason; stopFailure: unknown }
  | { code: "SIGNAL"; signal: StopSignal }
  | { code: "BRIEF_UNSENT"; send: SendFailure }
  | { code: "ERROR_EVENTS" }
  | { code: "LIMIT"; limitMs: number }
  | { code: "NO_SESSION" }
  | {
      code: "OPENCODE_EXIT";
      exitCode: number | null;
      signal: NodeJS.Signals | null;
    };

export interface AttemptResult {
  /** What the attempt was being stopped for; absent when its worker ended on its own and the stop went through. */
  stopped?: StopReason;
  /** The worker's leader exit, if it was seen. */
  exit?: TreeExit;
  /** The stop that could not be confirmed and why; its reason is also `stopped`. */
  stopFailure?: { when: StopReason; failure: unknown };
  spawnFailure?: SpawnFailure;
  sendFailure?: SendFailure;
}

type Launched = { tree: WorkerTree } | { spawnFailure: SpawnFailure };

export function createWorkerRun({
  launch,
  hasSession,
  startCheckMs,
  limitMs,
  clock,
}: {
  launch: () => WorkerTree;
  hasSession: () => boolean;
  startCheckMs: number;
  limitMs: number;
  clock: Clock;
}) {
  let requested: StopSignal | undefined;
  /** Stops the running attempt, if one is running. */
  let stopCurrent: ((reason: StopReason) => void) | undefined;

  function start(): Launched {
    try {
      return { tree: launch() };
    } catch (cause) {
      return { spawnFailure: { code: "LAUNCH_REFUSED", cause } };
    }
  }

  function attempt(launched: Launched, deadlineAt: number) {
    if ("spawnFailure" in launched)
      return Promise.resolve<AttemptResult>({
        spawnFailure: launched.spawnFailure,
      });
    const { tree } = launched;
    return new Promise<AttemptResult>((done, fail) => {
      let stopping: StopReason | undefined;
      let exit: TreeExit | undefined;
      let finished = false;
      const timers: unknown[] = [];
      // The attempt's result also says whether its brief reached the worker. A tree confirmed stopped has no reader left, so
      // its write ends (sent, or failed because the worker's input closed) and the attempt waits for that. A failed stop or
      // start leaves that unknown: a live worker that never reads would hold the write forever, so the attempt ends it now.
      const end = () => {
        finished = true;
        for (const timer of timers) clock.clearTimeout(timer);
        stopCurrent = undefined;
      };
      const finish = (result: AttemptResult) => {
        if (finished) return;
        end();
        const withSend = (sendFailure: SendFailure | undefined) =>
          sendFailure === undefined ? result : { ...result, sendFailure };
        if (result.stopFailure || result.spawnFailure)
          done(withSend(tree.abandonBrief()));
        else tree.delivered.then((sent) => done(withSend(sent)), fail);
      };
      // A tree's facts never reject. If one does, the attempt cannot go on: it stops the tree and fails with the cause.
      const lose = (cause: unknown) => {
        if (finished) return;
        end();
        attemptAll(
          [() => Promise.reject(cause), () => tree.stop()],
          "the worker's state was lost"
        ).catch(fail);
      };
      // From here on the attempt waits for the stop only: its leader may end long before the rest of its tree.
      const stopFor = (reason: StopReason) => {
        if (stopping || finished) return;
        stopping = reason;
        for (const timer of timers) clock.clearTimeout(timer);
        tree.stop().then(
          () => finish({ stopped: reason, exit }),
          (error: unknown) =>
            finish({
              stopped: reason,
              exit,
              stopFailure: { when: reason, failure: error },
            })
        );
      };
      stopCurrent = stopFor;
      timers.push(
        clock.setTimeout(() => {
          if (!hasSession()) stopFor("start-check");
        }, startCheckMs),
        clock.setTimeout(
          () => stopFor("limit"),
          Math.max(0, deadlineAt - clock.now())
        )
      );
      tree.started.then((started) => {
        if (started.kind === "not-started" && !stopping)
          finish({
            spawnFailure: {
              code: "NOT_STARTED",
              failure: started.failure,
              reason: started.reason,
              ...(started.error === undefined ? {} : { cause: started.error }),
            },
          });
      }, lose);
      tree.exited.then((ended) => {
        exit = ended;
        if (stopping || finished) return;
        // The worker ended on its own. Stop what it left running; the attempt ends with that stop.
        stopping = "exit";
        for (const timer of timers) clock.clearTimeout(timer);
        tree.stop().then(
          () => finish({ exit }),
          (error: unknown) =>
            finish({
              stopped: "exit",
              exit,
              stopFailure: { when: "exit", failure: error },
            })
        );
      }, lose);
      tree.delivered.catch(lose);
      if (requested) stopFor(requested);
    });
  }

  return {
    requestStop(signal: StopSignal) {
      requested ??= signal;
      stopCurrent?.(signal);
    },
    async run() {
      const deadlineAt = clock.now() + limitMs;
      let attempts = 0;
      let result: AttemptResult;
      do {
        attempts += 1;
        result = await attempt(start(), deadlineAt);
      } while (
        attempts < maxAttempts &&
        !requested &&
        !result.spawnFailure &&
        !result.stopFailure &&
        !stoppedAtLimit(result.stopped) &&
        clock.now() < deadlineAt &&
        !hasSession()
      );
      return { attempts, result, deadlineAt, requested };
    },
  };
}

/** A failed stop's cause, when it has one, is the supervisor's reason. */
function stopReasonOf(failure: unknown) {
  if (!(failure instanceof Error)) return String(failure);
  return failure.cause instanceof Error
    ? failure.cause.message
    : failure.message;
}

function sendFailureText(send: SendFailure): string {
  switch (send.code) {
    case "WRITE_FAILED":
      return send.errno;
    case "NO_STDIN":
      return "no standard input";
    case "UNFINISHED":
      return "not all written when the attempt ended";
    default:
      return send satisfies never;
  }
}

function spawnFailureText(failure: SpawnFailure): string {
  switch (failure.code) {
    case "LAUNCH_REFUSED":
      return failureMessage(failure.cause);
    case "NOT_STARTED":
      return failure.reason;
    default:
      return failure satisfies never;
  }
}

const briefUnsentPrefix = "could not send the brief: ";

/** What the runner summary's status line says for an outcome. */
export function statusText(detail: Outcome): string {
  switch (detail.code) {
    case "FINISHED":
      return "finished";
    case "SPAWN_FAILED":
      return `spawn failed: ${spawnFailureText(detail.failure)}`;
    case "STOP_UNCONFIRMED":
      return `could not confirm the worker process tree stopped (${detail.when === "exit" ? "after it ended" : detail.when}): ${stopReasonOf(detail.stopFailure)}`;
    case "SIGNAL":
      return `stopped by ${detail.signal}`;
    case "BRIEF_UNSENT":
      return `${briefUnsentPrefix}${sendFailureText(detail.send)}`;
    case "ERROR_EVENTS":
      return "error";
    case "LIMIT":
      return `stopped after the ${detail.limitMs / 60_000}-minute limit`;
    case "NO_SESSION":
      return "no session started";
    case "OPENCODE_EXIT":
      return `opencode exited ${detail.signal ?? detail.exitCode ?? "unknown"}`;
    default:
      return detail satisfies never;
  }
}

export function outcome({
  result,
  requested,
  deadlineAt,
  limitMs,
  session,
  errors,
  now = Date.now(),
}: {
  result: AttemptResult;
  requested?: StopSignal | undefined;
  deadlineAt: number;
  limitMs: number;
  session: string;
  errors: string[];
  now?: number;
}): { detail: Outcome; exitCode: number } {
  if (result.spawnFailure)
    return {
      detail: { code: "SPAWN_FAILED", failure: result.spawnFailure },
      exitCode: 4,
    };
  if (result.stopFailure)
    return {
      detail: {
        code: "STOP_UNCONFIRMED",
        when: result.stopFailure.when,
        stopFailure: result.stopFailure.failure,
      },
      exitCode: 4,
    };
  const signal =
    requested ?? (isStopSignal(result.stopped) ? result.stopped : undefined);
  if (signal)
    return {
      detail: { code: "SIGNAL", signal },
      exitCode: 128 + signalNumbers[signal],
    };
  if (result.sendFailure)
    return {
      detail: { code: "BRIEF_UNSENT", send: result.sendFailure },
      exitCode: 4,
    };
  if (errors.length) return { detail: { code: "ERROR_EVENTS" }, exitCode: 2 };
  if (stoppedAtLimit(result.stopped) || (!session && now >= deadlineAt))
    return {
      detail: { code: "LIMIT", limitMs },
      exitCode: 4,
    };
  if (!session) return { detail: { code: "NO_SESSION" }, exitCode: 3 };
  if (result.exit?.code !== 0)
    return {
      detail: {
        code: "OPENCODE_EXIT",
        exitCode: result.exit?.code ?? null,
        signal: result.exit?.signal ?? null,
      },
      exitCode: 4,
    };
  return { detail: { code: "FINISHED" }, exitCode: 0 };
}
