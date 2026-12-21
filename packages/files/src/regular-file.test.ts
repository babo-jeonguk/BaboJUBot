import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { armSwap } from "@babojubot/process/fs-swap";
import { fileLinks } from "@babojubot/process/test-support";
import { sameAs, testFolders } from "@babojubot/process/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openRegularFile } from "./regular-file.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 폴더를 만드는 단계. */
    REGULAR_FILE_FOLDER: Record<string, never>;
    /** 시험 장면의 폴더를 만드는 단계. */
    REGULAR_FILE_MKDIR: Record<string, never>;
    /** 시험 장면의 파일을 쓰는 단계. */
    REGULAR_FILE_WRITE: Record<string, never>;
    /** 시험 장면의 링크를 만드는 단계. */
    REGULAR_FILE_LINK: Record<string, never>;
    /** 연 파일 handle을 여는 단계. */
    REGULAR_FILE_OPEN: Record<string, never>;
    /** 연 파일 handle을 닫는 단계. */
    REGULAR_FILE_CLOSE: Record<string, never>;
    /** 연 파일 handle을 읽는 단계. */
    REGULAR_FILE_READ: Record<string, never>;
  }
}

const swap = vi.hoisted(() => ({
  failing: undefined as
    { path: string; error: Error; failedAt: string[] } | undefined,
  rechecked: [] as string[],
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const swapped = (await import("@babojubot/process/fs-swap")).swapAfter(real, [
    "open",
  ]);
  const open: typeof real.open = async (file, ...rest) => {
    const { failing } = swap;
    if (failing && String(file) === failing.path) {
      failing.failedAt.push(String(file));
      throw failing.error;
    }
    return swapped.open(file, ...rest);
  };
  const lstat = ((...args: Parameters<typeof real.lstat>) => {
    const { rechecked } = swap;
    rechecked.push(String(args[0]));
    return real.lstat(...args);
  }) as typeof real.lstat;
  return { ...real, open, lstat, default: { ...real, open, lstat } };
});

// Windows는 권한 없이 파일 링크를 만들 수 없다.
const canLink = fileLinks();

const owner = testFolders({ tier: "quick" });
// 결함 끄기를 맨 먼저 맡겨, 그 결함을 겪는 것을 놓은 뒤 맨 나중에 돈다.
beforeEach(() => {
  owner.own(async () => {
    swap.failing = undefined;
  }, "turning the write fault off");
  swap.rechecked = [];
});

const openForTest = (file: string) =>
  owner.acquire(
    () => openRegularFile(file),
    (opened, deadline) =>
      typeof opened === "string"
        ? Promise.resolve()
        : deadline.within(opened.handle.close(), "REGULAR_FILE_CLOSE"),
    "an opened regular file"
  );

async function opened(file: string) {
  const opened = await owner.within(openForTest(file), "REGULAR_FILE_OPEN");
  if (typeof opened === "string") return opened;
  const content = await owner.step("REGULAR_FILE_READ", () =>
    opened.handle.readFile("utf8")
  );
  await owner.end(opened);
  return content;
}

function errnoOf(failure: unknown) {
  if (
    !(failure instanceof Error) ||
    !("code" in failure) ||
    !("path" in failure)
  )
    throw failure;
  return { code: failure.code, path: failure.path };
}

describe("opening a file in a place others can change, only if it is a regular file", () => {
  it("opens a regular file and gives its kind and size from the same handle", async () => {
    const root = await owner.within(
      owner.make("babojubot-files-"),
      "REGULAR_FILE_FOLDER"
    );
    const file = path.join(root, "mark.json");
    await owner.step("REGULAR_FILE_WRITE", () => writeFile(file, "content"));
    const result = await owner.within(openForTest(file), "REGULAR_FILE_OPEN");
    if (typeof result === "string") throw new Error(`not opened: ${result}`);
    expect(result.info.isFile()).toBe(true);
    expect(result.info.size).toBe(7n);
    expect(
      await owner.step("REGULAR_FILE_READ", () =>
        result.handle.readFile("utf8")
      )
    ).toBe("content");
    await owner.end(result);
  });

  it("calls a missing path missing", async () => {
    const root = await owner.within(
      owner.make("babojubot-files-"),
      "REGULAR_FILE_FOLDER"
    );
    expect(await opened(path.join(root, "missing"))).toBe("missing");
  });

  it("calls a folder not a regular file", async () => {
    const root = await owner.within(
      owner.make("babojubot-files-"),
      "REGULAR_FILE_FOLDER"
    );
    await owner.step("REGULAR_FILE_MKDIR", () =>
      mkdir(path.join(root, "folder"))
    );
    expect(await opened(path.join(root, "folder"))).toBe("not-regular");
  });

  it.skipIf(!canLink)(
    "calls a link not a regular file, even a link to one",
    async () => {
      const root = await owner.within(
        owner.make("babojubot-files-"),
        "REGULAR_FILE_FOLDER"
      );
      const target = path.join(root, "target.json");
      await owner.step("REGULAR_FILE_WRITE", () =>
        writeFile(target, "content")
      );
      await owner.step("REGULAR_FILE_LINK", () =>
        symlink(target, path.join(root, "link.json"))
      );
      expect(await opened(path.join(root, "link.json"))).toBe("not-regular");
    }
  );

  it.skipIf(!canLink)(
    "calls a link whose target is missing not a regular file, not missing",
    async () => {
      const root = await owner.within(
        owner.make("babojubot-files-"),
        "REGULAR_FILE_FOLDER"
      );
      await owner.step("REGULAR_FILE_LINK", () =>
        symlink(path.join(root, "missing.json"), path.join(root, "link.json"))
      );
      expect(await opened(path.join(root, "link.json"))).toBe("not-regular");
    }
  );

  // Windows는 링크 순환을 POSIX의 ELOOP으로 알리지 않는다.
  it.skipIf(process.platform === "win32")(
    "throws the open error when a link loop above the path stops it being opened",
    async () => {
      const root = await owner.within(
        owner.make("babojubot-files-"),
        "REGULAR_FILE_FOLDER"
      );
      const loop = path.join(root, "loop");
      await owner.step("REGULAR_FILE_LINK", () => symlink(loop, loop));
      const target = path.join(loop, "mark.json");
      const failure = await owner.rejection(
        openForTest(target),
        "REGULAR_FILE_OPEN"
      );
      expect(errnoOf(failure)).toEqual({ code: "ELOOP", path: target });
    }
  );

  // Windows는 위 칸이 폴더가 아닐 때 ENOENT를 낸다.
  it.skipIf(process.platform === "win32")(
    "throws the open error when a file sits where a folder above should be",
    async () => {
      const root = await owner.within(
        owner.make("babojubot-files-"),
        "REGULAR_FILE_FOLDER"
      );
      await owner.step("REGULAR_FILE_WRITE", () =>
        writeFile(path.join(root, "folder"), "a file")
      );
      const target = path.join(root, "folder", "mark.json");
      const failure = await owner.rejection(
        openForTest(target),
        "REGULAR_FILE_OPEN"
      );
      expect(errnoOf(failure)).toEqual({ code: "ENOTDIR", path: target });
    }
  );

  it("throws an open error on a regular file as it is", async () => {
    const root = await owner.within(
      owner.make("babojubot-files-"),
      "REGULAR_FILE_FOLDER"
    );
    const file = path.join(root, "mark.json");
    await owner.step("REGULAR_FILE_WRITE", () => writeFile(file, "content"));
    const denied = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    });
    const failing = { path: file, error: denied, failedAt: [] as string[] };
    swap.failing = failing;
    const failure = await owner.rejection(
      openForTest(file),
      "REGULAR_FILE_OPEN"
    );
    expect(failure).toEqual(sameAs(denied));
    expect(failing.failedAt).toEqual([file]);
  });

  // 다른 실행이 같은 자리에 새 파일을 둘 때 생긴다. 다시 열어 보지 않고 부르는 쪽이 정한다.
  it.each(["ENOENT", "ELOOP", "EISDIR"])(
    "calls the place changed when the open met %s but a regular file is there right after",
    async (code) => {
      const root = await owner.within(
        owner.make("babojubot-files-"),
        "REGULAR_FILE_FOLDER"
      );
      const file = path.join(root, "mark.json");
      await owner.step("REGULAR_FILE_WRITE", () => writeFile(file, "content"));
      const failing = {
        path: file,
        error: Object.assign(new Error("the place changed"), { code }),
        failedAt: [] as string[],
      };
      swap.failing = failing;
      expect(await owner.within(openForTest(file), "REGULAR_FILE_OPEN")).toBe(
        "changed"
      );
      // 주입한 열기 실패가 그 시험의 경로에서 났고, 그 자리를 한 번 다시 봤다(다시 열어 보지 않는다).
      expect(swap.rechecked).toEqual([file]);
      expect(failing.failedAt).toEqual([file]);
    }
  );

  // 없다고 답하면 부르는 쪽이 처음 쓰는 조직 폴더로 보고 표식을 게시할 수 있다.
  it.each(["EACCES", "EIO"])(
    "throws the open error %s even when nothing is at the path right after",
    async (code) => {
      const root = await owner.within(
        owner.make("babojubot-files-"),
        "REGULAR_FILE_FOLDER"
      );
      const file = path.join(root, "mark.json");
      const failed = Object.assign(new Error("could not open"), { code });
      const failing = { path: file, error: failed, failedAt: [] as string[] };
      swap.failing = failing;
      const failure = await owner.rejection(
        openForTest(file),
        "REGULAR_FILE_OPEN"
      );
      expect(failure).toEqual(sameAs(failed));
      // 주입한 열기 실패가 그 시험의 경로에서 났다(다시 열어 보지 않는다).
      expect(failing.failedAt).toEqual([file]);
    }
  );

  it.each(["ELOOP", "EISDIR"])(
    "calls the place changed when the open met %s but nothing is there right after",
    async (code) => {
      const root = await owner.within(
        owner.make("babojubot-files-"),
        "REGULAR_FILE_FOLDER"
      );
      const file = path.join(root, "mark.json");
      const failing = {
        path: file,
        error: Object.assign(new Error("the place changed"), { code }),
        failedAt: [] as string[],
      };
      swap.failing = failing;
      expect(await owner.within(openForTest(file), "REGULAR_FILE_OPEN")).toBe(
        "changed"
      );
      // 주입한 열기 실패가 그 시험의 경로에서 났고, 그 자리를 한 번 다시 봤다(다시 열어 보지 않는다).
      expect(swap.rechecked).toEqual([file]);
      expect(failing.failedAt).toEqual([file]);
    }
  );

  // Windows는 열린 파일의 자리에 다른 파일을 옮길 수 없어 이 사이가 생기지 않는다.
  it.skipIf(process.platform === "win32")(
    "keeps the file it opened even when the path is replaced right after",
    async () => {
      const root = await owner.within(
        owner.make("babojubot-files-"),
        "REGULAR_FILE_FOLDER"
      );
      const file = path.join(root, "mark.json");
      await owner.step("REGULAR_FILE_WRITE", () => writeFile(file, "opened"));
      const replacement = path.join(root, "replacement.json");
      await owner.step("REGULAR_FILE_WRITE", () =>
        writeFile(replacement, "replaced")
      );
      const swapped = armSwap(owner, { path: file, replacement });
      expect(await opened(file)).toBe("opened");
      expect(swapped.used).toBe(true);
    }
  );
});
