import { attemptAll, combinedFailure, failureCode } from "@babojubot/contracts";
import { boundedBy, pollFor } from "@babojubot/process/test-cleanup";
import { watchOutput } from "./server-output.mjs";
import { BootCheckFailure, serverNotStarted } from "./boot-check-output.ts";
import { overviewFields } from "./boot-check-overview.ts";

const ended = Symbol("ended");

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
      exitText(exit.value),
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
    const output = watchOutput(server, {
      tailChars: 4000,
      readyPattern,
      timers,
      endLimitMs,
    });
    const stepStopped = (reason) =>
      new BootCheckFailure({
        code: "STEP_STOPPED",
        step: label,
        stop: reason,
      });
    const exitFailure = (code, exit) =>
      new BootCheckFailure(
        { code, step: label },
        {
          detail: exitDetail(exit, output.tail(), exit.output === "open"),
        }
      );

    const check = async () => {
      const outcome = await output.ready({ signal: stop.signal });
      if (outcome.kind === "exited") {
        const failure = exitFailure(
          "SERVER_EXITED_BEFORE_READY",
          outcome.facts.exit
        );
        if (outcome.stopped !== undefined)
          throw combinedFailure(
            [failure, stepStopped(outcome.stopped)],
            `${label}: stopped while the server had failed`
          );
        throw failure;
      }
      if (outcome.kind === "stopped") throw stepStopped(outcome.stopped);
      if (outcome.kind === "failed") {
        if (outcome.stopped !== undefined) throw stepStopped(outcome.stopped);
        return;
      }
      if (outcome.kind !== "ready")
        throw new Error(`unexpected ready outcome: ${outcome.kind}`);
      const url = outcome.facts.match[1];
      let lastAttempt = "no attempt yet";
      let text;
      try {
        text = await pollFor(
          async (signal) => {
            const facts = output.facts();
            if (
              facts.startFailure !== undefined ||
              facts.outputFailure !== undefined
            )
              return ended;
            if (facts.exit !== undefined)
              throw exitFailure("SERVER_EXITED_BEFORE_OVERVIEW", facts.exit);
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
      if (text === ended) return;
      report({
        code: "SERVER_READY",
        step: label,
        platform,
        fields: overviewFields(label, text),
      });
    };

    const recordFailures = () => {
      const facts = output.facts();
      const start =
        facts.startFailure !== undefined
          ? serverNotStarted(label, facts.startFailure, output.tail())
          : undefined;
      if (start !== undefined && facts.outputFailure !== undefined)
        throw combinedFailure(
          [start, facts.outputFailure],
          `${label}: the server check failed`
        );
      if (start !== undefined) throw start;
      if (facts.outputFailure !== undefined) throw facts.outputFailure;
    };

    await attemptAll(
      [check, () => crashServer(server, label), recordFailures],
      `${label}: the server check failed`
    );
  }

  return { serveAndKill };
}
