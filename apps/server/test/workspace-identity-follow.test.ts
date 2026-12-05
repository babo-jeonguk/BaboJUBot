import { mkdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import {
  acquireTestDatabase,
  insertLegacyOrganization,
} from "@babojubot/db/testing";
import { describe, expect, it, vi } from "vitest";
import { Workspaces } from "../src/workspace.ts";
import { testFolders } from "@babojubot/process/testing";
import { workspaceFolderMs, workspacePreparationMs } from "./support.ts";

// Windows에는 `O_NOFOLLOW`·`O_NONBLOCK`이 없어 표식을 열 때 링크를 따라가고, 연 뒤 경로 항목이 연 파일인지 대조한다(#242).
// 서버 시험은 Linux CI에서만 도므로 두 값을 지운 node:fs로 그 길을 돌린다. 링크를 따라가는 열기는 대상이 없는 링크에서도
// ENOENT로 실패하므로, 열기 오류만으로는 정말 없는 표식과 표식 자리에 놓인 링크를 가르지 못한다.
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const constants = {
    ...real.constants,
    O_NOFOLLOW: undefined,
    O_NONBLOCK: undefined,
  };
  return { ...real, constants, default: { ...real, constants } };
});
/**
 * 이 경로(`at`, 그 시험의 표식)를 여는 열기의 flags를 `flags`에 남긴다. 시험이 두 값 없이 열었는지(위 대역이 그 열기에서 실제로
 * Windows 길을 만들었는지) 본다. 고르기와 기록은 그 시험이 만든 객체로 하고, 대역은 불린 순간 잡는다.
 */
const opens = vi.hoisted(() => ({
  watched: undefined as { at: string; flags: unknown[] } | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const open = (...args: Parameters<typeof real.open>) => {
    const watched = opens.watched;
    if (watched && String(args[0]) === watched.at) watched.flags.push(args[1]);
    return real.open(...args);
  };
  return { ...real, open, default: { ...real, open } };
});

/**
 * 시험이 얻는 것(DB, 조직 폴더, 그 폴더를 준비하는 제품 호출)의 소유자. 정리 사슬 하나가 진행 중인 준비의 끝을 확인한 뒤 열기 기록을
 * 끄고 DB를 닫고, 모두 확인했을 때만 폴더를 지운다.
 */
const owner = testFolders();

const markOf = (organizationId: string) =>
  JSON.stringify({ version: 1, organizationId });

/** 표식을 둘 조직 폴더가 있는, 아직 표식 기록이 없는 조직 하나. */
async function organization() {
  // DB와 폴더는 소유자에 등록한 뒤 만든다(닫힌 정리면 만들지 않고 던진다).
  const database = await acquireTestDatabase(owner);
  const root = await owner.within(
    owner.make("identity-follow-"),
    workspaceFolderMs,
    "the workspace folder was not made"
  );
  const org = await insertLegacyOrganization(
    database.db,
    "링크를 따라가는 열기"
  );
  const folder = path.join(root, "organizations", org.id);
  await mkdir(folder, { recursive: true });
  const marker = path.join(folder, "workspace-identity.json");
  const opened = { at: marker, flags: [] as unknown[] };
  // 열기 기록은 그것을 쓰는 준비가 끝난 것을 확인한 뒤에 끈다(끄기를 준비보다 먼저 맡긴다).
  owner.own(async () => {
    opens.watched = undefined;
  }, "turning the open record off");
  opens.watched = opened;
  // 조직 폴더 준비 하나를 소유자에 등록한 뒤 시작한다(스스로 끝나는 획득, 정리가 그 끝을 확인한다).
  const preparing = () =>
    owner.acquire(
      () => new Workspaces(root, database.db).ensure(org.id),
      "ends by itself",
      "preparing the organization folder"
    );
  return {
    id: org.id,
    root,
    marker,
    /** 서버가 이 표식을 연 열기의 flags(겹친 것은 하나로). */
    openFlags: () => [...new Set(opened.flags)],
    // 준비는 소유자에 등록한 뒤 시작하고 소유자의 `within`으로 상한 안에서 기다린다. 시한으로 기다림이 끝나도 정리가 그 준비의 끝을
    // 확인한 뒤 DB를 닫고 폴더를 지운다. 준비가 거절하면 정리가 그 원인으로 실패한다.
    ensure: () =>
      owner.within(
        preparing(),
        workspacePreparationMs,
        "preparing the organization folder did not finish"
      ),
    // 시험이 기대한 준비의 거절을 소유자의 `rejection`으로 받아 그 이유를 돌려준다(받은 거절은 정리가 다시 알리지 않는다).
    refusal: () =>
      owner.rejection(
        preparing(),
        workspacePreparationMs,
        "preparing the organization folder did not fail"
      ),
  };
}

// 위 대역이 서버의 표식 열기에서 실제로 났다는 단언: 열기의 flags가 읽기 전용 하나뿐이다(`O_NOFOLLOW`·`O_NONBLOCK`이 붙지 않았다).
const readOnly = constants.O_RDONLY;

// 실제 Windows에서는 링크를 만들려면 관리자 권한이나 개발자 모드가 필요하다. 서버 시험은 Windows CI에서 돌지 않는다.
describe.skipIf(process.platform === "win32")(
  "judging the folder mark when opening follows links, as on Windows",
  () => {
    it("accepts its own mark", async () => {
      const org = await organization();
      await writeFile(org.marker, markOf(org.id));
      await expect(org.ensure()).resolves.toBeDefined();
      expect(org.openFlags()).toEqual([readOnly]);
    });

    it("refuses a link in the mark's place, even to this organization's mark", async () => {
      const org = await organization();
      const elsewhere = path.join(org.root, "elsewhere.json");
      await writeFile(elsewhere, markOf(org.id));
      await symlink(elsewhere, org.marker);
      expect(await org.refusal()).toMatchObject({
        message: expect.stringMatching(/표식이 이 조직과 다릅니다/),
      });
      expect(org.openFlags()).toEqual([readOnly]);
    });

    // 대상 없는 링크는 없는 표식이 아니다. 없다고 보면 표식이 아직 없는 조직은 그 자리에 새 표식을 쓴다.
    it("refuses a link whose target is missing, and leaves it in place", async () => {
      const org = await organization();
      const missing = path.join(org.root, "missing.json");
      await symlink(missing, org.marker);
      expect(await org.refusal()).toMatchObject({
        message: expect.stringMatching(/표식이 이 조직과 다릅니다/),
      });
      expect(await readlink(org.marker)).toBe(missing);
      expect(org.openFlags()).toEqual([readOnly]);
    });

    // 표식을 적은 조직도 대상 없는 링크를 "표식 없음"이 아니라 다른 표식으로 본다.
    it("calls a link whose target is missing a different mark once the mark was recorded", async () => {
      const org = await organization();
      await org.ensure();
      await rm(org.marker);
      await symlink(path.join(org.root, "missing.json"), org.marker);
      expect(await org.refusal()).toMatchObject({
        message: expect.stringMatching(/표식이 이 조직과 다릅니다/),
      });
      expect(org.openFlags()).toEqual([readOnly]);
    });
  }
);
