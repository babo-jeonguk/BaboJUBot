import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { failureOf, sameAs, testFolders } from "@babojubot/process/testing";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmFailed, removeConfirmed } from "./remove-confirmed.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 폴더를 만드는 단계. */
    REMOVE_FOLDER: Record<string, never>;
    /** 시험 장면의 파일을 쓰는 단계. */
    REMOVE_WRITE: Record<string, never>;
    /** 시험 장면의 파일을 읽는 단계. */
    REMOVE_READ: Record<string, never>;
    /** 시험 폴더의 목록을 읽는 단계. */
    REMOVE_LIST: Record<string, never>;
    /** 확인하고 지우는 단계. */
    REMOVE_CONFIRMED: Record<string, never>;
    /** 확인하고 지우다 거절되는 단계. */
    REMOVE_CONFIRMED_REFUSED: Record<string, never>;
    /** 확인 콜백이 옮긴 파일을 읽는 단계. */
    REMOVE_CALLBACK_READ: Record<string, never>;
    /** 확인 콜백이 이름을 차지하는 단계. */
    REMOVE_CALLBACK_TAKE: Record<string, never>;
  }
}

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

const owner = testFolders({ tier: "quick" });
beforeEach(() => {
  owner.restore(() => {
    disk.linkFails = undefined;
  }, "the remove confirmed double reset");
});

describe("removing a file in a place others can change, only the one confirmed", () => {
  it("removes the file when the confirmation of the moved file says so", async () => {
    const root = await owner.within(
      owner.make("babojubot-remove-"),
      "REMOVE_FOLDER"
    );
    const file = path.join(root, "config.json");
    await owner.step("REMOVE_WRITE", () => writeFile(file, "ours"));
    const seen: string[] = [];
    const result = await owner.step("REMOVE_CONFIRMED", () =>
      removeConfirmed(file, async (moved) => {
        seen.push(
          await owner.step("REMOVE_CALLBACK_READ", () =>
            readFile(moved, "utf8")
          )
        );
        expect(path.dirname(moved)).toBe(root);
        expect(moved).not.toBe(file);
        return true;
      })
    );
    expect(result).toBe("removed");
    expect(seen).toEqual(["ours"]);
    expect(await owner.step("REMOVE_LIST", () => readdir(root))).toEqual([]);
  });

  it("answers missing when nothing is at the name", async () => {
    const root = await owner.within(
      owner.make("babojubot-remove-"),
      "REMOVE_FOLDER"
    );
    let asked = false;
    const result = await owner.step("REMOVE_CONFIRMED", () =>
      removeConfirmed(path.join(root, "config.json"), async () => {
        asked = true;
        return true;
      })
    );
    expect(result).toBe("missing");
    expect(asked).toBe(false);
  });

  it("puts a file it does not confirm back under its name, leaving nothing else behind", async () => {
    const root = await owner.within(
      owner.make("babojubot-remove-"),
      "REMOVE_FOLDER"
    );
    const file = path.join(root, "config.json");
    await owner.step("REMOVE_WRITE", () => writeFile(file, "someone else's"));
    const result = await owner.step("REMOVE_CONFIRMED", () =>
      removeConfirmed(file, async () => false)
    );
    expect(result).toBe("restored");
    expect(await owner.step("REMOVE_READ", () => readFile(file, "utf8"))).toBe(
      "someone else's"
    );
    expect(await owner.step("REMOVE_LIST", () => readdir(root))).toEqual([
      "config.json",
    ]);
  });

  const takeName = async (root: string, file: string) => {
    await owner.step("REMOVE_CALLBACK_TAKE", () =>
      writeFile(path.join(root, "saving"), "second save")
    );
    await owner.step("REMOVE_CALLBACK_TAKE", () =>
      rename(path.join(root, "saving"), file)
    );
  };
  const keptForm =
    /^\.config\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.removing$/;
  const failure = Object.assign(new Error("could not read"), { code: "EIO" });
  const confirmFailure = async (work: () => Promise<unknown>) => {
    const failed = await owner.rejection(
      owner.acquire(work, "ends by itself", "the confirmed removal"),
      "REMOVE_CONFIRMED_REFUSED"
    );
    assert(failed instanceof ConfirmFailed);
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
      const root = await owner.within(
        owner.make("babojubot-remove-"),
        "REMOVE_FOLDER"
      );
      const file = path.join(root, "config.json");
      await owner.step("REMOVE_WRITE", () => writeFile(file, "first save"));
      const fault: LinkFault | undefined = linkFails
        ? { at: file, code: linkFails, failedAt: [] }
        : undefined;
      disk.linkFails = fault;
      let movedName = "";
      const result = await owner.step("REMOVE_CONFIRMED", () =>
        removeConfirmed(file, async (moved) => {
          movedName = path.basename(moved);
          if (taken) await takeName(root, file);
          return false;
        })
      );
      if (typeof result !== "object")
        throw new Error(`expected the moved file to be kept, got ${result}`);
      expect(keptForm.test(movedName)).toBe(true);
      expect(result).toEqual({ keptAs: movedName });
      expect(
        await owner.step("REMOVE_READ", () =>
          readFile(path.join(root, movedName), "utf8")
        )
      ).toBe("first save");
      expect(
        (await owner.step("REMOVE_LIST", () => readdir(root))).sort()
      ).toEqual((taken ? ["config.json", movedName] : [movedName]).sort());
      expect(fault?.failedAt).toEqual(linkFails ? [file] : undefined);
    }
  );

  it.each([
    ["another file took the name", undefined, true],
    ["the disk cannot link (EPERM)", "EPERM", false],
  ] as const)(
    "throws the confirmation's failure together with the moved name it kept when %s",
    async (_case, linkFails, taken) => {
      const root = await owner.within(
        owner.make("babojubot-remove-"),
        "REMOVE_FOLDER"
      );
      const file = path.join(root, "config.json");
      await owner.step("REMOVE_WRITE", () => writeFile(file, "first save"));
      const fault: LinkFault | undefined = linkFails
        ? { at: file, code: linkFails, failedAt: [] }
        : undefined;
      disk.linkFails = fault;
      let movedName = "";
      const failed = await confirmFailure(() =>
        removeConfirmed(file, async (moved) => {
          movedName = path.basename(moved);
          if (taken) await takeName(root, file);
          throw failure;
        })
      );
      expect(keptForm.test(movedName)).toBe(true);
      expect(failed).toEqual(
        failureOf(ConfirmFailed, {
          code: "EIO",
          kept: { keptAs: movedName },
          cause: sameAs(failure),
        })
      );
      expect(
        await owner.step("REMOVE_READ", () =>
          readFile(path.join(root, movedName), "utf8")
        )
      ).toBe("first save");
      expect(
        (await owner.step("REMOVE_LIST", () => readdir(root))).sort()
      ).toEqual((taken ? ["config.json", movedName] : [movedName]).sort());
      expect(fault?.failedAt).toEqual(linkFails ? [file] : undefined);
    }
  );

  it("puts the file back and throws when the confirmation fails", async () => {
    const root = await owner.within(
      owner.make("babojubot-remove-"),
      "REMOVE_FOLDER"
    );
    const file = path.join(root, "config.json");
    await owner.step("REMOVE_WRITE", () => writeFile(file, "unknown"));
    const failed = await confirmFailure(() =>
      removeConfirmed(file, async () => {
        throw failure;
      })
    );
    expect(failed).toEqual(
      failureOf(ConfirmFailed, {
        code: "EIO",
        kept: "restored",
        cause: sameAs(failure),
      })
    );
    expect(await owner.step("REMOVE_READ", () => readFile(file, "utf8"))).toBe(
      "unknown"
    );
    expect(await owner.step("REMOVE_LIST", () => readdir(root))).toEqual([
      "config.json",
    ]);
  });
});
