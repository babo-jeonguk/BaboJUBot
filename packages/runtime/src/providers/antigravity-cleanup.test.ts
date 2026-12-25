import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { ownedSpy, testFolders } from "@babojubot/process/testing";
import { loggedDiagnostics } from "@babojubot/process/test-support";
import { beforeEach, expect, it, vi } from "vitest";
import { cleanupAntigravityWorkspaces } from "./antigravity.ts";
import { ownerMark } from "./antigravity-config.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Antigravity 정리 시험의 폴더가 만들어지기까지. */
    AGY_CLEANUP_FOLDER: Record<string, never>;
    /** Antigravity 정리 시험의 파일 읽기·쓰기·목록 확인. */
    AGY_CLEANUP_FS: Record<string, never>;
    /** 맡긴 조직 설정 정리가 끝나기까지. */
    AGY_WORKSPACES_CLEAN: Record<string, never>;
  }
}

const helper = vi.hoisted(() => ({ clears: 0 }));
vi.mock("./antigravity-config.ts", async (original) => {
  const real = await original<typeof import("./antigravity-config.ts")>();
  return {
    ...real,
    clearOwnedConfig: async (cwd: string) => {
      helper.clears++;
      await real.clearOwnedConfig(cwd);
    },
  };
});

const folders = testFolders({ tier: "process" });
beforeEach(() => {
  folders.restore(() => {
    helper.clears = 0;
  }, "the antigravity cleanup double reset");
});
// 서버 시작 정리는 조직마다 별도 프로세스를 띄운다. 설정 폴더가 없는 조직까지 띄우면 조직 수만큼 시작이 느려진다.
it("checks at server start only the organizations that have a configuration folder", async () => {
  const root = await folders.within(
    folders.make("agy-cleanup-"),
    "AGY_CLEANUP_FOLDER"
  );
  const organizations = path.join(root, "organizations");
  await folders.step("AGY_CLEANUP_FS", async () => {
    for (const name of ["no-folder-1", "no-folder-2", "no-folder-3"])
      await mkdir(path.join(organizations, name, "shared"), {
        recursive: true,
      });
    await mkdir(path.join(organizations, "no-shared"), { recursive: true });
    const agents = path.join(organizations, "with-folder", "shared", ".agents");
    await mkdir(agents, { recursive: true });
    await writeFile(
      path.join(agents, "mcp_config.json"),
      JSON.stringify({ babojubotOwner: ownerMark })
    );
  });

  await folders.step("AGY_WORKSPACES_CLEAN", () =>
    cleanupAntigravityWorkspaces(root)
  );
  const agents = path.join(organizations, "with-folder", "shared", ".agents");

  expect(helper.clears).toBe(1);
  expect(await folders.step("AGY_CLEANUP_FS", () => readdir(agents))).toEqual(
    []
  );
});

it("stays quiet at server start when there is no organization folder", async () => {
  const warn = ownedSpy(folders, () =>
    vi.spyOn(console, "warn")
  ).mockImplementation(() => {});
  const root = await folders.within(
    folders.make("agy-cleanup-"),
    "AGY_CLEANUP_FOLDER"
  );

  await folders.step("AGY_WORKSPACES_CLEAN", () =>
    cleanupAntigravityWorkspaces(root)
  );

  expect(warn).not.toHaveBeenCalled();
  expect(helper.clears).toBe(0);
});

it("warns with the failure code and goes on when the organization folders cannot be listed", async () => {
  const warn = ownedSpy(folders, () =>
    vi.spyOn(console, "warn")
  ).mockImplementation(() => {});
  const root = await folders.within(
    folders.make("agy-cleanup-"),
    "AGY_CLEANUP_FOLDER"
  );
  // 목록을 읽을 수 없는 자리: 폴더 자리에 파일이 있다(ENOTDIR). 없음과 다른 오류다.
  await folders.step("AGY_CLEANUP_FS", () =>
    writeFile(path.join(root, "organizations"), "")
  );

  await folders.step("AGY_WORKSPACES_CLEAN", () =>
    cleanupAntigravityWorkspaces(root)
  );

  expect(loggedDiagnostics(warn.mock.calls)).toEqual([
    { event: "antigravity.organizations-unlisted", cause: "ENOTDIR" },
  ]);
  expect(helper.clears).toBe(0);
});
