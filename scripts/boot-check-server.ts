import { attemptAll, combinedFailure, failureCode } from "@babojubot/contracts";
import type { Clock, LaunchedTree, TreeExit } from "@babojubot/process";
import { boundedBy, pollFor } from "@babojubot/process/test-cleanup";
import {
  watchOutput,
  type ExitFact,
  type ReadyOutcome,
} from "./server-output.ts";
import {
  BootCheckFailure,
  serverNotStarted,
  type BootCheckFailureResult,
  type BootCheckResult,
  type StopReason,
} from "./boot-check-output.ts";
import { overviewFields } from "./boot-check-overview.ts";

export type ServerTree = Pick<
  LaunchedTree,
  "pid" | "started" | "exited" | "killLeader" | "stdout" | "stderr"
>;

export type OverviewResponse = {
  ok: boolean;
  status: number;
  text(): Promise<string>;
};

export type StopState = {
  readonly reason: StopReason | undefined;
  readonly signal: AbortSignal;
  throwIfStopped(step: string): void;
};

export type ServerCheckOptions = {
  launch: () => Promise<ServerTree>;
  fetchOverview: (
    url: string,
    signal: AbortSignal
  ) => Promise<OverviewResponse>;
  report: (result: BootCheckResult) => void;
  stop: StopState;
  timers: Clock;
  servers: ServerTree[];
  readyPattern: RegExp;
  overviewRetryMs: number;
  stopWaitMs: number;
  endLimitMs: number;
  platform: string;
};

export type ServerCheck = {
  serveAndKill(label: string): Promise<void>;
};

const ended = Symbol("ended");

const exitText = (exit: TreeExit): string =>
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
}: ServerCheckOptions): ServerCheck {
  const exitDetail = (
    exit: ExitFact,
    tail: string,
    outputOpen: boolean
  ): string =>
    [
      exitText(exit.value),
      tail,
      ...(outputOpen
        ? [`output did not close within ${endLimitMs} ms after the exit`]
        : []),
    ].join("\n");

  const crashServer = async (server: ServerTree, label: string) => {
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

  async function serveAndKill(label: string): Promise<void> {
    stop.throwIfStopped(label);
    const server = await launch();
    servers.push(server);
    const output = watchOutput(server, {
      tailChars: 4000,
      readyPattern,
      timers,
      endLimitMs,
    });
    const stepStopped = (reason: StopReason): BootCheckFailure =>
      new BootCheckFailure({
        code: "STEP_STOPPED",
        step: label,
        stop: reason,
      });
    const stoppedReason = (): StopReason => {
      const reason = stop.reason;
      if (reason === undefined)
        throw new Error("the stop signal has no stop reason");
      return reason;
    };
    const exitFailure = (
      code: "SERVER_EXITED_BEFORE_READY" | "SERVER_EXITED_BEFORE_OVERVIEW",
      exit: ExitFact
    ): BootCheckFailure => {
      const result: BootCheckFailureResult =
        code === "SERVER_EXITED_BEFORE_READY"
          ? { code, step: label }
          : { code, step: label };
      return new BootCheckFailure(result, {
        detail: exitDetail(exit, output.tail(), exit.output === "open"),
      });
    };

    const check = async (): Promise<void> => {
      const outcome: ReadyOutcome = await output.ready({
        signal: stop.signal,
      });
      switch (outcome.kind) {
        case "exited": {
          const failure = exitFailure(
            "SERVER_EXITED_BEFORE_READY",
            outcome.facts.exit
          );
          if (outcome.stopped !== undefined)
            throw combinedFailure(
              [failure, stepStopped(stoppedReason())],
              `${label}: stopped while the server had failed`
            );
          throw failure;
        }
        case "stopped":
          throw stepStopped(stoppedReason());
        case "failed": {
          if (outcome.stopped !== undefined) throw stepStopped(stoppedReason());
          return;
        }
        case "late":
          throw new Error(`unexpected ready outcome: ${outcome.kind}`);
        case "ready": {
          const match = outcome.facts.match;
          const url = match[1];
          if (url === undefined)
            throw new Error("the ready line has no URL capture", {
              cause: match,
            });
          let lastAttempt = "no attempt yet";
          let text: string | typeof ended;
          try {
            text = await pollFor<string | typeof ended>(
              async (signal): Promise<string | typeof ended | undefined> => {
                const facts = output.facts();
                if (
                  facts.startFailure !== undefined ||
                  facts.outputFailures.length > 0
                )
                  return ended;
                if (facts.exit !== undefined)
                  throw exitFailure(
                    "SERVER_EXITED_BEFORE_OVERVIEW",
                    facts.exit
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
            const reason = stop.reason;
            if (reason !== undefined && error === stop.signal.reason)
              throw new BootCheckFailure(
                { code: "STEP_STOPPED", step: label, stop: reason },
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
          return;
        }
      }
    };

    const recordFailures = (): void => {
      const facts = output.facts();
      const failures: unknown[] = [];
      if (facts.startFailure !== undefined)
        failures.push(
          serverNotStarted(label, facts.startFailure, output.tail())
        );
      for (const failure of facts.outputFailures) failures.push(failure);
      if (failures.length > 0)
        throw combinedFailure(failures, `${label}: the server check failed`);
    };

    await attemptAll(
      [check, () => crashServer(server, label), recordFailures],
      `${label}: the server check failed`
    );
  }

  return { serveAndKill };
}
