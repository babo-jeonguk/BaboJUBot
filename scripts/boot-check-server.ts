import {
  attemptAll,
  attemptEach,
  InvariantBroken,
  invariantBroken,
} from "@babojubot/contracts";
import type {
  Clock,
  LaunchedTree,
  TreeExit,
  TreeLaunch,
} from "@babojubot/process";
import {
  observeWithin,
  supervisorStartLimitMs,
} from "@babojubot/process/test-cleanup";
import { launchAfterPrepare } from "./server-launch.ts";
import {
  exitFields,
  watchOutput,
  type ExitFact,
  type FailureFact,
} from "./server-output.ts";
import {
  BootCheckFailure,
  serverStartFailed,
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
  stopWaitMs: number;
  endLimitMs: number;
  platform: string;
};

export type ServerCheck = {
  serveAndKill(label: string): Promise<void>;
};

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
    overviewWaiting: boolean;
    failures: unknown[];
  };
  /** 준비 줄과 개요를 확인한 결과. 던지지 않는다: 판정 사실 밖의 실패는 모두 `failures`에 담는다. */
  async function checkServer(
    output: ReturnType<typeof watchOutput>,
    label: string
  ): Promise<CheckOutcome> {
    let facts: FailureFact[] = [];
    let overviewWaiting = false;
    const failures: unknown[] = [];
    const overviewFailed = (
      status: number | null,
      diagnosis: { cause?: unknown }
    ) =>
      new BootCheckFailure(
        { code: "OVERVIEW_FAILED", step: label, status },
        { ...diagnosis, detail: output.tail() }
      );
    const isStop = (error: unknown) =>
      stop.signal.aborted && error === stop.signal.reason;
    const answered = async <T>(answer: Promise<T>): Promise<T> => {
      try {
        return await answer;
      } catch (error) {
        if (isStop(error)) throw error;
        throw overviewFailed(null, { cause: error });
      }
    };
    const unexpected = await attemptEach([
      async () => {
        const first = await output.ready({ signal: stop.signal });
        if (first.kind === "failed") {
          facts = first.failures;
        } else {
          const match = first.match;
          const url = match[1];
          if (url === undefined) {
            failures.push(
              new InvariantBroken("the ready line has no URL capture")
            );
          } else {
            let text: string | undefined;
            overviewWaiting = true;
            // 준비 줄은 화면 요청에 답할 수 있게 된 뒤에 난다. 한 번 물어 답이 없으면 실패이고, 기다림의 끝은 멈춤 신호가 정한다.
            const asked = await attemptEach([
              async () => {
                const response = await answered(
                  fetchOverview(url, stop.signal)
                );
                overviewWaiting = response.ok;
                if (!response.ok) throw overviewFailed(response.status, {});
                text = await answered(response.text());
                overviewWaiting = false;
              },
            ]);
            failures.push(...asked.filter((failure) => !isStop(failure)));
            const final = await output.ready({ signal: stop.signal });
            if (final.kind === "failed") facts = final.failures;
            else if (typeof text === "string") {
              report({
                code: "SERVER_READY",
                step: label,
                platform,
                fields: overviewFields(label, text),
              });
            } else if (failures.length === 0) {
              failures.push(
                new InvariantBroken(
                  "the overview check ended on a failure the final verdict does not hold"
                )
              );
            }
          }
        }
      },
    ]);
    failures.push(...unexpected);
    return { facts, overviewWaiting, failures };
  }

  async function serveAndKill(label: string): Promise<void> {
    stop.throwIfStopped(label);
    const stepStopped = (
      reason: StopReason,
      overviewWaiting: boolean
    ): BootCheckFailure =>
      new BootCheckFailure(
        { code: "STEP_STOPPED", step: label, stop: reason },
        overviewWaiting
          ? { detail: `${label}: /api/overview had not answered` }
          : {}
      );
    const stoppedReason = (): StopReason => {
      const reason = stop.reason;
      if (reason === undefined)
        invariantBroken("the stop signal has no stop reason");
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
              throw stepStopped(reason, false);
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
      overviewWaiting: boolean
    ): unknown => {
      switch (failure.kind) {
        case "not-started":
          return serverStartFailed(label, failure.start, output.tail());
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
          return stepStopped(stoppedReason(), overviewWaiting);
        case "late":
          invariantBroken(`${label}: a ready check has no late outcome`);
      }
    };

    const outcome = await checkServer(output, label);
    await attemptAll(
      [
        ...outcome.facts.map((failure) => () => {
          throw translate(failure, outcome.overviewWaiting);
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
