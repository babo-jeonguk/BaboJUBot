import { inFolder, type InFolder } from "./folder.ts";
import { openRegularFile } from "./regular-file.ts";

type TieredOwner = import("@babojubot/process/test-cleanup").TieredOwner;

type FolderStage =
  | "FOLDER_REACH"
  | "FOLDER_FILE_OPEN"
  | "FOLDER_FILE_CLOSE"
  | "FOLDER_FILE_READ"
  | "FOLDER_FIFO_REACH"
  | "FOLDER_FIFO_FILE_OPEN"
  | "FOLDER_FIFO_FILE_CLOSE"
  | "FOLDER_FIFO_FILE_READ";

type FolderCodes = {
  reach: FolderStage;
  open: FolderStage;
  close: FolderStage;
  read: FolderStage;
};

export function folderOpening(owner: TieredOwner, codes: FolderCodes) {
  const openedIn = (
    root: string,
    parts: readonly string[],
    name: string
  ): Promise<InFolder<string>> =>
    owner.step(codes.reach, () =>
      inFolder(root, parts, async (folder) => {
        const opened = await owner.within(
          owner.acquire(
            () => openRegularFile(folder.at(name)),
            (opened, deadline) =>
              typeof opened === "string"
                ? Promise.resolve()
                : deadline.within(opened.handle.close(), codes.close),
            "an opened regular file"
          ),
          codes.open
        );
        if (typeof opened === "string") return opened;
        const content = await owner.step(codes.read, () =>
          opened.handle.readFile("utf8")
        );
        await owner.end(opened);
        return content;
      })
    );
  return { openedIn };
}

type RegularFileStage =
  | "REGULAR_FILE_OPEN"
  | "REGULAR_FILE_CLOSE"
  | "REGULAR_FILE_READ"
  | "REGULAR_FILE_FIFO_OPEN"
  | "REGULAR_FILE_FIFO_CLOSE"
  | "REGULAR_FILE_FIFO_READ";

type RegularFileCodes = {
  open: RegularFileStage;
  close: RegularFileStage;
  read: RegularFileStage;
};

export function regularFileOpening(
  owner: TieredOwner,
  codes: RegularFileCodes
) {
  const openForTest = (file: string) =>
    owner.acquire(
      () => openRegularFile(file),
      (opened, deadline) =>
        typeof opened === "string"
          ? Promise.resolve()
          : deadline.within(opened.handle.close(), codes.close),
      "an opened regular file"
    );
  const opened = async (file: string) => {
    const result = await owner.within(openForTest(file), codes.open);
    if (typeof result === "string") return result;
    const content = await owner.step(codes.read, () =>
      result.handle.readFile("utf8")
    );
    await owner.end(result);
    return content;
  };
  return { openForTest, opened };
}
