import { constants } from "node:fs";
import { lstat, mkdir, open, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  continueAfterFailure,
  hasErrorCode,
  orIfMissing,
} from "@babojubot/contracts/failure";
import { diagnostic } from "@babojubot/contracts/diagnostic";

export type Unverifiable = "link" | "not_folder" | "changed";
export type InFolder<T> =
  | { state: "reached"; value: T }
  | { state: "absent" }
  | { state: "unverifiable"; found: Unverifiable };
export type Folder = { path: string; at(name: string): string };

export async function inFolder<T>(
  root: string,
  parts: readonly string[],
  use: (folder: Folder) => Promise<T>,
  options: { create?: boolean } = {}
): Promise<InFolder<T>> {
  for (const part of parts) checkStep(part);
  return process.platform === "linux"
    ? inFolderLinux(root, parts, use, options)
    : inFolderByPath(root, parts, use, options);
}

/** 연 폴더의 handle을 거쳐 갈 길이 없다(/proc을 붙이지 않은 Linux). */
export class FolderAccessFailure extends Error {
  override readonly name = "FolderAccessFailure";
  readonly code = "FOLDER_HANDLE_UNREACHABLE";
  constructor(options: ErrorOptions) {
    super("the folder handle cannot be reached through /proc/self/fd", options);
  }
}

export class FolderStepRefused extends Error {
  override readonly name = "FolderStepRefused";
  readonly step: string;
  constructor(step: string) {
    super("a folder step must be one name");
    this.step = step;
  }
}

function checkStep(name: string): void {
  if (
    name.length === 0 ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes(path.sep)
  )
    throw new FolderStepRefused(name);
}

const folderFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/**
 * Node에 openat이 없어(nodejs/node#31110) 연 폴더의 `/proc/self/fd/<fd>/<이름>`으로 내려간다.
 * 이 경로는 이름으로 다시 찾지 않고 fd가 붙든 폴더를 가리킨다(symlink(7)).
 */
async function inFolderLinux<T>(
  root: string,
  parts: readonly string[],
  use: (folder: Folder) => Promise<T>,
  options: { create?: boolean }
): Promise<InFolder<T>> {
  const handles: FileHandle[] = [];
  try {
    const first = await orIfMissing(
      () => open(root, folderFlags),
      hasErrorCode("ENOENT"),
      undefined
    );
    if (first === undefined) return { state: "absent" };
    handles.push(first);
    try {
      // /proc이 없으면 없는 경로가 "없음"으로 읽혀 확인을 통과할 수 있다. handle을 거치는 길이 있는지 먼저 본다.
      await stat(`/proc/self/fd/${first.fd}`);
    } catch (cause) {
      throw new FolderAccessFailure({ cause });
    }
    let current = first;
    for (const part of parts) {
      const next = `/proc/self/fd/${current.fd}/${part}`;
      if (options.create) {
        try {
          await mkdir(next, { mode: 0o700 });
        } catch (error) {
          // 이미 있으면 아래 열기가 폴더인지 본다.
          if (!hasErrorCode("EEXIST")(error)) throw error;
        }
      }
      let opened: FileHandle;
      try {
        opened = await open(next, folderFlags);
      } catch (error) {
        if (hasErrorCode("ENOENT")(error)) return { state: "absent" };
        if (hasErrorCode("ENOTDIR", "ELOOP")(error))
          return { state: "unverifiable", found: await missAt(next) };
        throw error;
      }
      handles.push(opened);
      current = opened;
    }
    const last = current;
    const folder: Folder = {
      path: `/proc/self/fd/${last.fd}`,
      at(name) {
        checkStep(name);
        return `/proc/self/fd/${last.fd}/${name}`;
      },
    };
    return { state: "reached", value: await use(folder) };
  } finally {
    await closeHandles(handles);
  }
}

async function missAt(at: string): Promise<Unverifiable> {
  const found = await orIfMissing(
    () => lstat(at),
    hasErrorCode("ENOENT"),
    undefined
  );
  if (!found) return "changed";
  return found.isSymbolicLink() ? "link" : "not_folder";
}

/** 이 길은 확인과 사용 사이의 바꿔치기를 막지 못한다. 격리 실행이 Linux에서만 돌아 받아들인다(docs/providers.md). */
async function inFolderByPath<T>(
  root: string,
  parts: readonly string[],
  use: (folder: Folder) => Promise<T>,
  options: { create?: boolean }
): Promise<InFolder<T>> {
  const rootMiss = await folderMissAt(root);
  if (rootMiss !== undefined) return missedFolder(rootMiss);
  let at = root;
  for (const part of parts) {
    at = path.join(at, part);
    if (options.create) {
      try {
        await mkdir(at, { mode: 0o700 });
      } catch (error) {
        // 이미 있으면 아래 확인이 폴더인지 본다.
        if (!hasErrorCode("EEXIST")(error)) throw error;
      }
    }
    const miss = await folderMissAt(at);
    if (miss !== undefined) return missedFolder(miss);
  }
  const folder: Folder = {
    path: at,
    at(name) {
      checkStep(name);
      return path.join(at, name);
    },
  };
  return { state: "reached", value: await use(folder) };
}

function missedFolder(
  miss: "absent" | Unverifiable
): { state: "absent" } | { state: "unverifiable"; found: Unverifiable } {
  switch (miss) {
    case "absent":
      return { state: "absent" };
    case "link":
    case "not_folder":
    case "changed":
      return { state: "unverifiable", found: miss };
  }
}

async function folderMissAt(
  at: string
): Promise<"absent" | Unverifiable | undefined> {
  const found = await orIfMissing(
    () => lstat(at),
    hasErrorCode("ENOENT", "ENOTDIR"),
    undefined
  );
  if (!found) return "absent";
  if (found.isSymbolicLink()) return "link";
  if (!found.isDirectory()) return "not_folder";
  return undefined;
}

async function closeHandles(handles: readonly FileHandle[]): Promise<void> {
  await Promise.all(
    handles.map((handle) =>
      continueAfterFailure(
        () => handle.close(),
        (error) =>
          diagnostic(
            "warn",
            "files.folder-handle-close-failed",
            "a folder handle could not be closed",
            { cause: error }
          )
      )
    )
  );
}
