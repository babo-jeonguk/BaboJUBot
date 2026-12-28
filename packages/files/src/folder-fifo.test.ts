import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { makeFifo, releaseReaderAtClose } from "@babojubot/process/fifo";
import { testFolders, needs } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { inFolder } from "./index.ts";
import { folderOpening } from "./fifo-test-support.ts";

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
const { openedIn } = folderOpening(owner, {
  reach: "FOLDER_FIFO_REACH",
  open: "FOLDER_FIFO_FILE_OPEN",
  close: "FOLDER_FIFO_FILE_CLOSE",
  read: "FOLDER_FIFO_FILE_READ",
});

describe("reaching a name inside folders others can change", () => {
  // Windows에는 FIFO가 없고 파일 링크는 권한이 있어야 만든다(아래 두 시험).
  it(
    "calls a FIFO in place of a folder unverifiable without waiting",
    needs("fifo"),
    async () => {
      const root = await owner.within(
        owner.make("babojubot-folder-"),
        "FOLDER_FIFO_FOLDER"
      );
      await makeFifo(owner, path.join(root, "data"));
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

  it(
    "does not open a link or a FIFO as the name inside the folder",
    needs("fifo"),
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
      await makeFifo(owner, fifo);
      releaseReaderAtClose(owner, fifo);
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
