import type { Readable } from "node:stream";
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

export type FailedStart = Extract<TreeStart, { kind: "failed" }>;
export type ExitOutput = "draining" | "closed" | "open";
export type ExitFact = { value: TreeExit; output: ExitOutput };

export type Facts = {
  match?: RegExpExecArray;
  startFailure?: FailedStart;
  outputFailures: Error[];
  exit?: ExitFact;
};

export type ReadyKind = "ready" | "failed" | "exited" | "stopped" | "late";

export type ReadyOutcome =
  | {
      kind: "ready";
      facts: Facts & { match: RegExpExecArray };
      stopped?: unknown;
    }
  | { kind: "failed"; facts: Facts; stopped?: unknown }
  | {
      kind: "exited";
      facts: Facts & { exit: ExitFact };
      stopped?: unknown;
    }
  | { kind: "stopped"; facts: Facts; stopped: unknown }
  | { kind: "late"; facts: Facts; stopped?: unknown };

export type WatchOutputOptions = {
  tailChars: number;
  readyPattern: RegExp;
  timers: Clock;
  endLimitMs: number;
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

/** 지금까지의 사실과 중지·시한으로 기다림을 끝낼 결과를 고른다. */
function endOf(
  facts: Facts,
  { stopped, late }: { stopped: boolean; late: boolean }
): ReadyKind | undefined {
  if (facts.match !== undefined) return "ready";
  if (facts.startFailure !== undefined || facts.outputFailures.length > 0)
    return "failed";
  if (facts.exit !== undefined) {
    switch (facts.exit.output) {
      case "closed":
      case "open":
        return "exited";
      case "draining":
        break;
    }
  }
  if (stopped) return "stopped";
  if (late && facts.exit === undefined) return "late";
  return undefined;
}

function outcomeOf(
  kind: ReadyKind,
  facts: Facts,
  signal: AbortSignal | undefined
): ReadyOutcome {
  const aborted = signal !== undefined && signal.aborted;
  const reason: unknown = signal?.reason;
  switch (kind) {
    case "ready": {
      const match = facts.match;
      if (match === undefined)
        throw new Error("a ready outcome has no ready match");
      return { kind, facts: { ...facts, match } };
    }
    case "failed":
      return aborted ? { kind, facts, stopped: reason } : { kind, facts };
    case "exited": {
      const exit = facts.exit;
      if (exit === undefined) throw new Error("an exited outcome has no exit");
      return aborted
        ? { kind, facts: { ...facts, exit }, stopped: reason }
        : { kind, facts: { ...facts, exit } };
    }
    case "stopped":
      if (!aborted)
        throw new Error("a stopped outcome requires an aborted signal");
      return { kind, facts, stopped: reason };
    case "late":
      return aborted ? { kind, facts, stopped: reason } : { kind, facts };
  }
}

function streamsOf(tree: OutputTree): { stdout: Readable; stderr: Readable } {
  const { stdout, stderr } = tree;
  if (stdout === null || stderr === null)
    throw new Error("watchOutput requires piped stdout and stderr");
  return { stdout, stderr };
}

/**
 * 서버 트리의 출력 꼬리와 준비 줄·시작 실패·출력 오류·끝 사실을 만들 때부터 모은다.
 * 꼬리는 `tailChars`만큼 남기고, 끝난 출력은 `timers`의 `endLimitMs` 안에서 닫힘을 기다린다.
 */
export function watchOutput(
  tree: OutputTree,
  { tailChars, readyPattern, timers, endLimitMs }: WatchOutputOptions
): OutputWatch {
  const { stdout, stderr } = streamsOf(tree);
  let stdoutTail = "";
  let stderrTail = "";
  let pendingLine = "";
  let match: RegExpExecArray | undefined;
  let startFailure: FailedStart | undefined;
  let outputFailures: readonly Error[] = [];
  let exit: ExitFact | undefined;
  let drainTimer: unknown;
  let drainTimerArmed = false;
  let stdoutClosed = stdout.readableEnded || stdout.destroyed;
  let stderrClosed = stderr.readableEnded || stderr.destroyed;
  const factListeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of [...factListeners]) listener();
  };
  const recordFailure = (error: Error): void => {
    if (outputFailures.some((seen) => seen === error)) return;
    outputFailures = [...outputFailures, error];
    notify();
  };
  for (const stream of [stdout, stderr]) stream.on("error", recordFailure);

  stdout.on("data", (chunk: unknown) => {
    const text = String(chunk);
    stdoutTail = (stdoutTail + text).slice(-tailChars);
    pendingLine += text;
    if (pendingLine.includes("\n") && match === undefined) {
      const found = readyPattern.exec(pendingLine);
      if (found) {
        match = found;
        notify();
      }
    }
    const lastNewline = pendingLine.lastIndexOf("\n");
    if (lastNewline !== -1) pendingLine = pendingLine.slice(lastNewline + 1);
    if (pendingLine.length > tailChars)
      pendingLine = pendingLine.slice(-tailChars);
  });
  stderr.on("data", (chunk: unknown) => {
    stderrTail = (stderrTail + String(chunk)).slice(-tailChars);
  });

  const closeOutput = (): void => {
    if (!(stdoutClosed && stderrClosed)) return;
    if (drainTimerArmed) {
      drainTimerArmed = false;
      timers.clearTimeout(drainTimer);
    }
    if (exit !== undefined && exit.output === "draining") {
      exit = { value: exit.value, output: "closed" };
      notify();
    }
  };
  const onStdoutClosed = (): void => {
    stdoutClosed = true;
    closeOutput();
  };
  const onStderrClosed = (): void => {
    stderrClosed = true;
    closeOutput();
  };
  stdout.on("end", onStdoutClosed);
  stdout.on("close", onStdoutClosed);
  stderr.on("end", onStderrClosed);
  stderr.on("close", onStderrClosed);

  void tree.started.then((start) => {
    if (start.kind !== "failed" || startFailure !== undefined) return;
    startFailure = start;
    notify();
  });
  void tree.exited.then((value) => {
    if (exit !== undefined) return;
    if (stdoutClosed && stderrClosed) {
      exit = { value, output: "closed" };
      notify();
      return;
    }
    exit = { value, output: "draining" };
    drainTimerArmed = true;
    drainTimer = timers.setTimeout(() => {
      drainTimerArmed = false;
      if (exit === undefined || exit.output !== "draining") return;
      exit = { value: exit.value, output: "open" };
      notify();
    }, endLimitMs);
    notify();
  });

  const tail = (): string => {
    const output = [stdoutTail, stderrTail].filter(Boolean).join("\n").trim();
    return output ? output.slice(-tailChars) : "(no output)";
  };
  const facts = (): Facts => {
    const failures = [...outputFailures];
    const recordStreamFailure = (error: Error | null): void => {
      if (error === null) return;
      if (failures.some((seen) => seen === error)) return;
      failures.push(error);
    };
    recordStreamFailure(stdout.errored);
    recordStreamFailure(stderr.errored);
    const snapshot: Facts = { outputFailures: failures };
    if (match !== undefined) snapshot.match = match;
    if (startFailure !== undefined) snapshot.startFailure = startFailure;
    if (exit !== undefined)
      snapshot.exit = { value: exit.value, output: exit.output };
    return snapshot;
  };

  /**
   * 사실이 바뀌거나 신호가 멈추거나 `limitMs`가 지나면 `endOf`로 결과를 정해 한 번만 이행한다.
   * 기다림을 끝내면 붙인 리스너와 시한 타이머를 지운다.
   */
  function ready({ signal, limitMs }: ReadyOptions): Promise<ReadyOutcome> {
    return new Promise<ReadyOutcome>((resolve) => {
      let settled = false;
      let late = false;
      let limitTimer: unknown;
      let limitArmed = false;

      function cleanup(): void {
        factListeners.delete(onFacts);
        signal?.removeEventListener("abort", onAbort);
        if (limitArmed) {
          limitArmed = false;
          timers.clearTimeout(limitTimer);
        }
      }
      function settle(kind: ReadyKind, currentFacts: Facts): void {
        settled = true;
        cleanup();
        resolve(outcomeOf(kind, currentFacts, signal));
      }
      function evaluate(): void {
        if (settled) return;
        const currentFacts = facts();
        const kind = endOf(currentFacts, {
          stopped: signal?.aborted ?? false,
          late,
        });
        if (kind !== undefined) settle(kind, currentFacts);
      }
      function onFacts(): void {
        evaluate();
      }
      function onAbort(): void {
        evaluate();
      }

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
          evaluate();
        }, delayMs);
      }
    });
  }

  return { tail, facts, ready };
}
