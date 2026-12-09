import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { folderMakeMs } from "@babojubot/process/test-cleanup";
import { fileLinks } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { publishFile } from "./index.ts";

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

const folders = testFolders();
afterEach(() => {
  failing.writeAfterCreate = undefined;
  failing.rename = undefined;
  failing.rm = undefined;
  vi.restoreAllMocks();
});
const code = (value: string) =>
  Object.assign(new Error(`failed with ${value}`), { code: value });

describe("publishing a file in one step", () => {
  it("places the complete content and leaves no temporary file", async () => {
    const root = await folders.within(
      folders.make("babojubot-publish-"),
      folderMakeMs,
      "the publish folder was not made"
    );
    const file = path.join(root, "token");
    await publishFile(file, "first", { mode: 0o600 });
    await publishFile(file, "second", { mode: 0o600 });
    expect(await readFile(file, "utf8")).toBe("second");
    expect(await readdir(root)).toEqual(["token"]);
  });

  // Windows는 권한 없이 파일 링크를 만들 수 없다.
  it.skipIf(!fileLinks())(
    "replaces a link at the place without following it",
    async () => {
      const root = await folders.within(
        folders.make("babojubot-publish-"),
        folderMakeMs,
        "the publish folder was not made"
      );
      await mkdir(path.join(root, "elsewhere"));
      const target = path.join(root, "elsewhere", "token");
      await writeFile(target, "elsewhere");
      await symlink(target, path.join(root, "token"));
      await publishFile(path.join(root, "token"), "placed", { mode: 0o600 });
      expect(await readFile(target, "utf8")).toBe("elsewhere");
      expect(await readFile(path.join(root, "token"), "utf8")).toBe("placed");
    }
  );

  it("removes the temporary file when the write fails after creating it, and throws that failure", async () => {
    const root = await folders.within(
      folders.make("babojubot-publish-"),
      folderMakeMs,
      "the publish folder was not made"
    );
    const full = code("ENOSPC");
    failing.writeAfterCreate = { in: root, error: full };
    await expect(
      publishFile(path.join(root, "token"), "placed", { mode: 0o600 })
    ).rejects.toBe(full);
    expect(await readdir(root)).toEqual([]);
  });

  it("throws the rename failure, not the removal failure, when both fail", async () => {
    const root = await folders.within(
      folders.make("babojubot-publish-"),
      folderMakeMs,
      "the publish folder was not made"
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const busy = code("EBUSY");
    failing.rename = { in: root, error: busy };
    const removal = { in: root, error: code("EIO"), failedAt: [] as string[] };
    failing.rm = removal;
    await expect(
      publishFile(path.join(root, "token"), "placed", { mode: 0o600 })
    ).rejects.toBe(busy);
    const failedAt = [...new Set(removal.failedAt)];
    expect(failedAt.map((file) => path.dirname(file))).toEqual([root]);
    expect(await readdir(root)).toEqual(
      failedAt.map((file) => path.basename(file))
    );
    // 지우지 못한 것은 원인과 함께 남긴다.
    expect(loggedCodes(warn.mock.calls)).toEqual(["EIO"]);
  });
});

/**
 * 진단 로그 호출마다 그 줄과 줄 끝의 원인 코드(`… (CODE)`). 글은 사람이 읽는 안내라 시험은 코드와 줄에 든 값(경로 등)만 본다.
 * 호출의 인자가 줄 하나가 아니거나(오류 객체를 함께 넘김 등) 줄 끝이 원인 코드가 아니면 던진다.
 */
function loggedCauses(
  calls: readonly (readonly unknown[])[]
): { line: string; code: string }[] {
  return calls.map((call) => {
    const [line, ...rest] = call;
    if (typeof line !== "string" || rest.length > 0)
      throw new Error(
        `a log call did not pass one line: ${call.map(String).join(", ")}`
      );
    const code = /\(([^()\s]+)\)$/.exec(line)?.[1];
    if (code === undefined)
      throw new Error(`a logged line does not end with a cause code: ${line}`);
    return { line, code };
  });
}

/** 진단 로그 호출마다의 원인 코드(`loggedCauses`). */
const loggedCodes = (calls: readonly (readonly unknown[])[]) =>
  loggedCauses(calls).map(({ code }) => code);
