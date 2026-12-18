import {
  attemptAll,
  attemptEach,
  combinedParts,
  failureCode,
} from "@babojubot/contracts";
import type {
  Clock,
  LaunchedTree,
  TreeExit,
  TreeLaunch,
} from "@babojubot/process";
import {
  observeWithin,
  pollFor,
  supervisorStartLimitMs,
} from "@babojubot/process/test-cleanup";
import { launchAfterPrepare } from "./server-launch.ts";
import {
  exitFields,
  failuresOf,
  watchOutput,
  type ExitFact,
  type FailureFact,
} from "./server-output.ts";
import {
  BootCheckFailure,
  serverNotStarted,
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
  prepare: () => Promise<unknown>;
  launch: (options: TreeLaunch) => ServerTree | Promise<ServerTree>;
  launchOptions: TreeLaunch;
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
  prepare,
  launch,
  launchOptions,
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
    await observeWithin(
      timers,
      server.exited,
      stopWaitMs,
      () =>
        new BootCheckFailure(
          { code: "SERVER_NOT_KILLED", step: label, ms: stopWaitMs },
          { detail: `${label}: killed server pid ${server.pid}` }
        )
    );
  };

  type CheckOutcome = {
    facts: FailureFact[];
    overviewReached: boolean;
    lastAttempt: string;
    failures: unknown[];
  };
  /** 준비 줄과 개요를 확인한 결과. 던지지 않는다: 판정 사실 밖의 실패는 모두 `failures`에 담는다. */
  async function checkServer(
    output: ReturnType<typeof watchOutput>,
    label: string
  ): Promise<CheckOutcome> {
    let facts: FailureFact[] = [];
    let overviewReached = false;
    let lastAttempt = "no attempt yet";
    const failures: unknown[] = [];
    const unexpected = await attemptEach([
      async () => {
        const first = await output.ready({ signal: stop.signal });
        if (first.kind === "failed") {
          facts = first.failures;
        } else {
          overviewReached = true;
          const match = first.match;
          const url = match[1];
          if (url === undefined) {
            failures.push(
              new Error("the ready line has no URL capture", { cause: match })
            );
          } else {
            let text: string | typeof ended | undefined;
            const pollFailures = await attemptEach([
              async () => {
                text = await pollFor<string | typeof ended>(
                  async (
                    signal
                  ): Promise<string | typeof ended | undefined> => {
                    if (failuresOf(output.facts(), {}).length > 0) return ended;
                    try {
                      const response = await fetchOverview(url, signal);
                      lastAttempt = `HTTP ${response.status}`;
                      return response.ok ? await response.text() : undefined;
                    } catch (error) {
                      if (signal.aborted) throw error;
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
              },
            ]);
            failures.push(
              ...pollFailures
                .flatMap(combinedParts)
                .filter(
                  (part) =>
                    !(stop.signal.aborted && part === stop.signal.reason)
                )
            );
            const final = await output.ready({ signal: stop.signal });
            if (final.kind === "failed") facts = final.failures;
            else if (typeof text === "string") {
              const overviewText = text;
              failures.push(
                ...(await attemptEach([
                  () =>
                    report({
                      code: "SERVER_READY",
                      step: label,
                      platform,
                      fields: overviewFields(label, overviewText),
                    }),
                ]))
              );
            } else if (failures.length === 0) {
              failures.push(
                new Error(
                  "the overview check ended on a failure the final verdict does not hold"
                )
              );
            }
          }
        }
      },
    ]);
    failures.push(...unexpected);
    return { facts, overviewReached, lastAttempt, failures };
  }

  async function serveAndKill(label: string): Promise<void> {
    stop.throwIfStopped(label);
    const stepStopped = (
      reason: StopReason,
      lastAttempt: string | undefined
    ): BootCheckFailure =>
      new BootCheckFailure(
        { code: "STEP_STOPPED", step: label, stop: reason },
        lastAttempt === undefined
          ? {}
          : {
              detail: `${label}: last /api/overview attempt: ${lastAttempt}`,
              lastAttempt,
            }
      );
    const stoppedReason = (): StopReason => {
      const reason = stop.reason;
      if (reason === undefined)
        throw new Error("the stop signal has no stop reason");
      return reason;
    };
    let server: ServerTree;
    try {
      server = await launchAfterPrepare(
        { prepare, launch },
        launchOptions,
        stop.signal
      );
    } catch (error) {
      const reason = stop.reason;
      if (reason !== undefined) {
        if (error === stop.signal.reason) stop.throwIfStopped(label);
        await attemptAll(
          [
            () => {
              throw stepStopped(reason, undefined);
            },
            () => {
              throw error;
            },
          ],
          `${label}: the server check failed`
        );
      }
      throw error;
    }
    servers.push(server);
    const output = watchOutput(server, {
      tailChars: 4000,
      readyPattern,
      timers,
      endLimitMs,
      startReportMs: supervisorStartLimitMs,
    });
    const translate = (
      failure: FailureFact,
      overviewReached: boolean,
      lastAttempt: string
    ): unknown => {
      switch (failure.kind) {
        case "not-started":
          return serverNotStarted(label, failure.start, output.tail());
        case "start-unreported":
          return new BootCheckFailure(
            {
              code: "SERVER_START_UNREPORTED",
              step: label,
              ms: failure.ms,
            },
            {
              detail: `${label}: the server tree did not report its start within ${failure.ms} ms\n${output.tail()}`,
            }
          );
        case "output-failed":
          return failure.error;
        case "exited": {
          const code = failure.afterReadyLine
            ? "SERVER_EXITED_BEFORE_OVERVIEW"
            : "SERVER_EXITED_BEFORE_READY";
          return new BootCheckFailure(
            { code, step: label, ...exitFields(failure.exit) },
            {
              detail: exitDetail(
                failure.exit,
                output.tail(),
                failure.exit.output === "open"
              ),
            }
          );
        }
        case "stopped":
          return stepStopped(
            stoppedReason(),
            overviewReached ? lastAttempt : undefined
          );
        case "late":
          throw new Error(`${label}: a ready check has no late outcome`);
      }
    };

    const outcome = await checkServer(output, label);
    await attemptAll(
      [
        ...outcome.facts.map((failure) => () => {
          throw translate(
            failure,
            outcome.overviewReached,
            outcome.lastAttempt
          );
        }),
        ...outcome.failures.map((failure) => () => {
          throw failure;
        }),
        () => crashServer(server, label),
      ],
      `${label}: the server check failed`
    );
  }

  return { serveAndKill };
}
