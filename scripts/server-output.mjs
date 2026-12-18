/** 지금까지의 사실과 중지·시한으로 기다림을 끝낼 결과를 고른다. */
function endOf(facts, { stopped, late }) {
  if (facts.match !== undefined) return "ready";
  if (facts.startFailure !== undefined || facts.outputFailure !== undefined)
    return "failed";
  if (facts.exit !== undefined && facts.exit.output !== "draining")
    return "exited";
  if (stopped) return "stopped";
  if (late && facts.exit === undefined) return "late";
  return undefined;
}

/**
 * 서버 트리의 출력 꼬리와 준비 줄·시작 실패·출력 오류·끝 사실을 만들 때부터 모은다.
 * 꼬리는 `tailChars`만큼 남기고, 끝난 출력은 `timers`의 `endLimitMs` 안에서 닫힘을 기다린다.
 */
export function watchOutput(
  tree,
  { tailChars, readyPattern, timers, endLimitMs }
) {
  const { stdout, stderr } = tree;
  let stdoutTail = "";
  let stderrTail = "";
  let pendingLine = "";
  let match;
  let startFailure;
  let hasOutputFailure = false;
  let outputFailure;
  let exit;
  let drainTimer;
  let drainTimerArmed = false;
  let stdoutClosed = stdout.readableEnded || stdout.destroyed;
  let stderrClosed = stderr.readableEnded || stderr.destroyed;
  const factListeners = new Set();

  const notify = () => {
    for (const listener of [...factListeners]) listener();
  };
  const recordFailure = (error) => {
    if (hasOutputFailure) return;
    hasOutputFailure = true;
    outputFailure = error;
    notify();
  };
  for (const stream of [stdout, stderr]) stream.on("error", recordFailure);

  stdout.on("data", (chunk) => {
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
  stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-tailChars);
  });

  const closeOutput = () => {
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
  const onStdoutClosed = () => {
    stdoutClosed = true;
    closeOutput();
  };
  const onStderrClosed = () => {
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

  const tail = () => {
    const output = [stdoutTail, stderrTail].filter(Boolean).join("\n").trim();
    return output ? output.slice(-tailChars) : "(no output)";
  };
  const facts = () => {
    const snapshot = {};
    if (match !== undefined) snapshot.match = match;
    if (startFailure !== undefined) snapshot.startFailure = startFailure;
    let failure;
    if (hasOutputFailure) failure = outputFailure;
    else if (stdout.errored) failure = stdout.errored;
    else if (stderr.errored) failure = stderr.errored;
    if (failure !== undefined) snapshot.outputFailure = failure;
    if (exit !== undefined)
      snapshot.exit = { value: exit.value, output: exit.output };
    return snapshot;
  };

  /**
   * 사실이 바뀌거나 신호가 멈추거나 `limitMs`가 지나면 `endOf`로 결과를 정해 한 번만 이행한다.
   * 기다림을 끝내면 붙인 리스너와 시한 타이머를 지운다.
   * @param {{ signal: AbortSignal, limitMs?: number }} options
   */
  function ready({ signal, limitMs }) {
    return new Promise((resolve) => {
      let settled = false;
      let late = false;
      let limitTimer;
      let limitArmed = false;

      function cleanup() {
        factListeners.delete(onFacts);
        signal?.removeEventListener("abort", onAbort);
        if (limitArmed) {
          limitArmed = false;
          timers.clearTimeout(limitTimer);
        }
      }
      function settle(kind, currentFacts) {
        settled = true;
        cleanup();
        const outcome = { kind, facts: currentFacts };
        if ((signal?.aborted ?? false) && kind !== "ready")
          outcome.stopped = signal.reason;
        resolve(outcome);
      }
      function evaluate() {
        if (settled) return;
        const currentFacts = facts();
        const kind = endOf(currentFacts, {
          stopped: signal?.aborted ?? false,
          late,
        });
        if (kind !== undefined) settle(kind, currentFacts);
      }
      function onFacts() {
        evaluate();
      }
      function onAbort() {
        evaluate();
      }

      evaluate();
      if (settled) return;
      factListeners.add(onFacts);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (limitMs !== undefined) {
        limitArmed = true;
        limitTimer = timers.setTimeout(() => {
          limitArmed = false;
          late = true;
          evaluate();
        }, limitMs);
      }
    });
  }

  return { tail, facts, ready };
}
