import { failureCode } from "@babojubot/contracts";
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
  alive: (pid: number) => boolean;
  note: (text: string) => void;
  timers: Clock;
  dataDir: string;
  stopSeconds: number;
  limitMs: number;
  checkMs: number;
};

/**
 * 남은 내장 Postgres를 한 시한 안에서 즉시 정지하고 사라졌는지 묻는다.
 * pg_ctl과 기다림은 받은 어댑터와 `timers`로만 돌린다.
 */
export async function stopLeftPostgres({
  readPostmaster,
  pgCtl,
  runPgCtl,
  alive,
  note,
  timers,
  dataDir,
  stopSeconds,
  limitMs,
  checkMs,
}: StopLeftPostgresOptions): Promise<void> {
  const running = readPostmaster();
  if (!running?.pid) return;
  const pid = running.pid;
  if (!alive(pid)) return;
  await boundedBy(
    async (signal: AbortSignal): Promise<void> => {
      const command = await pgCtl();
      signal.throwIfAborted();
      const late = () => (signal.aborted ? " after the stage limit" : "");
      try {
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
        if (result.code !== 0 || result.killed)
          note(
            `pg_ctl stop of Postgres ${pid} ended with code ${result.code}, signal ${result.signal}, killed ${result.killed}${late()}: ${result.stderr.trim()}`
          );
      } catch (error) {
        note(
          `pg_ctl stop of Postgres ${pid} could not run (${failureCode(error)})${late()}; checking whether it stopped`
        );
      }
      await pollFor(() => (alive(pid) ? undefined : true), {
        intervalMs: checkMs,
        signal,
        timers,
      });
    },
    {
      ms: limitMs,
      expired: () =>
        new BootCheckFailure(
          { code: "POSTGRES_NOT_STOPPED", ms: limitMs },
          { detail: `leftover embedded Postgres pid ${pid}` }
        ),
      timers,
    }
  );
}
