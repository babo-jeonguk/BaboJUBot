import { closeSync, constants, openSync } from "node:fs";
import { hasErrorCode } from "@babojubot/contracts";
import { ownedTreeRun } from "./test-cleanup.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";
import { stageTierMs } from "./test-support.ts";

type Outcome = Awaited<ReturnType<typeof ownedTreeRun>>;

/** `mkfifo`가 만들지 못했다. */
export class FifoNotMade extends Error {
  override readonly name = "FifoNotMade";
  readonly code = "FIFO_NOT_MADE";
  readonly file: string;
  readonly outcome: Outcome;
  constructor(file: string, outcome: Outcome) {
    super(`mkfifo did not make ${file}`);
    this.file = file;
    this.outcome = outcome;
  }
}

export async function makeFifo(
  owner: Pick<TieredOwner, "acquire" | "within" | "own">,
  file: string
): Promise<void> {
  const outcome = await ownedTreeRun(
    owner,
    {
      command: ["mkfifo"],
      args: [file],
      cwd: process.cwd(),
      env: process.env,
      limitMs: stageTierMs.step,
    },
    "the FIFO"
  );
  if (outcome.code !== 0 || outcome.stdout !== "" || outcome.stderr !== "")
    throw new FifoNotMade(file, outcome);
}

/**
 * 이 통로를 읽으려고 열다 멈춘 일을 정리의 첫 동기 단계에서 풀어 준다. 읽는 쪽이 없으면(이미 끝남) ENXIO다. 놓기 단계에 두면 정리가 멈춘 열기의
 * 끝을 먼저 기다리다 확인하지 못하고, 그 뒤 풀린 열기의 handle은 아무도 닫지 않는다.
 */
export function releaseReaderAtClose(
  owner: Pick<TieredOwner, "atClose">,
  fifo: string
): void {
  owner.atClose(() => {
    try {
      closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch (error) {
      if (!hasErrorCode("ENXIO")(error)) throw error;
    }
  });
}
