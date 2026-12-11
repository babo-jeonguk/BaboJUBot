import type { Clock, TreeExit, TreeStart } from "@babojubot/process";

/**
 * `delivered` settles with why the brief could not be sent (an error code), or undefined once sent; it settles on its
 * own once the tree is confirmed stopped. `abandonBrief` ends a write still going and returns at once why the send failed,
 * that it was not all written yet, or undefined when it was sent.
 */
export interface WorkerTree {
  started: Promise<TreeStart>;
  exited: Promise<TreeExit>;
  stop: () => Promise<void>;
  delivered: Promise<string | undefined>;
  abandonBrief: () => string | undefined;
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
  }
}

export interface AttemptResult {
  /** What the attempt was being stopped for; absent when its worker ended on its own and the stop went through. */
  stopped?: StopReason;
  /** The worker's leader exit, if it was seen. */
  exit?: TreeExit;
  stopFailure?: unknown;
  spawnError?: string;
  sendFailure?: string;
}

type Launched = { tree: WorkerTree } | { refused: string };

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
    } catch (error) {
      return {
        refused: error instanceof Error ? error.message : String(error),
      };
    }
  }

  function attempt(launched: Launched, deadlineAt: number) {
    if ("refused" in launched)
      return Promise.resolve<AttemptResult>({ spawnError: launched.refused });
    const { tree } = launched;
    return new Promise<AttemptResult>((done) => {
      let stopping: StopReason | undefined;
      let exit: TreeExit | undefined;
      let finished = false;
      const timers: unknown[] = [];
      // The attempt's result also says whether its brief reached the worker. A tree confirmed stopped has no reader left, so
      // its write ends (sent, or failed because the worker's input closed) and the attempt waits for that. A failed stop or
      // start leaves that unknown: a live worker that never reads would hold the write forever, so the attempt ends it now.
      const finish = (result: AttemptResult) => {
        if (finished) return;
        finished = true;
        for (const timer of timers) clock.clearTimeout(timer);
        stopCurrent = undefined;
        const withSend = (sendFailure: string | undefined) =>
          sendFailure === undefined ? result : { ...result, sendFailure };
        if (result.stopFailure || result.spawnError)
          done(withSend(tree.abandonBrief()));
        else void tree.delivered.then((sent) => done(withSend(sent)));
      };
      // From here on the attempt waits for the stop only: its leader may end long before the rest of its tree.
      const stopFor = (reason: StopReason) => {
        if (stopping || finished) return;
        stopping = reason;
        for (const timer of timers) clock.clearTimeout(timer);
        tree.stop().then(
          () => finish({ stopped: reason, exit }),
          (error: unknown) =>
            finish({ stopped: reason, exit, stopFailure: error })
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
      void tree.started.then((started) => {
        if (started.kind === "failed" && !stopping)
          finish({ spawnError: started.reason });
      });
      void tree.exited.then((ended) => {
        exit = ended;
        if (stopping || finished) return;
        // The worker ended on its own. Stop what it left running; the attempt ends with that stop.
        stopping = "exit";
        for (const timer of timers) clock.clearTimeout(timer);
        tree.stop().then(
          () => finish({ exit }),
          (error: unknown) =>
            finish({ stopped: "exit", exit, stopFailure: error })
        );
      });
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
        !result.spawnError &&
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
}): [status: string, exitCode: number] {
  if (result.spawnError) return [`spawn failed: ${result.spawnError}`, 4];
  if (result.stopFailure) {
    const when = result.stopped === "exit" ? "after it ended" : result.stopped;
    return [
      `could not confirm the worker process tree stopped (${when}): ${stopReasonOf(result.stopFailure)}`,
      4,
    ];
  }
  const signal =
    requested ?? (isStopSignal(result.stopped) ? result.stopped : undefined);
  if (signal) return [`stopped by ${signal}`, 128 + signalNumbers[signal]];
  if (result.sendFailure)
    return [`could not send the brief: ${result.sendFailure}`, 4];
  if (errors.length) return ["error", 2];
  if (stoppedAtLimit(result.stopped) || (!session && now >= deadlineAt))
    return [`stopped after the ${limitMs / 60_000}-minute limit`, 4];
  if (!session) return ["no session started", 3];
  if (result.exit?.code !== 0)
    return [
      `opencode exited ${result.exit?.signal ?? result.exit?.code ?? "unknown"}`,
      4,
    ];
  return ["finished", 0];
}
