import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { childCommandMs, folderMakeMs } from "@babojubot/process/test-cleanup";
import { outerMarginMs } from "@babojubot/process/test-support";
import { hasErrorCode } from "@babojubot/contracts";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { FolderStepRefused, inFolder, openRegularFile } from "./index.ts";

const folders = testFolders();
/** 폴더 만들기와 같은 로컬 파일 시스템 한 단계다. */
const fileOpenMs = folderMakeMs;
const windows = process.platform === "win32";

async function placed(parts: string[], name: string, content: string) {
  const root = await folders.within(
    folders.make("babojubot-folder-"),
    folderMakeMs,
    "the test folder was not made"
  );
  await mkdir(path.join(root, ...parts), { recursive: true });
  await writeFile(path.join(root, ...parts, name), content);
  return root;
}

async function openedIn(root: string, parts: string[], name: string) {
  return inFolder(root, parts, async (folder) => {
    const result = await folders.within(
      folders.acquire(
        () => openRegularFile(folder.at(name)),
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
  });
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
    const root = await folders.within(
      folders.make("babojubot-folder-"),
      folderMakeMs,
      "the test folder was not made"
    );
    let used = false;
    expect(
      await inFolder(root, ["data", "store"], async () => {
        used = true;
      })
    ).toEqual({ state: "absent" });
    expect(used).toBe(false);
    expect(
      await inFolder(path.join(root, "missing"), [], async () => undefined)
    ).toEqual({ state: "absent" });
  });

  it("calls a file in place of a folder unverifiable, not absent", async () => {
    const root = await folders.within(
      folders.make("babojubot-folder-"),
      folderMakeMs,
      "the test folder was not made"
    );
    await writeFile(path.join(root, "data"), "a file");
    expect(await inFolder(root, ["data"], async () => undefined)).toEqual({
      state: "unverifiable",
      found: "not_folder",
    });
  });

  it("makes the missing folders on the way when asked to", async () => {
    const root = await folders.within(
      folders.make("babojubot-folder-"),
      folderMakeMs,
      "the test folder was not made"
    );
    const reached = await inFolder(
      root,
      ["login", "nested"],
      async (folder) => {
        await writeFile(folder.at("token"), "placed", { flag: "wx" });
      },
      { create: true }
    );
    expect(reached).toEqual({ state: "reached", value: undefined });
    expect(
      await readFile(path.join(root, "login", "nested", "token"), "utf8")
    ).toBe("placed");
  });

  it("refuses a step that is not one name", async () => {
    const root = await folders.within(
      folders.make("babojubot-folder-"),
      folderMakeMs,
      "the test folder was not made"
    );
    for (const step of ["", ".", "..", path.join("a", "b"), "a/b"])
      expect(
        await stepRefusal(inFolder(root, [step], async () => undefined)),
        JSON.stringify(step)
      ).toEqual({ step });
    expect(
      await stepRefusal(inFolder(root, [], async (folder) => folder.at("..")))
    ).toEqual({ step: ".." });
  });

  // Windows의 폴더 링크(junction)는 권한 없이 만들 수 있어 모든 시스템에서 본다.
  // 다른 시스템은 `"junction"`을 무시한다. junction의 대상은 절대 경로여야 한다.
  it("calls a link in place of a folder unverifiable without following it", async () => {
    const root = await placed(["elsewhere"], "file.db", "elsewhere");
    await symlink(
      path.join(root, "elsewhere"),
      path.join(root, "data"),
      "junction"
    );
    expect(await openedIn(root, ["data"], "file.db")).toEqual({
      state: "unverifiable",
      found: "link",
    });
  });

  // Windows에는 FIFO가 없고 파일 링크는 권한이 있어야 만든다(아래 두 시험).
  it.skipIf(windows)(
    "calls a FIFO in place of a folder unverifiable without waiting",
    { timeout: folderMakeMs + childCommandMs + outerMarginMs },
    async () => {
      const root = await folders.within(
        folders.make("babojubot-folder-"),
        folderMakeMs,
        "the test folder was not made"
      );
      execFileSync("mkfifo", [path.join(root, "data")], {
        timeout: childCommandMs,
        killSignal: "SIGKILL",
      });
      expect(await inFolder(root, ["data"], async () => undefined)).toEqual({
        state: "unverifiable",
        found: "not_folder",
      });
    }
  );

  it.skipIf(windows)(
    "does not open a link or a FIFO as the name inside the folder",
    { timeout: folderMakeMs + childCommandMs + 2 * fileOpenMs + outerMarginMs },
    async () => {
      const root = await placed(["data"], "target.db", "target");
      await symlink(
        path.join(root, "data", "target.db"),
        path.join(root, "data", "link.db")
      );
      const fifo = path.join(root, "data", "fifo.db");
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
      expect(await openedIn(root, ["data"], "link.db")).toEqual({
        state: "reached",
        value: "not-regular",
      });
      expect(await openedIn(root, ["data"], "fifo.db")).toEqual({
        state: "reached",
        value: "not-regular",
      });
    }
  );

  // handle을 거쳐 여는 것은 Linux뿐이다. 다른 시스템은 격리 실행이 없어 경로로 확인한다.
  it.skipIf(process.platform !== "linux")(
    "keeps the folder it reached when the path is swapped for a link right after",
    async () => {
      const root = await placed(["data"], "file.db", "reached");
      await mkdir(path.join(root, "other"));
      await writeFile(path.join(root, "other", "file.db"), "other");
      expect(
        await inFolder(root, ["data"], async (folder) => {
          await rename(path.join(root, "data"), path.join(root, "moved"));
          await symlink(path.join(root, "other"), path.join(root, "data"));
          return readFile(folder.at("file.db"), "utf8");
        })
      ).toEqual({ state: "reached", value: "reached" });
    }
  );
});

/** 한 이름이 아니라서 거절된 단계. 일이 성공하거나 다른 실패면 던진다. */
async function stepRefusal(work: PromiseLike<unknown>) {
  try {
    await work;
  } catch (failure) {
    if (failure instanceof FolderStepRefused) return { step: failure.step };
    throw failure;
  }
  throw new Error("the work did not fail");
}
