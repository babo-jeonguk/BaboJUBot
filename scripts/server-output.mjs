import { boundedBy } from "@babojubot/process/test-cleanup";

/**
 * 서버 트리의 출력 꼬리와 첫 출력 오류를 모아 두고 `ready`로 준비 줄이나 끝을 기다린다.
 * 꼬리는 `tailChars`만큼 남기고, 기다림 시한은 `ready`가 받는 `timers`로 잰다.
 */
export function watchOutput(tree, { tailChars }) {
  const { stdout, stderr } = tree;
  let stdoutTail = "";
  let stderrTail = "";
  let pendingLine = "";
  let hasOutputFailure = false;
  let outputFailure;
  const lineListeners = new Set();
  const failureListeners = new Set();

  const recordFailure = (error) => {
    if (hasOutputFailure) return;
    hasOutputFailure = true;
    outputFailure = error;
    for (const listener of [...failureListeners]) listener();
  };
  for (const stream of [stdout, stderr]) stream.on("error", recordFailure);
  stdout.on("data", (chunk) => {
    const text = String(chunk);
    stdoutTail = (stdoutTail + text).slice(-tailChars);
    pendingLine += text;
    for (const listener of [...lineListeners]) listener();
    const lastNewline = pendingLine.lastIndexOf("\n");
    if (lastNewline !== -1) pendingLine = pendingLine.slice(lastNewline + 1);
    if (pendingLine.length > tailChars)
      pendingLine = pendingLine.slice(-tailChars);
  });
  stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-tailChars);
  });

  const tail = () => {
    const output = [stdoutTail, stderrTail].filter(Boolean).join("\n").trim();
    return output ? output.slice(-tailChars) : "(no output)";
  };
  const failure = () => {
    if (hasOutputFailure) return outputFailure;
    if (stdout.errored) return stdout.errored;
    if (stderr.errored) return stderr.errored;
    return undefined;
  };

  /**
   * 준비 줄, 시작 실패, 출력 오류, 프로세스 끝, 시한 초과, 중지를 기다려 결과 객체로 끝낸다.
   * 끝난 뒤의 출력은 `endLimitMs` 안에 닫히기를 기다리며, `timers`로 타이머를 재어 숨은 실제 시계가 없다.
   */
  function ready(pattern, options) {
    const { signal, timers, endLimitMs, limitMs } = options;
    return new Promise((resolve) => {
      const initialMatch = pattern.exec(pendingLine);
      if (initialMatch) {
        resolve({ kind: "ready", match: initialMatch });
        return;
      }
      if (signal?.aborted) {
        resolve({ kind: "stopped", stopped: signal.reason });
        return;
      }

      const outputOpenMarker = new Error("the outputs stayed open");
      let settled = false;
      let forcedOutcome;
      let match;
      let startFailure;
      let failureNow = hasOutputFailure;
      let failureError = outputFailure;
      let stopSeen = false;
      let stopReason;
      let exitedSeen = false;
      let exitValue;
      let drainInProgress = false;
      let drainDone = false;
      let drainOpen = false;
      let lateDue = false;
      let limitArmed = false;
      let limitTimer;

      let stdoutClosed = stdout.readableEnded || stdout.destroyed;
      let stderrClosed = stderr.readableEnded || stderr.destroyed;
      const bothClosed = Promise.withResolvers();
      const markClosed = () => {
        if (stdoutClosed && stderrClosed) bothClosed.resolve(undefined);
      };
      const onStdoutClosed = () => {
        stdoutClosed = true;
        markClosed();
      };
      const onStderrClosed = () => {
        stderrClosed = true;
        markClosed();
      };
      if (stdoutClosed && stderrClosed) bothClosed.resolve(undefined);
      stdout.on("end", onStdoutClosed);
      stdout.on("close", onStdoutClosed);
      stderr.on("end", onStderrClosed);
      stderr.on("close", onStderrClosed);

      const clearLimit = () => {
        if (!limitArmed) return;
        limitArmed = false;
        timers.clearTimeout(limitTimer);
      };
      const cleanup = () => {
        lineListeners.delete(lineListener);
        failureListeners.delete(failureListener);
        stdout.off("end", onStdoutClosed);
        stdout.off("close", onStdoutClosed);
        stderr.off("end", onStderrClosed);
        stderr.off("close", onStderrClosed);
        signal?.removeEventListener("abort", onAbort);
        clearLimit();
      };
      const finishNow = (outcome) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(outcome);
      };
      const finish = (outcome) => {
        if (settled || forcedOutcome !== undefined) return;
        if (drainInProgress) {
          forcedOutcome = outcome;
          bothClosed.resolve(undefined);
          return;
        }
        finishNow(outcome);
      };
      const decide = () => {
        if (settled || forcedOutcome !== undefined) return;
        if (match !== undefined) {
          finish({ kind: "ready", match });
          return;
        }
        if (startFailure !== undefined) {
          finish({ kind: "not-started", start: startFailure });
          return;
        }
        if (failureNow) {
          finish({ kind: "output-failed", error: failureError });
          return;
        }
        if (drainDone) {
          finish({ kind: "exited", exit: exitValue, outputOpen: drainOpen });
          return;
        }
        if (stopSeen) {
          if (exitedSeen && !drainDone) {
            finish({
              kind: "exited",
              exit: exitValue,
              outputOpen: true,
              stopped: stopReason,
            });
          } else {
            finish({ kind: "stopped", stopped: stopReason });
          }
          return;
        }
        if (lateDue && !exitedSeen) finish({ kind: "late", limitMs });
      };
      const lineListener = () => {
        if (settled || forcedOutcome !== undefined || match !== undefined)
          return;
        const found = pattern.exec(pendingLine);
        if (!found) return;
        match = found;
        decide();
      };
      const failureListener = () => {
        if (settled || forcedOutcome !== undefined) return;
        failureNow = true;
        failureError = outputFailure;
        decide();
      };
      const onAbort = () => {
        if (settled || forcedOutcome !== undefined) return;
        stopSeen = true;
        stopReason = signal?.reason;
        decide();
      };
      const drainSettled = (open) => {
        drainInProgress = false;
        if (settled) return;
        if (forcedOutcome !== undefined) {
          finishNow(forcedOutcome);
          return;
        }
        drainDone = true;
        drainOpen = open;
        decide();
      };

      lineListeners.add(lineListener);
      failureListeners.add(failureListener);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (limitMs !== undefined) {
        limitArmed = true;
        limitTimer = timers.setTimeout(() => {
          limitArmed = false;
          if (settled || forcedOutcome !== undefined) return;
          lateDue = true;
          decide();
        }, limitMs);
      }
      tree.started.then((start) => {
        if (settled || forcedOutcome !== undefined) return;
        if (start.kind !== "failed") return;
        startFailure = start;
        decide();
      });
      tree.exited.then((exit) => {
        if (settled || forcedOutcome !== undefined) return;
        exitedSeen = true;
        exitValue = exit;
        clearLimit();
        drainInProgress = true;
        boundedBy(() => bothClosed.promise, {
          ms: endLimitMs,
          expired: () => outputOpenMarker,
          timers,
        }).then(
          () => drainSettled(false),
          (drainFailure) => {
            if (drainFailure !== outputOpenMarker) throw drainFailure;
            drainSettled(true);
          }
        );
      });
      if (failureNow) queueMicrotask(decide);
    });
  }

  return { tail, failure, ready };
}
