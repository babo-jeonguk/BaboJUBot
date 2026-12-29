import { readlinkSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { callArming } from "@babojubot/process/call-arming";
import {
  failureOf,
  sameAs,
  testFolders,
  needs,
} from "@babojubot/process/testing";
import { assert, describe, expect, it, vi } from "vitest";
import { FolderAccessFailure, FolderStepRefused, inFolder } from "./index.ts";
import { folderOpening } from "./fifo-test-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 폴더를 만드는 단계. */
    FOLDER_FOLDER: Record<string, never>;
    /** 시험 장면의 폴더를 만드는 단계. */
    FOLDER_MKDIR: Record<string, never>;
    /** 시험 장면의 파일을 쓰는 단계. */
    FOLDER_WRITE: Record<string, never>;
    /** 시험 장면의 링크를 만드는 단계. */
    FOLDER_LINK: Record<string, never>;
    /** 시험 장면의 이름을 바꾸는 단계. */
    FOLDER_RENAME: Record<string, never>;
    /** 폴더 안의 이름까지 가 보는 단계. */
    FOLDER_REACH: Record<string, never>;
    /** 폴더 안의 파일을 읽는 단계. */
    FOLDER_READ: Record<string, never>;
    /** 연 파일 handle을 여는 단계. */
    FOLDER_FILE_OPEN: Record<string, never>;
    /** 연 파일 handle을 닫는 단계. */
    FOLDER_FILE_CLOSE: Record<string, never>;
    /** 연 파일 handle을 읽는 단계. */
    FOLDER_FILE_READ: Record<string, never>;
  }
}

/** 무장한 호출에서 `root`를 연 handle의 길만 없애고, 막은 handle이 가리킨 폴더를 `refused`에 남긴다. */
const withoutProc = callArming<{
  root: string;
  refused: string[];
  error: Error;
}>();
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const stat = new Proxy(real.stat, {
    apply(target, receiver, args: unknown[]): unknown {
      const armed = withoutProc.current();
      const at = String(args[0]);
      const held =
        armed && at.startsWith("/proc/self/fd/") ? readlinkSync(at) : undefined;
      if (!armed || held !== armed.root)
        return Reflect.apply(target, receiver, args);
      armed.refused.push(held);
      return Promise.reject(armed.error);
    },
  });
  return { ...real, stat, default: { ...real, stat } };
});

const owner = testFolders({ tier: "quick" });
const { openedIn } = folderOpening(owner, {
  reach: "FOLDER_REACH",
  open: "FOLDER_FILE_OPEN",
  close: "FOLDER_FILE_CLOSE",
  read: "FOLDER_FILE_READ",
});

async function placed(parts: string[], name: string, content: string) {
  const root = await owner.within(
    owner.make("babojubot-folder-"),
    "FOLDER_FOLDER"
  );
  await owner.step("FOLDER_MKDIR", () =>
    mkdir(path.join(root, ...parts), { recursive: true })
  );
  await owner.step("FOLDER_WRITE", () =>
    writeFile(path.join(root, ...parts, name), content)
  );
  return root;
}

describe("reaching a name inside folders others can change", () => {
  it("reaches a nested folder and opens a file in it", async () => {
    const root = await placed(["data", "store"], "file.db", "content");
    expect(await openedIn(root, ["data", "store"], "file.db")).toEqual({
      state: "reached",
      value: "content",
    });
  });

  it("calls a missing folder on the way absent without using it", async () => {
    const root = await owner.within(
      owner.make("babojubot-folder-"),
      "FOLDER_FOLDER"
    );
    let used = false;
    expect(
      await owner.step("FOLDER_REACH", () =>
        inFolder(root, ["data", "store"], async () => {
          used = true;
        })
      )
    ).toEqual({ state: "absent" });
    expect(used).toBe(false);
    let missingUsed = false;
    expect(
      await owner.step("FOLDER_REACH", () =>
        inFolder(path.join(root, "missing"), [], async () => {
          missingUsed = true;
        })
      )
    ).toEqual({ state: "absent" });
    expect(missingUsed).toBe(false);
  });

  it("calls a file in place of a folder unverifiable, not absent", async () => {
    const root = await owner.within(
      owner.make("babojubot-folder-"),
      "FOLDER_FOLDER"
    );
    await owner.step("FOLDER_WRITE", () =>
      writeFile(path.join(root, "data"), "a file")
    );
    let used = false;
    expect(
      await owner.step("FOLDER_REACH", () =>
        inFolder(root, ["data"], async () => {
          used = true;
        })
      )
    ).toEqual({
      state: "unverifiable",
      found: "not_folder",
    });
    expect(used).toBe(false);
  });

  it("makes the missing folders on the way when asked to", async () => {
    const root = await owner.within(
      owner.make("babojubot-folder-"),
      "FOLDER_FOLDER"
    );
    const reached = await owner.step("FOLDER_REACH", () =>
      inFolder(
        root,
        ["login", "nested"],
        async (folder) => {
          await owner.step("FOLDER_WRITE", () =>
            writeFile(folder.at("token"), "placed", { flag: "wx" })
          );
        },
        { create: true }
      )
    );
    expect(reached).toEqual({ state: "reached", value: undefined });
    expect(
      await owner.step("FOLDER_READ", () =>
        readFile(path.join(root, "login", "nested", "token"), "utf8")
      )
    ).toBe("placed");
  });

  it("refuses a step that is not one name", async () => {
    const root = await owner.within(
      owner.make("babojubot-folder-"),
      "FOLDER_FOLDER"
    );
    for (const step of ["", ".", "..", path.join("a", "b"), "a/b"]) {
      let used = false;
      expect(
        await stepRefusal(() =>
          inFolder(root, [step], async () => {
            used = true;
          })
        ),
        JSON.stringify(step)
      ).toEqual(failureOf(FolderStepRefused, { step }));
      expect(used).toBe(false);
    }
    expect(
      await stepRefusal(() =>
        inFolder(root, [], async (folder) => folder.at(".."))
      )
    ).toEqual(failureOf(FolderStepRefused, { step: ".." }));
  });

  // Windows의 폴더 링크(junction)는 권한 없이 만들 수 있어 모든 시스템에서 본다.
  // 다른 시스템은 `"junction"`을 무시한다. junction의 대상은 절대 경로여야 한다.
  it("calls a link in place of a folder unverifiable without following it", async () => {
    const root = await placed(["elsewhere"], "file.db", "elsewhere");
    await owner.step("FOLDER_LINK", () =>
      symlink(path.join(root, "elsewhere"), path.join(root, "data"), "junction")
    );
    let used = false;
    expect(
      await owner.step("FOLDER_REACH", () =>
        inFolder(root, ["data"], async () => {
          used = true;
        })
      )
    ).toEqual({
      state: "unverifiable",
      found: "link",
    });
    expect(used).toBe(false);
  });

  // handle을 거쳐 여는 것은 Linux뿐이다. 다른 시스템은 격리 실행이 없어 경로로 확인한다.
  it(
    "keeps the folder it reached when the path is swapped for a link right after",
    needs("procfs"),
    async () => {
      const root = await placed(["data"], "file.db", "reached");
      await owner.step("FOLDER_MKDIR", () => mkdir(path.join(root, "other")));
      await owner.step("FOLDER_WRITE", () =>
        writeFile(path.join(root, "other", "file.db"), "other")
      );
      expect(
        await owner.step("FOLDER_REACH", () =>
          inFolder(root, ["data"], async (folder) => {
            await owner.step("FOLDER_RENAME", () =>
              rename(path.join(root, "data"), path.join(root, "moved"))
            );
            await owner.step("FOLDER_LINK", () =>
              symlink(path.join(root, "other"), path.join(root, "data"))
            );
            return await owner.step("FOLDER_READ", () =>
              readFile(folder.at("file.db"), "utf8")
            );
          })
        )
      ).toEqual({ state: "reached", value: "reached" });
    }
  );
});

// /proc을 붙이지 않은 Linux(일부 컨테이너)다. 폴더는 열리지만 그 handle을 거쳐 갈 길이 없다.
it(
  "refuses to use a folder it cannot reach through its handle",
  needs("procfs"),
  async () => {
    const root = realpathSync(
      await owner.within(owner.make("babojubot-folder-"), "FOLDER_FOLDER")
    );
    const armed = {
      root,
      refused: [] as string[],
      error: Object.assign(new Error("no /proc"), { code: "ENOENT" }),
    };
    const reaching = owner.acquire(
      () =>
        withoutProc.run(
          armed,
          () => inFolder(root, [], (folder) => Promise.resolve(folder.at("a"))),
          owner
        ),
      "ends by itself",
      "reaching into the folder"
    );
    expect(await owner.rejection(reaching, "FOLDER_REACH")).toEqual(
      failureOf(FolderAccessFailure, {
        code: "FOLDER_HANDLE_UNREACHABLE",
        cause: sameAs(armed.error),
      })
    );
    expect(armed.refused).toEqual([root]);
  }
);

it("takes only folder stages for its folder entrance", () => {
  expect(() =>
    folderOpening(owner, {
      reach: "FOLDER_REACH",
      // @ts-expect-error -- 폴더 입구에는 폴더 단계만 준다.
      open: "REGULAR_FILE_OPEN",
      close: "FOLDER_FILE_CLOSE",
      read: "FOLDER_FILE_READ",
    })
  ).not.toThrow();
});

/** 한 이름이 아니라서 거절된 단계. 일이 성공하거나 다른 실패면 던진다. */
async function stepRefusal(work: () => Promise<unknown>) {
  const failed = await owner.rejection(
    owner.acquire(work, "ends by itself", "the folder step"),
    "FOLDER_REACH"
  );
  assert(failed instanceof FolderStepRefused);
  return failed;
}
