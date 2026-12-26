import {
  closeSync,
  constants,
  openSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { ownedTreeRun } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import { needs, testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { pipeWriters } from "./pipe-writers.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 통로를 둘 폴더와 통로를 만드는 단계. */
    PIPE_WRITERS_FIXTURE: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

it(
  "tells a pipe someone can write to from one nobody holds",
  needs("fifo"),
  async () => {
    const root = await owner.within(
      owner.make("babojubot-files-"),
      "PIPE_WRITERS_FIXTURE"
    );
    const pipe = path.join(root, "alive");
    expect(pipeWriters(pipe)).toEqual({ state: "missing" });
    expect(
      await ownedTreeRun(
        owner,
        {
          command: ["mkfifo"],
          args: [pipe],
          cwd: process.cwd(),
          env: process.env,
          limitMs: stageTierMs.step,
        },
        "the pipe"
      )
    ).toEqual({ code: 0, signal: null, stdout: "", stderr: "" });
    expect(pipeWriters(pipe)).toEqual({ state: "released" });

    const writer = owner.acquire(
      () => ({ opened: openSync(pipe, constants.O_RDWR) }),
      async ({ opened }) => closeSync(opened),
      "the writing end"
    );
    expect(pipeWriters(pipe)).toEqual({ state: "held" });
    // 보는 것은 쥐는 것이 아니다.
    expect(pipeWriters(pipe)).toEqual({ state: "held" });
    await owner.end(writer);
    expect(pipeWriters(pipe)).toEqual({ state: "released" });

    const file = path.join(root, "file");
    const link = path.join(root, "link");
    await owner.step("PIPE_WRITERS_FIXTURE", async () => {
      writeFileSync(file, "");
      symlinkSync(pipe, link);
    });
    expect(pipeWriters(file)).toEqual({ state: "not-a-pipe" });
    expect(pipeWriters(link)).toMatchObject({
      state: "unreadable",
      cause: { code: "ELOOP" },
    });
  }
);
