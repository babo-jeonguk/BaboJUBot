import {
  attemptEach,
  combinedFailure,
  failureCode,
} from "@babojubot/contracts";
import type { ClusterEnd } from "@babojubot/db/admin";
import type { Clock } from "@babojubot/process";
import { boundedBy, pollFor } from "@babojubot/process/test-cleanup";
import { BootCheckFailure } from "./boot-check-output.ts";

export type Postmaster = { pid?: number; port?: number };

export type PgCtlResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  killed: boolean;
  stderr: string;
};

export type StopLeftPostgresOptions = {
  readPostmaster: () => Postmaster | undefined;
  pgCtl: () => Promise<string>;
  runPgCtl: (
    command: string,
    args: readonly string[],
    options: { limitMs: number; signal: AbortSignal }
  ) => Promise<PgCtlResult>;
  /** 그 cluster의 끝을 지금 한 번 본다. */
  lookAtEnd: () => Promise<ClusterEnd>;
  note: (text: string) => void;
  timers: Clock;
  dataDir: string;
  stopSeconds: number;
  limitMs: number;
  checkMs: number;
};

/**
 * 남은 내장 Postgres를 한 시한 안에서 즉시 정지하고 그 프로세스가 모두 끝났는지 본다. 이 단계가 pg_ctl을 가졌으므로 상한 뒤에도 그 끝을 기다린다.
 * pg_ctl 실패는 단계 실패와 함께 남기고, pg_ctl과 기다림은 받은 어댑터와 `timers`로만 돌린다.
 */
export async function stopLeftPostgres({
  readPostmaster,
  pgCtl,
  runPgCtl,
  lookAtEnd,
  note,
  timers,
  dataDir,
  stopSeconds,
  limitMs,
  checkMs,
}: StopLeftPostgresOptions): Promise<void> {
  let seen = await lookAtEnd();
  if (seen.end === "ended") {
    note(`no embedded Postgres process is left in ${dataDir}`);
    return;
  }
  const pid = readPostmaster()?.pid;
  const which = pid === undefined ? "with no known pid" : `pid ${pid}`;
  await boundedBy(
    async (signal: AbortSignal): Promise<void> => {
      const command = await pgCtl();
      signal.throwIfAborted();
      const failures = await attemptEach([
        async () => {
          const result = await runPgCtl(
            command,
            [
              "stop",
              "-D",
              dataDir,
              "-m",
              "immediate",
              "-w",
              "-t",
              String(stopSeconds),
            ],
            { limitMs, signal }
          );
          if (result.killed ? !signal.aborted : result.code !== 0)
            throw new BootCheckFailure(
              {
                code: "PG_CTL_FAILED",
                exitCode: result.code,
                signal: result.signal,
                killed: result.killed,
              },
              { detail: result.stderr.trim() }
            );
        },
      ]);
      try {
        await pollFor(
          async () => {
            seen = await lookAtEnd();
            return seen.end === "ended" ? true : undefined;
          },
          { intervalMs: checkMs, signal, timers }
        );
      } catch (stopped) {
        throw combinedFailure(
          [stopped, ...failures],
          "leftover Postgres did not stop"
        );
      }
      for (const failure of failures)
        note(
          `pg_ctl stop of Postgres (${which}) failed (${failureCode(failure)}), but Postgres ended`
        );
    },
    {
      ms: limitMs,
      expired: () =>
        new BootCheckFailure(
          { code: "POSTGRES_NOT_STOPPED", ms: limitMs },
          {
            ...("cause" in seen && { cause: seen.cause }),
            detail: `leftover embedded Postgres ${which}: ${"why" in seen ? seen.why : seen.end}`,
          }
        ),
      timers,
    }
  );
}
