import { closeSync, constants, openSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { hasErrorCode } from "@babojubot/contracts";
import { ownedTreeRun } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { inFolder, openRegularFile } from "./index.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** FIFO 시험 폴더를 만드는 단계. */
    FOLDER_FIFO_FOLDER: Record<string, never>;
    /** FIFO 시험 장면의 폴더를 만드는 단계. */
    FOLDER_FIFO_MKDIR: Record<string, never>;
    /** FIFO 시험 장면의 파일을 쓰는 단계. */
    FOLDER_FIFO_WRITE: Record<string, never>;
    /** FIFO 시험 장면의 링크를 만드는 단계. */
    FOLDER_FIFO_LINK: Record<string, never>;
    /** 폴더 안의 이름까지 가 보는 단계. */
    FOLDER_FIFO_REACH: Record<string, never>;
    /** 연 파일 handle을 여는 단계. */
    FOLDER_FIFO_FILE_OPEN: Record<string, never>;
    /** 연 파일 handle을 닫는 단계. */
    FOLDER_FIFO_FILE_CLOSE: Record<string, never>;
    /** 연 파일 handle을 읽는 단계. */
    FOLDER_FIFO_FILE_READ: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
const windows = process.platform === "win32";

async function openedIn(root: string, parts: string[], name: string) {
  return await owner.step("FOLDER_FIFO_REACH", () =>
    inFolder(root, parts, async (folder) => {
      const opened = await owner.within(
        owner.acquire(
          () => openRegularFile(folder.at(name)),
          (opened, deadline) =>
            typeof opened === "string"
              ? Promise.resolve()
              : deadline.within(
                  opened.handle.close(),
                  "FOLDER_FIFO_FILE_CLOSE"
                ),
          "an opened regular file"
        ),
        "FOLDER_FIFO_FILE_OPEN"
      );
      if (typeof opened === "string") return opened;
      const content = await owner.step("FOLDER_FIFO_FILE_READ", () =>
        opened.handle.readFile("utf8")
      );
      await owner.end(opened);
      return content;
    })
  );
}

describe("reaching a name inside folders others can change", () => {
  // Windows에는 FIFO가 없고 파일 링크는 권한이 있어야 만든다(아래 두 시험).
  it.skipIf(windows)(
    "calls a FIFO in place of a folder unverifiable without waiting",
    async () => {
      const root = await owner.within(
        owner.make("babojubot-folder-"),
        "FOLDER_FIFO_FOLDER"
      );
      expect(
        await ownedTreeRun(
          owner,
          {
            command: ["mkfifo"],
            args: [path.join(root, "data")],
            cwd: process.cwd(),
            env: process.env,
            limitMs: stageTierMs.step,
          },
          "the FIFO in place of a folder"
        )
      ).toEqual({ code: 0, signal: null, stdout: "", stderr: "" });
      let used = false;
      expect(
        await owner.step("FOLDER_FIFO_REACH", () =>
          inFolder(root, ["data"], async () => {
            used = true;
          })
        )
      ).toEqual({
        state: "unverifiable",
        found: "not_folder",
      });
      expect(used).toBe(false);
    }
  );

  it.skipIf(windows)(
    "does not open a link or a FIFO as the name inside the folder",
    async () => {
      const root = await owner.within(
        owner.make("babojubot-folder-"),
        "FOLDER_FIFO_FOLDER"
      );
      await owner.step("FOLDER_FIFO_MKDIR", () =>
        mkdir(path.join(root, "data"))
      );
      await owner.step("FOLDER_FIFO_WRITE", () =>
        writeFile(path.join(root, "data", "target.db"), "target")
      );
      await owner.step("FOLDER_FIFO_LINK", () =>
        symlink(
          path.join(root, "data", "target.db"),
          path.join(root, "data", "link.db")
        )
      );
      const fifo = path.join(root, "data", "fifo.db");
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
          "the FIFO inside the folder"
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
      expect(await openedIn(root, ["data"], "link.db")).toEqual({
        state: "reached",
        value: "not-regular",
      });
      expect(await openedIn(root, ["data"], "fifo.db")).toEqual({
        state: "reached",
        value: "not-regular",
      });
    }
  );
});
