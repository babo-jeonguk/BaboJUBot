import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { folderMakeMs } from "@babojubot/process/test-cleanup";
import { testFolders } from "@babojubot/process/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmFailed, removeConfirmed } from "./remove-confirmed.ts";

// 링크를 만들 수 없는 디스크를 흉내 낸다.
type LinkFault = { at: string; code: string; failedAt: string[] };
const disk = vi.hoisted(() => ({
  linkFails: undefined as LinkFault | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const link: typeof real.link = async (existing, target) => {
    const fault = disk.linkFails;
    if (fault?.at === String(target)) {
      fault.failedAt.push(String(target));
      throw Object.assign(new Error("cannot link"), { code: fault.code });
    }
    return real.link(existing, target);
  };
  return { ...real, link, default: { ...real, link } };
});
afterEach(() => {
  disk.linkFails = undefined;
});

const folders = testFolders();

describe("removing a file in a place others can change, only the one confirmed", () => {
  it("removes the file when the confirmation of the moved file says so", async () => {
    const root = await folders.within(
      folders.make("babojubot-remove-"),
      folderMakeMs,
      "the remove folder was not made"
    );
    const file = path.join(root, "config.json");
    await writeFile(file, "ours");
    const seen: string[] = [];
    const result = await removeConfirmed(file, async (moved) => {
      seen.push(await readFile(moved, "utf8"));
      expect(path.dirname(moved)).toBe(root);
      expect(moved).not.toBe(file);
      return true;
    });
    expect(result).toBe("removed");
    expect(seen).toEqual(["ours"]);
    expect(await readdir(root)).toEqual([]);
  });

  it("answers missing when nothing is at the name", async () => {
    const root = await folders.within(
      folders.make("babojubot-remove-"),
      folderMakeMs,
      "the remove folder was not made"
    );
    let asked = false;
    const result = await removeConfirmed(
      path.join(root, "config.json"),
      async () => {
        asked = true;
        return true;
      }
    );
    expect(result).toBe("missing");
    expect(asked).toBe(false);
  });

  it("puts a file it does not confirm back under its name, leaving nothing else behind", async () => {
    const root = await folders.within(
      folders.make("babojubot-remove-"),
      folderMakeMs,
      "the remove folder was not made"
    );
    const file = path.join(root, "config.json");
    await writeFile(file, "someone else's");
    const result = await removeConfirmed(file, async () => false);
    expect(result).toBe("restored");
    expect(await readFile(file, "utf8")).toBe("someone else's");
    expect(await readdir(root)).toEqual(["config.json"]);
  });

  const takeName = async (root: string, file: string) => {
    await writeFile(path.join(root, "saving"), "second save");
    await rename(path.join(root, "saving"), file);
  };
  const kept =
    /^\.config\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.removing$/;
  const failure = Object.assign(new Error("could not read"), { code: "EIO" });
  const confirmFailure = async (attempt: Promise<unknown>) => {
    const failed = await attempt.then(
      (result) => {
        throw new Error(
          `expected a confirm failure, but it fulfilled with ${JSON.stringify(result)}`
        );
      },
      (error: unknown) => error
    );
    if (!(failed instanceof ConfirmFailed))
      throw new Error(`expected a confirm failure, got ${String(failed)}`);
    return failed;
  };
  it.each([
    ["another file took the name", undefined, true],
    ["the disk cannot link (EPERM)", "EPERM", false],
    ["the disk cannot link (ENOTSUP)", "ENOTSUP", false],
    ["the disk cannot link (EOPNOTSUPP)", "EOPNOTSUPP", false],
  ] as const)(
    "keeps a file it does not confirm under its moved name and names it when %s",
    async (_case, linkFails, taken) => {
      const root = await folders.within(
        folders.make("babojubot-remove-"),
        folderMakeMs,
        "the remove folder was not made"
      );
      const file = path.join(root, "config.json");
      await writeFile(file, "first save");
      const fault: LinkFault | undefined = linkFails
        ? { at: file, code: linkFails, failedAt: [] }
        : undefined;
      disk.linkFails = fault;
      const result = await removeConfirmed(file, async () => {
        if (taken) await takeName(root, file);
        return false;
      });
      if (typeof result !== "object")
        throw new Error(`expected the moved file to be kept, got ${result}`);
      expect(result).toEqual({ keptAs: expect.stringMatching(kept) });
      expect(await readFile(path.join(root, result.keptAs), "utf8")).toBe(
        "first save"
      );
      expect((await readdir(root)).sort()).toEqual(
        (taken ? ["config.json", result.keptAs] : [result.keptAs]).sort()
      );
      expect(fault?.failedAt).toEqual(linkFails ? [file] : undefined);
    }
  );

  it.each([
    ["another file took the name", undefined, true],
    ["the disk cannot link (EPERM)", "EPERM", false],
  ] as const)(
    "throws the confirmation's failure together with the moved name it kept when %s",
    async (_case, linkFails, taken) => {
      const root = await folders.within(
        folders.make("babojubot-remove-"),
        folderMakeMs,
        "the remove folder was not made"
      );
      const file = path.join(root, "config.json");
      await writeFile(file, "first save");
      const fault: LinkFault | undefined = linkFails
        ? { at: file, code: linkFails, failedAt: [] }
        : undefined;
      disk.linkFails = fault;
      const failed = await confirmFailure(
        removeConfirmed(file, async () => {
          if (taken) await takeName(root, file);
          throw failure;
        })
      );
      expect(failed.cause).toBe(failure);
      expect(failed.kept).toEqual({ keptAs: expect.stringMatching(kept) });
      if (typeof failed.kept !== "object")
        throw new Error("expected the moved file to be kept");
      expect(await readFile(path.join(root, failed.kept.keptAs), "utf8")).toBe(
        "first save"
      );
      expect(fault?.failedAt).toEqual(linkFails ? [file] : undefined);
    }
  );

  it("puts the file back and throws when the confirmation fails", async () => {
    const root = await folders.within(
      folders.make("babojubot-remove-"),
      folderMakeMs,
      "the remove folder was not made"
    );
    const file = path.join(root, "config.json");
    await writeFile(file, "unknown");
    const failed = await confirmFailure(
      removeConfirmed(file, async () => {
        throw failure;
      })
    );
    expect(failed.cause).toBe(failure);
    expect(failed.kept).toBe("restored");
    expect(await readFile(file, "utf8")).toBe("unknown");
    expect(await readdir(root)).toEqual(["config.json"]);
  });
});
