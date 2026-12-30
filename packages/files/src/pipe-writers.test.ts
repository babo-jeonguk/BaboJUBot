import {
  closeSync,
  constants,
  openSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { present } from "@babojubot/contracts/testing";
import { makeFifo } from "@babojubot/process/fifo";
import { needs, testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import {
  openedPipeWriters,
  openPipeReader,
  openPipeWriter,
  pipeWriters,
} from "./pipe-writers.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 통로를 둘 폴더와 통로를 만드는 단계. */
    PIPE_WRITERS_FIXTURE: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

const folder = () =>
  owner.within(owner.make("babojubot-files-"), "PIPE_WRITERS_FIXTURE");

async function makePipe(pipe: string) {
  await makeFifo(owner, pipe);
}

const holdOpen = (open: () => number, what: string) =>
  owner.acquire(
    () => ({ opened: open() }),
    async ({ opened }) => closeSync(opened),
    what
  );

it(
  "tells a pipe someone can write to from one nobody holds",
  needs("fifo"),
  async () => {
    const root = await folder();
    const pipe = path.join(root, "alive");
    expect(pipeWriters(pipe)).toEqual({ state: "missing" });
    await makePipe(pipe);
    expect(pipeWriters(pipe)).toEqual({ state: "released" });

    const writer = holdOpen(
      () => openSync(pipe, constants.O_RDWR),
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
    expect(pipeWriters(link)).toEqual({ state: "not-a-pipe" });
    expect(pipeWriters(root)).toEqual({ state: "not-a-pipe" });
  }
);

it(
  "opens the writing end of a pipe only, and changes nothing else in its place",
  needs("fifo"),
  async () => {
    const root = await folder();
    const pipe = path.join(root, "alive");
    const file = path.join(root, "file");
    const link = path.join(root, "link");
    await makePipe(pipe);
    await owner.step("PIPE_WRITERS_FIXTURE", async () => {
      writeFileSync(file, "kept");
      symlinkSync(pipe, link);
    });
    expect(openPipeWriter(file)).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe("kept");
    expect(openPipeWriter(link)).toBeUndefined();
    expect(openPipeReader(link)).toBeUndefined();
    expect(readlinkSync(link)).toBe(pipe);
    expect(openPipeWriter(root)).toBeUndefined();
    const writer = holdOpen(
      () => present(openPipeWriter(pipe), "the writing end"),
      "the writing end"
    );
    expect(pipeWriters(pipe)).toEqual({ state: "held" });
    await owner.end(writer);
    expect(pipeWriters(pipe)).toEqual({ state: "released" });
  }
);

it(
  "still tells who holds a pipe opened before it was removed",
  needs("fifo"),
  async () => {
    const pipe = path.join(await folder(), "alive");
    await makePipe(pipe);
    const writer = holdOpen(
      () => openSync(pipe, constants.O_RDWR),
      "the writing end"
    );
    const { opened } = holdOpen(
      () => present(openPipeReader(pipe), "the reading end"),
      "the reading end"
    );
    await owner.step("PIPE_WRITERS_FIXTURE", async () => rmSync(pipe));
    expect(pipeWriters(pipe)).toEqual({ state: "missing" });
    expect(openedPipeWriters(opened)).toEqual({ state: "held" });
    await owner.end(writer);
    expect(openedPipeWriters(opened)).toEqual({ state: "released" });
  }
);
