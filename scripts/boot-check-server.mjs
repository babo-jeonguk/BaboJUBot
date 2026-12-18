import { attemptAll, combinedFailure, failureCode } from "@babojubot/contracts";
import { boundedBy, pollFor } from "@babojubot/process/test-cleanup";
import { watchOutput } from "./server-output.mjs";
import { BootCheckFailure, serverNotStarted } from "./boot-check-output.ts";
import { overviewFields } from "./boot-check-overview.ts";

const leaves = (error) =>
  error instanceof AggregateError ? error.errors.flatMap(leaves) : [error];

const exitText = (exit) =>
  `server exit code ${exit.code}, signal ${exit.signal}`;

/**
 * 서버를 띄워 준비 줄과 개요를 확인하고 강제로 끝낸다.
 * 기다림 시한과 타이머는 받은 `timers`와 `stop` 신호로만 잰다.
 */
export function serverCheck({
  launch,
  fetchOverview,
  report,
  stop,
  timers,
  servers,
  readyPattern,
  overviewRetryMs,
  stopWaitMs,
  endLimitMs,
  platform,
}) {
  const exitDetail = (exit, tail, outputOpen) =>
    [
      exitText(exit),
      tail,
      ...(outputOpen
        ? [`output did not close within ${endLimitMs} ms after the exit`]
        : []),
    ].join("\n");

  const crashServer = async (server, label) => {
    server.killLeader();
    await boundedBy(() => server.exited, {
      ms: stopWaitMs,
      expired: () =>
        new BootCheckFailure(
          { code: "SERVER_NOT_KILLED", step: label, ms: stopWaitMs },
          { detail: `${label}: killed server pid ${server.pid}` }
        ),
      timers,
    });
  };

  async function serveAndKill(label) {
    stop.throwIfStopped(label);
    const server = await launch();
    servers.push(server);
    const output = watchOutput(server, { tailChars: 4000 });
    let startFailure;
    let exit;
    let hasExited = false;
    void server.started.then((start) => {
      if (start.kind === "failed") startFailure = start;
    });
    void server.exited.then((value) => {
      hasExited = true;
      exit = value;
    });

    const outcomeFailure = (outcome) => {
      let failure;
      if (outcome.kind === "not-started") {
        failure = serverNotStarted(label, outcome.start, output.tail());
      } else if (outcome.kind === "exited") {
        failure = new BootCheckFailure(
          { code: "SERVER_EXITED_BEFORE_READY", step: label },
          {
            detail: exitDetail(outcome.exit, output.tail(), outcome.outputOpen),
          }
        );
      } else if (outcome.kind === "output-failed") {
        failure = outcome.error;
      } else if (outcome.kind === "stopped") {
        return new BootCheckFailure({
          code: "STEP_STOPPED",
          step: label,
          stop: outcome.stopped,
        });
      } else throw new Error(`unexpected ready outcome: ${outcome.kind}`);
      if (outcome.stopped !== undefined) {
        const stepStopped = new BootCheckFailure({
          code: "STEP_STOPPED",
          step: label,
          stop: outcome.stopped,
        });
        return combinedFailure(
          [failure, stepStopped],
          `${label}: stopped while the server had failed`
        );
      }
      return failure;
    };

    let checkFailure;
    const check = async () => {
      try {
        const outcome = await output.ready(readyPattern, {
          signal: stop.signal,
          timers,
          endLimitMs,
        });
        if (outcome.kind !== "ready") throw outcomeFailure(outcome);
        const url = outcome.match[1];
        let lastAttempt = "no attempt yet";
        let text;
        try {
          text = await pollFor(
            async (signal) => {
              const outputFailure = output.failure();
              if (outputFailure) throw outputFailure;
              if (startFailure)
                throw serverNotStarted(label, startFailure, output.tail());
              if (hasExited)
                throw new BootCheckFailure(
                  { code: "SERVER_EXITED_BEFORE_OVERVIEW", step: label },
                  { detail: exitDetail(exit, output.tail(), false) }
                );
              try {
                const response = await fetchOverview(url, signal);
                lastAttempt = `HTTP ${response.status}`;
                return response.ok ? await response.text() : undefined;
              } catch (error) {
                if (!signal.aborted)
                  lastAttempt = failureCode(
                    error instanceof Error && error.cause !== undefined
                      ? error.cause
                      : error
                  );
                return undefined;
              }
            },
            {
              intervalMs: overviewRetryMs,
              signal: stop.signal,
              timers,
            }
          );
        } catch (error) {
          if (error === stop.signal.reason)
            throw new BootCheckFailure(
              { code: "STEP_STOPPED", step: label, stop: stop.reason },
              {
                detail: `${label}: last /api/overview attempt: ${lastAttempt}`,
                lastAttempt,
              }
            );
          throw error;
        }
        report({
          code: "SERVER_READY",
          step: label,
          platform,
          fields: overviewFields(label, text),
        });
      } catch (error) {
        checkFailure = error;
        throw error;
      }
    };

    const hasNotStarted = (error) =>
      error !== undefined &&
      leaves(error).some(
        (leaf) =>
          leaf instanceof BootCheckFailure &&
          leaf.result.code === "SERVER_NOT_STARTED"
      );

    await attemptAll(
      [
        check,
        () => crashServer(server, label),
        () => {
          const failure = output.failure();
          if (failure) throw failure;
        },
        () => {
          if (startFailure && !hasNotStarted(checkFailure))
            throw serverNotStarted(label, startFailure, output.tail());
        },
      ],
      `${label}: the server check failed`
    );
  }

  return { serveAndKill };
}
