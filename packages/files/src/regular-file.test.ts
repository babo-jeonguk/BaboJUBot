import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { hasErrorCode } from "@babojubot/contracts";
import { armSwap } from "@babojubot/process/fs-swap";
import { fileLinks, outerMarginMs } from "@babojubot/process/test-support";
import { childCommandMs, folderMakeMs } from "@babojubot/process/test-cleanup";
import { testFolders } from "@babojubot/process/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openRegularFile } from "./regular-file.ts";

const swap = vi.hoisted(() => ({
  failing: undefined as
    { path: string; error: Error; failedAt: string[] } | undefined,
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
  return { ...real, open, default: { ...real, open } };
});

// Windows는 권한 없이 파일 링크를 만들 수 없다.
const canLink = fileLinks();

const folders = testFolders();
/** 폴더 만들기와 같은 로컬 파일 시스템 한 단계다. */
const fileOpenMs = folderMakeMs;
// 결함 끄기를 맨 먼저 맡겨, 그 결함을 겪는 것을 놓은 뒤 맨 나중에 돈다.
beforeEach(() => {
  folders.own(async () => {
    swap.failing = undefined;
  }, "turning the write fault off");
});

async function opened(file: string) {
  const result = await folders.within(
    folders.acquire(
      () => openRegularFile(file),
      async (opened) => {
        if (typeof opened !== "string") await opened.handle.close();
      },
      "an opened regular file",
      { startMs: fileOpenMs, releaseMs: fileOpenMs }
    ),
    fileOpenMs,
    "the regular file was not opened"
  );
  if (typeof result === "string") return result;
  return await result.handle.readFile("utf8");
}

describe("opening a file in a place others can change, only if it is a regular file", () => {
  it("opens a regular file and gives its kind and size from the same handle", async () => {
    const root = await folders.within(
      folders.make("babojubot-files-"),
      folderMakeMs,
      "the files folder was not made"
    );
    const file = path.join(root, "mark.json");
    await writeFile(file, "content");
    const result = await folders.within(
      folders.acquire(
        () => openRegularFile(file),
        async (opened) => {
          if (typeof opened !== "string") await opened.handle.close();
        },
        "an opened regular file",
        { startMs: fileOpenMs, releaseMs: fileOpenMs }
      ),
      fileOpenMs,
      "the regular file was not opened"
    );
    if (typeof result === "string") throw new Error(`not opened: ${result}`);
    expect(result.info.isFile()).toBe(true);
    expect(result.info.size).toBe(7n);
    expect(await result.handle.readFile("utf8")).toBe("content");
  });

  it("calls a missing path missing", async () => {
    const root = await folders.within(
      folders.make("babojubot-files-"),
      folderMakeMs,
      "the files folder was not made"
    );
    expect(await opened(path.join(root, "missing"))).toBe("missing");
  });

  it("calls a folder not a regular file", async () => {
    const root = await folders.within(
      folders.make("babojubot-files-"),
      folderMakeMs,
      "the files folder was not made"
    );
    await mkdir(path.join(root, "folder"));
    expect(await opened(path.join(root, "folder"))).toBe("not-regular");
  });

  it.skipIf(!canLink)(
    "calls a link not a regular file, even a link to one",
    async () => {
      const root = await folders.within(
        folders.make("babojubot-files-"),
        folderMakeMs,
        "the files folder was not made"
      );
      const target = path.join(root, "target.json");
      await writeFile(target, "content");
      await symlink(target, path.join(root, "link.json"));
      expect(await opened(path.join(root, "link.json"))).toBe("not-regular");
    }
  );

  it.skipIf(!canLink)(
    "calls a link whose target is missing not a regular file, not missing",
    async () => {
      const root = await folders.within(
        folders.make("babojubot-files-"),
        folderMakeMs,
        "the files folder was not made"
      );
      await symlink(
        path.join(root, "missing.json"),
        path.join(root, "link.json")
      );
      expect(await opened(path.join(root, "link.json"))).toBe("not-regular");
    }
  );

  // Windows에는 FIFO가 없다.
  it.skipIf(process.platform === "win32")(
    "calls a FIFO not a regular file without waiting for a writer",
    { timeout: folderMakeMs + childCommandMs + fileOpenMs + outerMarginMs },
    async () => {
      const root = await folders.within(
        folders.make("babojubot-files-"),
        folderMakeMs,
        "the files folder was not made"
      );
      const fifo = path.join(root, "mark.json");
      execFileSync("mkfifo", [fifo], {
        timeout: childCommandMs,
        killSignal: "SIGKILL",
      });
      // 열기가 멈춰 있으면 정리의 첫 동기 단계가 쓰는 쪽으로 한 번 열어 풀어 준다. 읽는 쪽이 없으면(이미 끝남) ENXIO다. 놓기 단계에
      // 두면 정리가 먼저 멈춘 열기의 끝을 기다리다 확인하지 못하고, 그 뒤 풀린 열기의 handle은 아무도 닫지 않는다.
      folders.atClose(() => {
        try {
          closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
        } catch (error) {
          if (!hasErrorCode("ENXIO")(error)) throw error;
        }
      });
      expect(await opened(fifo)).toBe("not-regular");
    }
  );

  // Windows는 링크 순환을 POSIX의 ELOOP으로 알리지 않는다.
  it.skipIf(process.platform === "win32")(
    "throws the open error when a link loop above the path stops it being opened",
    async () => {
      const root = await folders.within(
        folders.make("babojubot-files-"),
        folderMakeMs,
        "the files folder was not made"
      );
      const loop = path.join(root, "loop");
      await symlink(loop, loop);
      await expect(
        openRegularFile(path.join(loop, "mark.json"))
      ).rejects.toMatchObject({ code: "ELOOP" });
    }
  );

  // Windows는 위 칸이 폴더가 아닐 때 ENOENT를 낸다.
  it.skipIf(process.platform === "win32")(
    "throws the open error when a file sits where a folder above should be",
    async () => {
      const root = await folders.within(
        folders.make("babojubot-files-"),
        folderMakeMs,
        "the files folder was not made"
      );
      await writeFile(path.join(root, "folder"), "a file");
      await expect(
        openRegularFile(path.join(root, "folder", "mark.json"))
      ).rejects.toMatchObject({ code: "ENOTDIR" });
    }
  );

  it("throws an open error on a regular file as it is", async () => {
    const root = await folders.within(
      folders.make("babojubot-files-"),
      folderMakeMs,
      "the files folder was not made"
    );
    const file = path.join(root, "mark.json");
    await writeFile(file, "content");
    const denied = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    });
    const failing = { path: file, error: denied, failedAt: [] as string[] };
    swap.failing = failing;
    await expect(openRegularFile(file)).rejects.toBe(denied);
    expect(failing.failedAt).toEqual([file]);
  });

  // 다른 실행이 같은 자리에 새 파일을 둘 때 생긴다. 다시 열어 보지 않고 부르는 쪽이 정한다.
  it.each(["ENOENT", "ELOOP", "EISDIR"])(
    "calls the place changed when the open met %s but a regular file is there right after",
    async (code) => {
      const root = await folders.within(
        folders.make("babojubot-files-"),
        folderMakeMs,
        "the files folder was not made"
      );
      const file = path.join(root, "mark.json");
      await writeFile(file, "content");
      const failing = {
        path: file,
        error: Object.assign(new Error("the place changed"), { code }),
        failedAt: [] as string[],
      };
      swap.failing = failing;
      expect(await openRegularFile(file)).toBe("changed");
      // 주입한 열기 실패가 그 시험의 경로에서 났다(다시 열어 보지 않는다).
      expect(failing.failedAt).toEqual([file]);
    }
  );

  // 없다고 답하면 부르는 쪽이 처음 쓰는 조직 폴더로 보고 표식을 게시할 수 있다.
  it.each(["EACCES", "EIO"])(
    "throws the open error %s even when nothing is at the path right after",
    async (code) => {
      const root = await folders.within(
        folders.make("babojubot-files-"),
        folderMakeMs,
        "the files folder was not made"
      );
      const file = path.join(root, "mark.json");
      const failed = Object.assign(new Error("could not open"), { code });
      const failing = { path: file, error: failed, failedAt: [] as string[] };
      swap.failing = failing;
      await expect(openRegularFile(file)).rejects.toBe(failed);
      // 주입한 열기 실패가 그 시험의 경로에서 났다(다시 열어 보지 않는다).
      expect(failing.failedAt).toEqual([file]);
    }
  );

  it.each(["ELOOP", "EISDIR"])(
    "calls the place changed when the open met %s but nothing is there right after",
    async (code) => {
      const root = await folders.within(
        folders.make("babojubot-files-"),
        folderMakeMs,
        "the files folder was not made"
      );
      const file = path.join(root, "mark.json");
      const failing = {
        path: file,
        error: Object.assign(new Error("the place changed"), { code }),
        failedAt: [] as string[],
      };
      swap.failing = failing;
      expect(await openRegularFile(file)).toBe("changed");
      // 주입한 열기 실패가 그 시험의 경로에서 났다(다시 열어 보지 않는다).
      expect(failing.failedAt).toEqual([file]);
    }
  );

  // Windows는 열린 파일의 자리에 다른 파일을 옮길 수 없어 이 사이가 생기지 않는다.
  it.skipIf(process.platform === "win32")(
    "keeps the file it opened even when the path is replaced right after",
    async () => {
      const root = await folders.within(
        folders.make("babojubot-files-"),
        folderMakeMs,
        "the files folder was not made"
      );
      const file = path.join(root, "mark.json");
      await writeFile(file, "opened");
      const replacement = path.join(root, "replacement.json");
      await writeFile(replacement, "replaced");
      const swapped = armSwap(folders, { path: file, replacement });
      expect(await opened(file)).toBe("opened");
      expect(swapped.used).toBe(true);
    }
  );
});
