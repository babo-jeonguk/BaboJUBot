import { failureOf, testFolders } from "@babojubot/process/testing";
import { expect, it, vi } from "vitest";
import { FolderAccessFailure, inFolder } from "./index.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** /proc이 없는 컴퓨터의 시험 폴더를 만들기까지. */
    NO_PROC_FOLDER: Record<string, never>;
    /** /proc이 없는 컴퓨터에서 폴더 안으로 들어가 보기까지. */
    NO_PROC_REACH: Record<string, never>;
  }
}

// /proc을 붙이지 않은 Linux(일부 컨테이너)다. 폴더는 열리지만 그 handle을 거쳐 갈 길이 없다.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const missing = Object.assign(new Error("no /proc"), { code: "ENOENT" });
  return {
    ...actual,
    stat: (...args: Parameters<typeof actual.stat>) =>
      String(args[0]).startsWith("/proc/self/fd/")
        ? Promise.reject(missing)
        : actual.stat(...args),
  };
});

const owner = testFolders({ tier: "quick" });

it.runIf(process.platform === "linux")(
  "refuses to use a folder it cannot reach through its handle",
  async () => {
    const root = await owner.within(
      owner.make("babojubot-no-proc-"),
      "NO_PROC_FOLDER"
    );
    const reaching = owner.acquire(
      () => inFolder(root, [], (folder) => Promise.resolve(folder.at("a"))),
      "ends by itself",
      "reaching into the folder"
    );
    expect(await owner.rejection(reaching, "NO_PROC_REACH")).toEqual(
      failureOf(FolderAccessFailure, {
        code: "FOLDER_HANDLE_UNREACHABLE",
        cause: expect.objectContaining({ code: "ENOENT" }),
      })
    );
  }
);
