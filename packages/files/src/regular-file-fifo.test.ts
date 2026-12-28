import path from "node:path";
import { makeFifo, releaseReaderAtClose } from "@babojubot/process/fifo";
import { testFolders, needs } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { regularFileOpening } from "./fifo-test-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** FIFO 시험 폴더를 만드는 단계. */
    REGULAR_FILE_FIFO_FOLDER: Record<string, never>;
    /** 연 파일 handle을 여는 단계. */
    REGULAR_FILE_FIFO_OPEN: Record<string, never>;
    /** 연 파일 handle을 닫는 단계. */
    REGULAR_FILE_FIFO_CLOSE: Record<string, never>;
    /** 연 파일 handle을 읽는 단계. */
    REGULAR_FILE_FIFO_READ: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
const { opened } = regularFileOpening(owner, {
  open: "REGULAR_FILE_FIFO_OPEN",
  close: "REGULAR_FILE_FIFO_CLOSE",
  read: "REGULAR_FILE_FIFO_READ",
});

describe("opening a file in a place others can change, only if it is a regular file", () => {
  it(
    "calls a FIFO not a regular file without waiting for a writer",
    needs("fifo"),
    async () => {
      const root = await owner.within(
        owner.make("babojubot-files-"),
        "REGULAR_FILE_FIFO_FOLDER"
      );
      const fifo = path.join(root, "mark.json");
      await makeFifo(owner, fifo);
      releaseReaderAtClose(owner, fifo);
      expect(await opened(fifo)).toBe("not-regular");
    }
  );
});
