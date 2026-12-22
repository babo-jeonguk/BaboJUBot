import { constants } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it, vi } from "vitest";
import { openRegularFile } from "./regular-file.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 폴더를 만드는 단계. */
    FILES_FOLLOW_FOLDER: Record<string, never>;
    /** 시험 장면의 폴더를 만드는 단계. */
    FILES_FOLLOW_MKDIR: Record<string, never>;
    /** 시험 장면의 파일을 쓰는 단계. */
    FILES_FOLLOW_WRITE: Record<string, never>;
    /** 시험 장면의 링크를 만드는 단계. */
    FILES_FOLLOW_LINK: Record<string, never>;
    /** 연 파일 handle을 여는 단계. */
    FILES_FOLLOW_OPEN: Record<string, never>;
    /** 연 파일 handle을 닫는 단계. */
    FILES_FOLLOW_CLOSE: Record<string, never>;
    /** 연 파일 handle을 읽는 단계. */
    FILES_FOLLOW_READ: Record<string, never>;
  }
}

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

const owner = testFolders({ tier: "quick" });

// 위 대역이 그 열기에서 실제로 났다는 단언: 열기의 flags가 읽기 전용 하나뿐이다(`O_NOFOLLOW`·`O_NONBLOCK`이 붙지 않았다).
const readOnly = constants.O_RDONLY;

async function opened(file: string) {
  const flags: unknown[] = [];
  owner.own(async () => {
    opens.flags.delete(file);
  }, "restoring the open flags table");
  opens.flags.set(file, flags);
  const opened = await owner.within(
    owner.acquire(
      () => openRegularFile(file),
      (opened, deadline) =>
        typeof opened === "string"
          ? Promise.resolve()
          : deadline.within(opened.handle.close(), "FILES_FOLLOW_CLOSE"),
      "an opened regular file"
    ),
    "FILES_FOLLOW_OPEN"
  );
  if (typeof opened === "string") return { result: opened, flags };
  const content = await owner.step("FILES_FOLLOW_READ", () =>
    opened.handle.readFile("utf8")
  );
  await owner.end(opened);
  return { result: content, flags };
}

// Windows는 권한 없이 파일 링크를 만들 수 없어, 그 실제 길은 권한이 있을 때 regular-file.test.ts가 본다.
describe.skipIf(process.platform === "win32")(
  "opening only a regular file where opening follows links, as on Windows",
  () => {
    it("opens a regular file", async () => {
      const root = await owner.within(
        owner.make("babojubot-files-"),
        "FILES_FOLLOW_FOLDER"
      );
      const file = path.join(root, "mark.json");
      await owner.step("FILES_FOLLOW_WRITE", () => writeFile(file, "content"));
      expect(await opened(file)).toEqual({
        result: "content",
        flags: [readOnly],
      });
    });

    it("calls a missing path missing", async () => {
      const root = await owner.within(
        owner.make("babojubot-files-"),
        "FILES_FOLLOW_FOLDER"
      );
      expect(await opened(path.join(root, "missing"))).toEqual({
        result: "missing",
        flags: [readOnly],
      });
    });

    it("calls a folder not a regular file", async () => {
      const root = await owner.within(
        owner.make("babojubot-files-"),
        "FILES_FOLLOW_FOLDER"
      );
      await owner.step("FILES_FOLLOW_MKDIR", () =>
        mkdir(path.join(root, "folder"))
      );
      expect(await opened(path.join(root, "folder"))).toEqual({
        result: "not-regular",
        flags: [readOnly],
      });
    });

    it("calls a link to a regular file not a regular file", async () => {
      const root = await owner.within(
        owner.make("babojubot-files-"),
        "FILES_FOLLOW_FOLDER"
      );
      const target = path.join(root, "target.json");
      await owner.step("FILES_FOLLOW_WRITE", () =>
        writeFile(target, "content")
      );
      await owner.step("FILES_FOLLOW_LINK", () =>
        symlink(target, path.join(root, "link.json"))
      );
      expect(await opened(path.join(root, "link.json"))).toEqual({
        result: "not-regular",
        flags: [readOnly],
      });
    });

    it("calls a link whose target is missing not a regular file, not missing", async () => {
      const root = await owner.within(
        owner.make("babojubot-files-"),
        "FILES_FOLLOW_FOLDER"
      );
      await owner.step("FILES_FOLLOW_LINK", () =>
        symlink(path.join(root, "missing.json"), path.join(root, "link.json"))
      );
      expect(await opened(path.join(root, "link.json"))).toEqual({
        result: "not-regular",
        flags: [readOnly],
      });
    });
  }
);
