import { constants } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { folderMakeMs } from "@babojubot/process/test-cleanup";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it, vi } from "vitest";
import { openRegularFile } from "./regular-file.ts";

// Windows에는 `O_NOFOLLOW`·`O_NONBLOCK`이 없다. 두 값을 지운 node:fs로 그 길을 POSIX에서도 돌린다.
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const constants = {
    ...real.constants,
    O_NOFOLLOW: undefined,
    O_NONBLOCK: undefined,
  };
  return { ...real, constants, default: { ...real, constants } };
});
const opens = vi.hoisted(() => ({ flags: new Map<string, unknown[]>() }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const open = (...args: Parameters<typeof real.open>) => {
    opens.flags.get(String(args[0]))?.push(args[1]);
    return real.open(...args);
  };
  return { ...real, open, default: { ...real, open } };
});

const folders = testFolders();
/** 폴더 만들기와 같은 로컬 파일 시스템 한 단계다. */
const fileOpenMs = folderMakeMs;

// 위 대역이 그 열기에서 실제로 났다는 단언: 열기의 flags가 읽기 전용 하나뿐이다(`O_NOFOLLOW`·`O_NONBLOCK`이 붙지 않았다).
const readOnly = constants.O_RDONLY;

async function opened(file: string) {
  const flags: unknown[] = [];
  folders.own(async () => {
    opens.flags.delete(file);
  }, "restoring the open flags table");
  opens.flags.set(file, flags);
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
  if (typeof result === "string") return { result, flags };
  return { result: await result.handle.readFile("utf8"), flags };
}

// Windows는 권한 없이 파일 링크를 만들 수 없어, 그 실제 길은 권한이 있을 때 regular-file.test.ts가 본다.
describe.skipIf(process.platform === "win32")(
  "opening only a regular file where opening follows links, as on Windows",
  () => {
    it("opens a regular file", async () => {
      const root = await folders.within(
        folders.make("babojubot-files-"),
        folderMakeMs,
        "the files folder was not made"
      );
      const file = path.join(root, "mark.json");
      await writeFile(file, "content");
      expect(await opened(file)).toEqual({
        result: "content",
        flags: [readOnly],
      });
    });

    it("calls a missing path missing", async () => {
      const root = await folders.within(
        folders.make("babojubot-files-"),
        folderMakeMs,
        "the files folder was not made"
      );
      expect(await opened(path.join(root, "missing"))).toEqual({
        result: "missing",
        flags: [readOnly],
      });
    });

    it("calls a folder not a regular file", async () => {
      const root = await folders.within(
        folders.make("babojubot-files-"),
        folderMakeMs,
        "the files folder was not made"
      );
      await mkdir(path.join(root, "folder"));
      expect(await opened(path.join(root, "folder"))).toEqual({
        result: "not-regular",
        flags: [readOnly],
      });
    });

    it("calls a link to a regular file not a regular file", async () => {
      const root = await folders.within(
        folders.make("babojubot-files-"),
        folderMakeMs,
        "the files folder was not made"
      );
      const target = path.join(root, "target.json");
      await writeFile(target, "content");
      await symlink(target, path.join(root, "link.json"));
      expect(await opened(path.join(root, "link.json"))).toEqual({
        result: "not-regular",
        flags: [readOnly],
      });
    });

    it("calls a link whose target is missing not a regular file, not missing", async () => {
      const root = await folders.within(
        folders.make("babojubot-files-"),
        folderMakeMs,
        "the files folder was not made"
      );
      await symlink(
        path.join(root, "missing.json"),
        path.join(root, "link.json")
      );
      expect(await opened(path.join(root, "link.json"))).toEqual({
        result: "not-regular",
        flags: [readOnly],
      });
    });
  }
);
