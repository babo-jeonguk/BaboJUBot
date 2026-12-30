import { realClock } from "@babojubot/process";
import { mkdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import {
  acquireTestDatabase,
  insertLegacyOrganization,
} from "@babojubot/db/testing";
import { describe, expect, it, vi } from "vitest";
import { WorkspaceIdentityError, Workspaces } from "../src/workspace.ts";
import { fileLinks } from "@babojubot/process/test-support";
import { failureOf, testFolders, needs } from "@babojubot/process/testing";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 조직의 DB 기록과 조직 폴더를 만들기까지. */
    IDENTITY_FOLLOW_PREPARE: Record<string, never>;
    /** 표식 자리에 놓은 링크를 읽어 확인하기까지. */
    IDENTITY_FOLLOW_READ_CHECK: Record<string, never>;
    /** 조직 폴더 준비가 끝나기까지. */
    IDENTITY_FOLLOW_ENSURE: Record<string, never>;
  }
}

// Windows에는 `O_NOFOLLOW`·`O_NONBLOCK`이 없어 표식을 열 때 링크를 따라가고, 연 뒤 경로 항목이 연 파일인지 대조한다.
// 서버 시험은 Linux CI에서만 도므로 두 값을 지운 node:fs로 그 길을 돌린다.
// 링크를 따라가는 열기는 대상이 없는 링크에서도 ENOENT로 실패하므로, 열기 오류만으로는 정말 없는 표식과 표식 자리에 놓인 링크를 가르지 못한다.
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const withoutPosix = {
    ...real.constants,
    O_NOFOLLOW: undefined,
    O_NONBLOCK: undefined,
  };
  return {
    ...real,
    constants: withoutPosix,
    default: { ...real, constants: withoutPosix },
  };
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

const owner = testFolders({ tier: "quick" });

const markOf = (organizationId: string) =>
  JSON.stringify({ version: 1, organizationId });

/** 표식을 둘 조직 폴더가 있는, 아직 표식 기록이 없는 조직 하나. */
async function organization() {
  const database = await acquireTestDatabase(owner);
  const root = await owner.within(
    owner.make("identity-follow-"),
    "SERVER_WORKSPACE"
  );
  const org = await owner.step("IDENTITY_FOLLOW_PREPARE", async () => {
    const inserted = await insertLegacyOrganization(
      database.db,
      "링크를 따라가는 열기"
    );
    await mkdir(path.join(root, "organizations", inserted.id), {
      recursive: true,
    });
    return inserted;
  });
  const folder = path.join(root, "organizations", org.id);
  const marker = path.join(folder, "workspace-identity.json");
  const opened = { at: marker, flags: [] as unknown[] };
  // 끄기를 준비보다 먼저 맡겨, 열기 기록을 쓰는 준비가 끝난 것을 확인한 뒤에 끈다.
  owner.restore(() => {
    opens.watched = undefined;
  }, "turning the open record off");
  opens.watched = opened;
  const preparing = () =>
    owner.acquire(
      () => new Workspaces(root, database.db, realClock).ensure(org.id),
      "ends by itself",
      "preparing the organization folder"
    );
  return {
    id: org.id,
    root,
    marker,
    /** 서버가 이 표식을 연 열기의 flags(겹친 것은 하나로). */
    openFlags: () => [...new Set(opened.flags)],
    ensure: () => owner.within(preparing(), "IDENTITY_FOLLOW_ENSURE"),
    refusal: () => owner.rejection(preparing(), "IDENTITY_FOLLOW_ENSURE"),
  };
}

// 위 대역이 서버의 표식 열기에서 실제로 났다는 단언: 열기의 flags가 읽기 전용 하나뿐이다(`O_NOFOLLOW`·`O_NONBLOCK`이 붙지 않았다).
const readOnly = constants.O_RDONLY;

const links = fileLinks();

describe("judging the folder mark when opening follows links, as on Windows", () => {
  it("accepts its own mark", async () => {
    const org = await organization();
    await owner.step("IDENTITY_FOLLOW_PREPARE", () =>
      writeFile(org.marker, markOf(org.id))
    );
    await expect(org.ensure()).resolves.toBeDefined();
    expect(org.openFlags()).toEqual([readOnly]);
  });

  it(
    "refuses a link in the mark's place, even to this organization's mark",
    needs(links),
    async () => {
      const org = await organization();
      const elsewhere = path.join(org.root, "elsewhere.json");
      await owner.step("IDENTITY_FOLLOW_PREPARE", async () => {
        await writeFile(elsewhere, markOf(org.id));
        await symlink(elsewhere, org.marker);
      });
      expect(await org.refusal()).toEqual(
        failureOf(WorkspaceIdentityError, {
          detail: { code: "MARK_CORRUPT", file: org.marker },
        })
      );
      expect(org.openFlags()).toEqual([readOnly]);
    }
  );

  // 대상 없는 링크는 없는 표식이 아니다. 없다고 보면 표식이 아직 없는 조직은 그 자리에 새 표식을 쓴다.
  it(
    "refuses a link whose target is missing, and leaves it in place",
    needs(links),
    async () => {
      const org = await organization();
      const missing = path.join(org.root, "missing.json");
      await owner.step("IDENTITY_FOLLOW_PREPARE", () =>
        symlink(missing, org.marker)
      );
      expect(await org.refusal()).toEqual(
        failureOf(WorkspaceIdentityError, {
          detail: { code: "MARK_CORRUPT", file: org.marker },
        })
      );
      const target = await owner.step("IDENTITY_FOLLOW_READ_CHECK", () =>
        readlink(org.marker)
      );
      expect(target).toBe(missing);
      expect(org.openFlags()).toEqual([readOnly]);
    }
  );

  // 표식을 적은 조직도 대상 없는 링크를 "표식 없음"이 아니라 알아볼 수 없는 표식으로 본다.
  it(
    "calls a link whose target is missing a corrupt mark once the mark was recorded",
    needs(links),
    async () => {
      const org = await organization();
      await org.ensure();
      await owner.step("IDENTITY_FOLLOW_PREPARE", async () => {
        await rm(org.marker);
        await symlink(path.join(org.root, "missing.json"), org.marker);
      });
      expect(await org.refusal()).toEqual(
        failureOf(WorkspaceIdentityError, {
          detail: { code: "MARK_CORRUPT", file: org.marker },
        })
      );
      expect(org.openFlags()).toEqual([readOnly]);
    }
  );
});
