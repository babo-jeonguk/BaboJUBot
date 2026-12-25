import { constants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import {
  continueAfterFailure,
  hasErrorCode,
} from "@babojubot/contracts/failure";
import { diagnostic } from "@babojubot/contracts/diagnostic";

export type OpenedRegularFile = { handle: FileHandle; info: BigIntStats };
export type NotOpened = "missing" | "not-regular" | "changed";
export type EntryIdentity = { dev: bigint; ino: bigint };

export const sameEntry = (a: EntryIdentity, b: EntryIdentity) =>
  a.dev === b.dev && a.ino === b.ino;

/** Windows에는 `O_NOFOLLOW`·`O_NONBLOCK`이 없어 링크를 따라 연 뒤 경로 항목이 연 파일(dev·ino)인지 대조한다. */
export async function openRegularFile(
  file: string
): Promise<OpenedRegularFile | NotOpened> {
  let handle: FileHandle;
  try {
    handle = await open(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0)
    );
  } catch (error) {
    return await unopened(file, error);
  }
  let kept = false;
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) return "not-regular";
    if (constants.O_NOFOLLOW === undefined) {
      if (!sameEntry(await lstat(file, { bigint: true }), info))
        return "not-regular";
    }
    kept = true;
    return { handle, info };
  } finally {
    if (!kept)
      await continueAfterFailure(
        () => handle.close(),
        (error) =>
          diagnostic(
            "warn",
            "files.file-handle-close-failed",
            "a file handle could not be closed",
            { cause: error }
          )
      );
  }
}

/**
 * 열기 오류 코드만으로 가르지 않고 `lstat`으로 본다: 링크를 따라 여는 Windows에서는 대상 없는 링크도 ENOENT이고,
 * 위 폴더의 링크 순환도 링크 거절과 같은 ELOOP이다.
 */
async function unopened(file: string, openError: unknown): Promise<NotOpened> {
  let entry;
  try {
    entry = await lstat(file);
  } catch (error) {
    if (!hasErrorCode("ENOENT")(error)) throw openError;
    if (hasErrorCode("ENOENT")(openError)) return "missing";
    if (hasErrorCode("ELOOP", "EISDIR")(openError)) return "changed";
    throw openError;
  }
  if (entry.isFile()) {
    if (hasErrorCode("ENOENT", "ELOOP", "EISDIR")(openError)) return "changed";
    throw openError;
  }
  return "not-regular";
}
