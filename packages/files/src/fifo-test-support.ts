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

type RegularFileStage =
  | "REGULAR_FILE_OPEN"
  | "REGULAR_FILE_CLOSE"
  | "REGULAR_FILE_READ"
  | "REGULAR_FILE_FIFO_OPEN"
  | "REGULAR_FILE_FIFO_CLOSE"
  | "REGULAR_FILE_FIFO_READ";

type OpeningCodes<C extends FolderStage | RegularFileStage> = {
  open: C;
  close: C;
  read: C;
};

type FolderCodes = OpeningCodes<FolderStage> & { reach: FolderStage };
type RegularFileCodes = OpeningCodes<RegularFileStage>;

function fileOpening<C extends FolderStage | RegularFileStage>(
  owner: TieredOwner,
  codes: OpeningCodes<C>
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

export function folderOpening(owner: TieredOwner, codes: FolderCodes) {
  const { opened } = fileOpening(owner, codes);
  const openedIn = (
    root: string,
    parts: readonly string[],
    name: string
  ): Promise<InFolder<string>> =>
    owner.step(codes.reach, () =>
      inFolder(root, parts, (folder) => opened(folder.at(name)))
    );
  return { openedIn };
}

export function regularFileOpening(
  owner: TieredOwner,
  codes: RegularFileCodes
) {
  return fileOpening(owner, codes);
}
