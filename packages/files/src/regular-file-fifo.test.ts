import { closeSync, constants, openSync } from "node:fs";
import path from "node:path";
import { hasErrorCode } from "@babojubot/contracts";
import { ownedTreeRun } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { openRegularFile } from "./regular-file.ts";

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

async function opened(file: string) {
  const opened = await owner.within(
    owner.acquire(
      () => openRegularFile(file),
      (opened, deadline) =>
        typeof opened === "string"
          ? Promise.resolve()
          : deadline.within(opened.handle.close(), "REGULAR_FILE_FIFO_CLOSE"),
      "an opened regular file"
    ),
    "REGULAR_FILE_FIFO_OPEN"
  );
  if (typeof opened === "string") return opened;
  const content = await owner.step("REGULAR_FILE_FIFO_READ", () =>
    opened.handle.readFile("utf8")
  );
  await owner.end(opened);
  return content;
}

describe("opening a file in a place others can change, only if it is a regular file", () => {
  // Windows에는 FIFO가 없다.
  it.skipIf(process.platform === "win32")(
    "calls a FIFO not a regular file without waiting for a writer",
    async () => {
      const root = await owner.within(
        owner.make("babojubot-files-"),
        "REGULAR_FILE_FIFO_FOLDER"
      );
      const fifo = path.join(root, "mark.json");
      expect(
        await ownedTreeRun(
          owner,
          {
            command: ["mkfifo"],
            args: [fifo],
            cwd: process.cwd(),
            env: process.env,
            limitMs: stageTierMs.step,
          },
          "the FIFO"
        )
      ).toEqual({ code: 0, signal: null, stdout: "", stderr: "" });
      // 열기가 멈춰 있으면 정리의 첫 동기 단계가 쓰는 쪽으로 한 번 열어 풀어 준다. 읽는 쪽이 없으면(이미 끝남) ENXIO다. 놓기 단계에
      // 두면 정리가 먼저 멈춘 열기의 끝을 기다리다 확인하지 못하고, 그 뒤 풀린 열기의 handle은 아무도 닫지 않는다.
      owner.atClose(() => {
        try {
          closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
        } catch (error) {
          if (!hasErrorCode("ENXIO")(error)) throw error;
        }
      });
      expect(await opened(fifo)).toBe("not-regular");
    }
  );
});
