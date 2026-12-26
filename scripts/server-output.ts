import type { Readable } from "node:stream";
import { distinctParts, invariantBroken } from "@babojubot/contracts";
import type {
  Clock,
  LaunchedTree,
  TreeExit,
  TreeStart,
} from "@babojubot/process";

export type OutputTree = Pick<
  LaunchedTree,
  "stdout" | "stderr" | "started" | "exited"
>;

export type FailedStart = Exclude<TreeStart, { kind: "running" }>;
export type ExitOutput = "draining" | "closed" | "open";
export type ExitFact = { value: TreeExit; output: ExitOutput };

export type Facts = {
  match?: RegExpExecArray;
  startFailure?: FailedStart;
  outputFailures: unknown[];
  exit?: ExitFact;
};

export type FailureFact =
  | { kind: "not-started"; start: FailedStart }
  | { kind: "start-unreported"; ms: number }
  | { kind: "output-failed"; error: unknown }
  | { kind: "exited"; exit: ExitFact; afterReadyLine: boolean }
  | { kind: "stopped"; reason: unknown }
  | { kind: "late" };

export type ReadyOutcome =
  | { kind: "ready"; match: RegExpExecArray }
  | { kind: "failed"; failures: [FailureFact, ...FailureFact[]] };

export type WatchOutputOptions = {
  tailChars: number;
  readyPattern: RegExp;
  /** 표준 출력의 줄마다 부른다. */
  onLine?: (line: string) => void;
  timers: Clock;
  endLimitMs: number;
  startReportMs: number;
};

export type ReadyOptions = {
  signal?: AbortSignal;
  limitMs?: number;
};

export type OutputWatch = {
  tail(): string;
  facts(): Facts;
  ready(options: ReadyOptions): Promise<ReadyOutcome>;
};

export function failuresOf(
  facts: Facts,
  at: { signal?: AbortSignal; late?: boolean }
): FailureFact[] {
  const failures: FailureFact[] = [];
  if (facts.startFailure !== undefined)
    failures.push({ kind: "not-started", start: facts.startFailure });
  for (const error of distinctParts(facts.outputFailures))
    failures.push({ kind: "output-failed", error });
  if (facts.startFailure === undefined && facts.exit !== undefined)
    failures.push({
      kind: "exited",
      exit: facts.exit,
      afterReadyLine: facts.match !== undefined,
    });
  const signal = at.signal;
  if (signal !== undefined && signal.aborted) {
    const reason: unknown = signal.reason;
    failures.push({ kind: "stopped", reason });
  }
  if (at.late === true && facts.exit === undefined)
    failures.push({ kind: "late" });
  return failures;
}

export function exitFields(exit: ExitFact): {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  output: ExitOutput;
} {
  return {
    exitCode: exit.value.code,
    signal: exit.value.signal,
    output: exit.output,
  };
}

function isDrainingExit(exit: ExitFact): boolean {
  switch (exit.output) {
    case "draining":
      return true;
    case "closed":
    case "open":
      return false;
  }
}

function streamsOf(tree: OutputTree): { stdout: Readable; stderr: Readable } {
  const { stdout, stderr } = tree;
  if (stdout === null || stderr === null)
    invariantBroken("watchOutput requires piped stdout and stderr");
  return { stdout, stderr };
}

/**
 * 서버 트리의 출력 꼬리와 준비 줄·시작 실패·출력 오류·끝 사실을 만들 때부터 모은다.
 * 꼬리는 `tailChars`만큼 남기고, 끝난 출력은 `timers`의 `endLimitMs` 안에서 닫힘을 기다린다.
 */
export function watchOutput(
  tree: OutputTree,
  {
    tailChars,
    readyPattern,
    onLine,
    timers,
    endLimitMs,
    startReportMs,
  }: WatchOutputOptions
): OutputWatch {
  const { stdout, stderr } = streamsOf(tree);
  let stdoutTail = "";
  let stderrTail = "";
  let pendingLine = "";
  let match: RegExpExecArray | undefined;
  // 시작 보고는 트리의 첫 사실이고 감독 실행기가 늘 보낸다. 멈춤·시한 뒤에는 startReportMs까지만 기다린다.
  let startKnown = false;
  let startFailure: FailedStart | undefined;
  let outputFailures: readonly unknown[] = [];
  let lostFacts: readonly unknown[] = [];
  let exit: ExitFact | undefined;
  let drainTimer: unknown;
  let drainTimerArmed = false;
  let stdoutDone = stdout.readableEnded || stdout.destroyed;
  let stderrDone = stderr.readableEnded || stderr.destroyed;
  let stdoutCloseSeen = stdout.closed || stdout.destroyed;
  let stderrCloseSeen = stderr.closed || stderr.destroyed;
  let detached = false;
  const factListeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of [...factListeners]) listener();
  };
  const clearDrainTimer = (): void => {
    if (!drainTimerArmed) return;
    drainTimerArmed = false;
    timers.clearTimeout(drainTimer);
  };
  const recordFailure = (error: unknown): void => {
    if (outputFailures.some((seen) => seen === error)) return;
    outputFailures = [...outputFailures, error];
    notify();
  };

  const onStdoutData = (chunk: unknown): void => {
    const text = String(chunk);
    stdoutTail = (stdoutTail + text).slice(-tailChars);
    pendingLine += text;
    for (;;) {
      const newline = pendingLine.indexOf("\n");
      if (newline === -1) break;
      const line = pendingLine.slice(0, newline);
      pendingLine = pendingLine.slice(newline + 1);
      onLine?.(line);
      if (match !== undefined) continue;
      const found = readyPattern.exec(line);
      if (found !== null) {
        match = found;
        notify();
      }
    }
    if (pendingLine.length > tailChars)
      pendingLine = pendingLine.slice(-tailChars);
  };
  const onStderrData = (chunk: unknown): void => {
    stderrTail = (stderrTail + String(chunk)).slice(-tailChars);
  };

  const onStdoutEnd = (): void => {
    stdoutDone = true;
    closeOutput();
  };
  const onStderrEnd = (): void => {
    stderrDone = true;
    closeOutput();
  };
  const onStdoutClose = (): void => {
    stdoutDone = true;
    stdoutCloseSeen = true;
    closeOutput();
    finishIfFinal();
  };
  const onStderrClose = (): void => {
    stderrDone = true;
    stderrCloseSeen = true;
    closeOutput();
    finishIfFinal();
  };

  function closeOutput(): void {
    if (!(stdoutDone && stderrDone)) return;
    clearDrainTimer();
    if (exit !== undefined && isDrainingExit(exit)) {
      exit = { value: exit.value, output: "closed" };
      notify();
    }
    finishIfFinal();
  }

  function detachListeners(): void {
    if (detached) return;
    detached = true;
    clearDrainTimer();
    stdout.off("error", recordFailure);
    stdout.off("data", onStdoutData);
    stdout.off("end", onStdoutEnd);
    stdout.off("close", onStdoutClose);
    stderr.off("error", recordFailure);
    stderr.off("data", onStderrData);
    stderr.off("end", onStderrEnd);
    stderr.off("close", onStderrClose);
  }

  function finishIfFinal(): void {
    if (exit === undefined || !stdoutCloseSeen || !stderrCloseSeen) return;
    detachListeners();
  }

  for (const stream of [stdout, stderr]) stream.on("error", recordFailure);
  stdout.on("data", onStdoutData);
  stderr.on("data", onStderrData);
  stdout.on("end", onStdoutEnd);
  stdout.on("close", onStdoutClose);
  stderr.on("end", onStderrEnd);
  stderr.on("close", onStderrClose);

  const onStarted = (start: TreeStart): void => {
    startKnown = true;
    switch (start.kind) {
      case "running":
        break;
      case "not-started":
      case "start-unknown":
        startFailure = start;
        break;
    }
    notify();
  };
  const onExited = (value: TreeExit): void => {
    if (exit !== undefined) return;
    if (stdoutDone && stderrDone) {
      exit = { value, output: "closed" };
      notify();
      finishIfFinal();
      return;
    }
    exit = { value, output: "draining" };
    drainTimerArmed = true;
    drainTimer = timers.setTimeout(() => {
      drainTimerArmed = false;
      if (exit === undefined || !isDrainingExit(exit)) return;
      exit = { value: exit.value, output: "open" };
      notify();
    }, endLimitMs);
    notify();
  };
  // 트리의 두 사실은 거절하지 않는다(LaunchedTree). 거절되면 더 기다릴 것이 없으므로 그 원인을 실패로 남긴다.
  for (const learned of [
    tree.started.then(onStarted),
    tree.exited.then(onExited),
  ])
    learned.catch((error: unknown) => {
      startKnown = true;
      lostFacts = [...lostFacts, error];
      notify();
    });

  const tail = (): string => {
    const output = [stdoutTail, stderrTail].filter(Boolean).join("\n").trim();
    return output ? output.slice(-tailChars) : "(no output)";
  };
  const facts = (): Facts => {
    const streamErrors: Error[] = [];
    if (stdout.errored !== null) streamErrors.push(stdout.errored);
    if (stderr.errored !== null) streamErrors.push(stderr.errored);
    const snapshot: Facts = {
      outputFailures: distinctParts([
        ...outputFailures,
        ...streamErrors,
        ...lostFacts,
      ]),
    };
    if (match !== undefined) snapshot.match = match;
    if (startFailure !== undefined) snapshot.startFailure = startFailure;
    if (exit !== undefined)
      snapshot.exit = { value: exit.value, output: exit.output };
    return snapshot;
  };

  /**
   * 사실이 바뀌거나 신호가 멈추거나 `limitMs`가 지나면 실패 목록으로 결과를 정해 한 번만 이행한다.
   * 기다림을 끝내면 붙인 리스너와 시한 타이머를 지운다.
   */
  function ready({ signal, limitMs }: ReadyOptions): Promise<ReadyOutcome> {
    return new Promise<ReadyOutcome>((resolve) => {
      let settled = false;
      let late = false;
      let limitTimer: unknown;
      let limitArmed = false;
      let startWaitTimer: unknown;
      let startWaitArmed = false;
      let startWaitOver = false;

      function cleanup(): void {
        factListeners.delete(onFacts);
        signal?.removeEventListener("abort", onAbort);
        if (limitArmed) {
          limitArmed = false;
          timers.clearTimeout(limitTimer);
        }
        if (startWaitArmed) {
          startWaitArmed = false;
          timers.clearTimeout(startWaitTimer);
        }
      }
      function settle(outcome: ReadyOutcome): void {
        settled = true;
        cleanup();
        resolve(outcome);
      }
      function armStartWait(): void {
        if (startWaitArmed || startWaitOver || startKnown) return;
        if (!late && signal?.aborted !== true) return;
        startWaitArmed = true;
        startWaitTimer = timers.setTimeout(() => {
          startWaitArmed = false;
          startWaitOver = true;
          evaluate();
        }, startReportMs);
      }
      function evaluate(): void {
        if (settled || (!startKnown && !startWaitOver)) return;
        const current = facts();
        const stopped = signal?.aborted === true;
        const known = failuresOf(current, { signal, late });
        const failures =
          startWaitOver && !startKnown
            ? [
                { kind: "start-unreported" as const, ms: startReportMs },
                ...known,
              ]
            : known;
        if (
          current.exit !== undefined &&
          current.startFailure === undefined &&
          isDrainingExit(current.exit) &&
          !stopped &&
          !late
        )
          return;
        const [first, ...rest] = failures;
        if (first !== undefined) {
          settle({ kind: "failed", failures: [first, ...rest] });
          return;
        }
        if (current.match !== undefined)
          settle({ kind: "ready", match: current.match });
      }
      function onFacts(): void {
        evaluate();
      }
      function onAbort(): void {
        armStartWait();
        evaluate();
      }

      if (signal?.aborted === true) armStartWait();
      evaluate();
      if (settled) return;
      factListeners.add(onFacts);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (limitMs !== undefined) {
        const delayMs = limitMs;
        limitArmed = true;
        limitTimer = timers.setTimeout(() => {
          limitArmed = false;
          late = true;
          armStartWait();
          evaluate();
        }, delayMs);
      }
    });
  }

  return { tail, facts, ready };
}
