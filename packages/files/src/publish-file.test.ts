import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileLinks, loggedDiagnostics } from "@babojubot/process/test-support";
import {
  ownedSpy,
  sameAs,
  testFolders,
  needs,
} from "@babojubot/process/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { publishFile } from "./index.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 폴더를 만드는 단계. */
    PUBLISH_FOLDER: Record<string, never>;
    /** 시험 장면의 폴더를 만드는 단계. */
    PUBLISH_MKDIR: Record<string, never>;
    /** 시험 장면의 파일을 쓰는 단계. */
    PUBLISH_WRITE: Record<string, never>;
    /** 시험 장면의 링크를 만드는 단계. */
    PUBLISH_LINK: Record<string, never>;
    /** 파일을 게시하는 단계. */
    PUBLISH_FILE: Record<string, never>;
    /** 게시한 파일이나 폴더 목록을 읽는 단계. */
    PUBLISH_READ: Record<string, never>;
  }
}

const failing = vi.hoisted(() => ({
  /** 파일을 만든 뒤 실패한다(디스크가 찬 경우처럼). */
  writeAfterCreate: undefined as { in: string; error: Error } | undefined,
  rename: undefined as { in: string; error: Error } | undefined,
  rm: undefined as { in: string; error: Error; failedAt: string[] } | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const writeFile: typeof real.writeFile = async (file, data, options) => {
    const failure = failing.writeAfterCreate;
    if (failure && path.dirname(String(file)) === failure.in) {
      await real.writeFile(file, "", options);
      throw failure.error;
    }
    return real.writeFile(file, data, options);
  };
  const rename: typeof real.rename = async (...args) => {
    const failure = failing.rename;
    if (failure?.in === path.dirname(String(args[0]))) throw failure.error;
    return real.rename(...args);
  };
  const rm: typeof real.rm = async (...args) => {
    const failure = failing.rm;
    if (failure?.in === path.dirname(String(args[0]))) {
      failure.failedAt.push(String(args[0]));
      throw failure.error;
    }
    return real.rm(...args);
  };
  const patched = { writeFile, rename, rm };
  return { ...real, ...patched, default: { ...real, ...patched } };
});

const owner = testFolders({ tier: "quick" });
beforeEach(() => {
  owner.restore(() => {
    failing.writeAfterCreate = undefined;
    failing.rename = undefined;
    failing.rm = undefined;
  }, "the publish failure double reset");
});
const code = (value: string) =>
  Object.assign(new Error(`failed with ${value}`), { code: value });

describe("publishing a file in one step", () => {
  it("places the complete content and leaves no temporary file", async () => {
    const root = await owner.within(
      owner.make("babojubot-publish-"),
      "PUBLISH_FOLDER"
    );
    const file = path.join(root, "token");
    await owner.step("PUBLISH_FILE", () =>
      publishFile(file, "first", { mode: 0o600 })
    );
    await owner.step("PUBLISH_FILE", () =>
      publishFile(file, "second", { mode: 0o600 })
    );
    expect(await owner.step("PUBLISH_READ", () => readFile(file, "utf8"))).toBe(
      "second"
    );
    expect(await owner.step("PUBLISH_READ", () => readdir(root))).toEqual([
      "token",
    ]);
  });

  // Windows는 권한 없이 파일 링크를 만들 수 없다.
  it(
    "replaces a link at the place without following it",
    needs(fileLinks()),
    async () => {
      const root = await owner.within(
        owner.make("babojubot-publish-"),
        "PUBLISH_FOLDER"
      );
      await owner.step("PUBLISH_MKDIR", () =>
        mkdir(path.join(root, "elsewhere"))
      );
      const target = path.join(root, "elsewhere", "token");
      await owner.step("PUBLISH_WRITE", () => writeFile(target, "elsewhere"));
      await owner.step("PUBLISH_LINK", () =>
        symlink(target, path.join(root, "token"))
      );
      await owner.step("PUBLISH_FILE", () =>
        publishFile(path.join(root, "token"), "placed", { mode: 0o600 })
      );
      expect(
        await owner.step("PUBLISH_READ", () => readFile(target, "utf8"))
      ).toBe("elsewhere");
      expect(
        await owner.step("PUBLISH_READ", () =>
          readFile(path.join(root, "token"), "utf8")
        )
      ).toBe("placed");
      expect(
        (await owner.step("PUBLISH_READ", () => readdir(root))).sort()
      ).toEqual(["elsewhere", "token"]);
    }
  );

  it("removes the temporary file when the write fails after creating it, and throws that failure", async () => {
    const root = await owner.within(
      owner.make("babojubot-publish-"),
      "PUBLISH_FOLDER"
    );
    const full = code("ENOSPC");
    failing.writeAfterCreate = { in: root, error: full };
    const failed = await owner.rejection(
      owner.acquire(
        () => publishFile(path.join(root, "token"), "placed", { mode: 0o600 }),
        "ends by itself",
        "the publish"
      ),
      "PUBLISH_FILE"
    );
    expect(failed).toEqual(sameAs(full));
    expect(await owner.step("PUBLISH_READ", () => readdir(root))).toEqual([]);
  });

  it("throws the rename failure, not the removal failure, when both fail", async () => {
    const root = await owner.within(
      owner.make("babojubot-publish-"),
      "PUBLISH_FOLDER"
    );
    const warn = ownedSpy(owner, () =>
      vi.spyOn(console, "warn").mockImplementation(() => {})
    );
    const busy = code("EBUSY");
    failing.rename = { in: root, error: busy };
    const removal = { in: root, error: code("EIO"), failedAt: [] as string[] };
    failing.rm = removal;
    const failed = await owner.rejection(
      owner.acquire(
        () => publishFile(path.join(root, "token"), "placed", { mode: 0o600 }),
        "ends by itself",
        "the publish"
      ),
      "PUBLISH_FILE"
    );
    expect(failed).toEqual(sameAs(busy));
    const remaining = await owner.step("PUBLISH_READ", () => readdir(root));
    expect(removal.failedAt).toEqual(
      remaining.map((name) => path.join(root, name))
    );
    // 지우지 못한 것은 원인과 함께 남긴다.
    expect(loggedDiagnostics(warn.mock.calls)).toEqual([
      { event: "files.temporary-file-kept", cause: "EIO" },
    ]);
  });
});
