import { stat } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { FifoNotMade, makeFifo } from "./fifo-support.ts";
import { failureOf } from "./failure-of-support.ts";
import { testFolders } from "./test-folders.ts";
import { needs } from "./vitest-needs-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 통로를 둘 폴더를 만드는 단계. */
    FIFO_FOLDER: Record<string, never>;
    /** 만든 통로의 종류를 보는 단계. */
    FIFO_STAT: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

it(
  "makes a FIFO, and fails with what mkfifo answered when the place is taken",
  needs("fifo"),
  async () => {
    const fifo = path.join(
      await owner.within(owner.make("babojubot-fifo-"), "FIFO_FOLDER"),
      "pipe"
    );
    await makeFifo(owner, fifo);
    expect((await owner.step("FIFO_STAT", () => stat(fifo))).isFIFO()).toBe(
      true
    );
    await expect(makeFifo(owner, fifo)).rejects.toThrow(
      failureOf(FifoNotMade, { code: "FIFO_NOT_MADE", file: fifo })
    );
  }
);
