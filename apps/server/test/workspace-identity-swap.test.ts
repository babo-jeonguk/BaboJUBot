import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  acquireTestDatabase,
  insertLegacyOrganization,
} from "@babojubot/db/testing";
import { describe, expect, it, vi } from "vitest";
import { Workspaces, WorkspaceIdentityError } from "../src/workspace.ts";
import { runCommand, realClock } from "@babojubot/process";
import { armSwap } from "@babojubot/process/fs-swap";
import { removeFolder } from "@babojubot/process/remove-folder";
import { fileLinks, stageTierMs } from "@babojubot/process/test-support";
import {
  failureOf,
  sameAs,
  testFolders,
  needs,
} from "@babojubot/process/testing";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 조직의 DB 기록과 조직 폴더를 만들기까지. */
    IDENTITY_SWAP_PREPARE: Record<string, never>;
    /** 조직 폴더 준비가 끝나기까지. */
    IDENTITY_SWAP_ENSURE: Record<string, never>;
    /** 표식 자리에 FIFO를 만들기까지. */
    IDENTITY_SWAP_COMMAND: Record<string, never>;
    /** 조직 폴더의 항목을 읽어 확인하기까지. */
    IDENTITY_SWAP_READ_CHECK: Record<string, never>;
  }
}

// 조직 폴더 표식은 확인한 파일과 내용을 읽은 파일이 같아야 한다. 경로로 종류·크기를 본 뒤 같은 경로를 다시 열면,
// 그 사이 바뀐 파일(다른 곳을 가리키는 링크, 상한보다 큰 파일)의 내용으로 조직을 판정한다.
// 서버가 표식 경로에 처음 닿은 바로 뒤에 그 자리를 다른 것으로 바꿔 그 사이를 만든다. 판정은 처음 닿은 파일의 것이어야 한다.
const swap = vi.hoisted(() => ({
  /**
   * 이 폴더(`in`)에 쓰는 표식 쓰기가 파일을 만든 뒤 이 오류로 실패한다(디스크가 찬 경우처럼). 그 시험의 조직 폴더로 고르고, 실패시킨
   * 파일을 `failedAt`에 남긴다(시험이 결함이 그 폴더에서 실제로 났는지 본다).
   */
  failWrite: undefined as
    { in: string; error: Error; failedAt: string[] } | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const { swapAfter } = await import("@babojubot/process/fs-swap");
  const swapped = {
    lstat: swapAfter(real, "lstat"),
    stat: swapAfter(real, "stat"),
    open: swapAfter(real, "open"),
    readFile: swapAfter(real, "readFile"),
    access: swapAfter(real, "access"),
  };
  const failingWrite = async (...args: Parameters<typeof real.writeFile>) => {
    // 결함은 불린 순간 잡고, 그 시험이 고른 폴더의 쓰기에만 건다.
    const failure = swap.failWrite;
    if (failure && path.dirname(String(args[0])) === failure.in) {
      await real.writeFile(args[0], "", args[2]);
      failure.failedAt.push(String(args[0]));
      throw failure.error;
    }
    return real.writeFile(...args);
  };
  const watched = { ...swapped, writeFile: failingWrite };
  return { ...real, ...watched, default: { ...real, ...watched } };
});

const owner = testFolders({ tier: "process" });

const markOf = (organizationId: string, padding = 0) =>
  JSON.stringify({ version: 1, organizationId }) + " ".repeat(padding);

/** 표식을 둘 조직 폴더가 있는, 아직 표식 기록이 없는 조직 하나. */
async function organization() {
  const database = await acquireTestDatabase(owner);
  const root = await owner.within(
    owner.make("identity-swap-"),
    "SERVER_WORKSPACE"
  );
  // 끄기를 준비보다 먼저 맡겨, 쓰기 결함을 겪는 준비가 끝난 것을 확인한 뒤에 끈다.
  owner.restore(() => {
    swap.failWrite = undefined;
  }, "turning the write fault off");
  const org = await owner.step("IDENTITY_SWAP_PREPARE", async () => {
    const inserted = await insertLegacyOrganization(
      database.db,
      "표식 바꿔치기"
    );
    await mkdir(path.join(root, "organizations", inserted.id), {
      recursive: true,
    });
    return inserted;
  });
  const folder = path.join(root, "organizations", org.id);
  const preparing = () =>
    owner.acquire(
      () => new Workspaces(root, database.db, realClock).ensure(org.id),
      "ends by itself",
      "preparing the organization folder"
    );
  return {
    id: org.id,
    root,
    folder,
    marker: path.join(folder, "workspace-identity.json"),
    ensure: () => owner.within(preparing(), "IDENTITY_SWAP_ENSURE"),
    refusal: () => owner.rejection(preparing(), "IDENTITY_SWAP_ENSURE"),
  };
}

// Windows에서 링크를 만들려면 관리자 권한이나 개발자 모드가 필요하고, 열린 파일의 자리에 다른 파일을 옮기는 것도 막힐 수 있다.
describe(
  "judging the folder mark by the one file it read",
  needs("replacing-an-open-file"),
  () => {
    it("accepts its own mark even when the place turns into a link to another organization's mark right after", async () => {
      const org = await organization();
      const others = path.join(org.root, "others-mark.json");
      const link = path.join(org.folder, "swapped-in-link");
      await owner.step("IDENTITY_SWAP_PREPARE", async () => {
        await writeFile(org.marker, markOf(org.id));
        await writeFile(others, markOf("other-organization"));
        await symlink(others, link);
      });
      const swapped = armSwap(owner, { path: org.marker, replacement: link });

      await expect(org.ensure()).resolves.toBeDefined();
      expect(swapped.used).toBe(true);
    });

    it("refuses another organization's mark even when the place turns into an oversized file naming this one right after", async () => {
      const org = await organization();
      const oversized = path.join(org.folder, "swapped-in-file");
      await owner.step("IDENTITY_SWAP_PREPARE", async () => {
        await writeFile(org.marker, markOf("other-organization"));
        await writeFile(oversized, markOf(org.id, 8192));
      });
      const swapped = armSwap(owner, {
        path: org.marker,
        replacement: oversized,
      });

      const refused = await org.refusal();
      expect(refused).toEqual(
        failureOf(WorkspaceIdentityError, {
          detail: { code: "MARK_MISMATCH", file: org.marker },
        })
      );
      expect(swapped.used).toBe(true);
    });
  }
);

// 한 번 열어 확인하도록 바꿔도, 표식이 아닌 것을 표식으로 받지 않고, 다른 조직의 표식이라고도 하지 않는다.
describe("refusing what is not a mark", () => {
  it("refuses an oversized mark even if it names this organization", async () => {
    const org = await organization();
    await owner.step("IDENTITY_SWAP_PREPARE", () =>
      writeFile(org.marker, markOf(org.id, 8192))
    );
    expect(await org.refusal()).toEqual(
      failureOf(WorkspaceIdentityError, {
        detail: { code: "MARK_CORRUPT", file: org.marker },
      })
    );
  });

  it("keeps why the mark could not be parsed", async () => {
    const org = await organization();
    await owner.step("IDENTITY_SWAP_PREPARE", () =>
      writeFile(org.marker, "{broken")
    );
    expect(await org.refusal()).toEqual(
      failureOf(WorkspaceIdentityError, {
        detail: { code: "MARK_CORRUPT", file: org.marker },
        cause: failureOf(SyntaxError),
      })
    );
  });

  // 깨진 바이트를 대체 문자로 읽으면 이 조직의 상한 표식이 다른 조직의 표식이나 온전한 표식이 된다.
  it.each([
    { what: "its organization id", at: "organizationId" },
    { what: "another field", at: "version" },
  ])("refuses a mark with a broken byte in $what", async ({ at }) => {
    const org = await organization();
    const bytes = Buffer.from(
      JSON.stringify({ version: "one", organizationId: org.id })
    );
    bytes[bytes.indexOf(`"${at}":"`) + at.length + 5] = 0xff;
    await owner.step("IDENTITY_SWAP_PREPARE", () =>
      writeFile(org.marker, bytes)
    );
    expect(await org.refusal()).toEqual(
      failureOf(WorkspaceIdentityError, {
        detail: { code: "MARK_CORRUPT", file: org.marker },
        cause: expect.objectContaining({
          code: "ERR_ENCODING_INVALID_ENCODED_DATA",
        }),
      })
    );
  });

  it("refuses a mark that starts with a byte order mark", async () => {
    const org = await organization();
    await owner.step("IDENTITY_SWAP_PREPARE", () =>
      writeFile(org.marker, `\uFEFF${markOf(org.id)}`)
    );
    expect(await org.refusal()).toEqual(
      failureOf(WorkspaceIdentityError, {
        detail: { code: "MARK_CORRUPT", file: org.marker },
        cause: failureOf(SyntaxError),
      })
    );
  });

  it("refuses a folder in the mark's place", async () => {
    const org = await organization();
    await owner.step("IDENTITY_SWAP_PREPARE", () => mkdir(org.marker));
    expect(await org.refusal()).toEqual(
      failureOf(WorkspaceIdentityError, {
        detail: { code: "MARK_CORRUPT", file: org.marker },
      })
    );
  });

  it(
    "refuses a link in the mark's place, even to this organization's mark",
    needs(fileLinks()),
    async () => {
      const org = await organization();
      const elsewhere = path.join(org.root, "elsewhere.json");
      await owner.step("IDENTITY_SWAP_PREPARE", async () => {
        await writeFile(elsewhere, markOf(org.id));
        await symlink(elsewhere, org.marker);
      });
      expect(await org.refusal()).toEqual(
        failureOf(WorkspaceIdentityError, {
          detail: { code: "MARK_CORRUPT", file: org.marker },
        })
      );
    }
  );

  // 표식 위 폴더의 링크 순환은 표식이 아니라 경로의 문제다. 링크를 따라가지 않는 열기도 같은 ELOOP을 내지만, 표식이 다르다고
  // 하지 않고 읽지 못한 원인을 그대로 알린다.
  it(
    "names the cause when a link loop above the mark stops it being read",
    needs("posix-open-errors"),
    async () => {
      const org = await organization();
      await owner.step("IDENTITY_SWAP_PREPARE", async () => {
        await removeFolder(org.folder, { clock: realClock });
        await symlink(org.folder, org.folder);
      });
      expect(await org.refusal()).toEqual(
        failureOf(WorkspaceIdentityError, {
          detail: {
            code: "MARK_READ_BLOCKED",
            file: org.marker,
            errno: "ELOOP",
          },
        })
      );
    }
  );

  // FIFO는 쓰는 쪽이 나타날 때까지 열기가 끝나지 않는다. 열어서 확인하더라도 기다리지 않고 거부해야 한다.
  it(
    "refuses a FIFO in the mark's place without waiting for a writer",
    needs("fifo"),
    async () => {
      const org = await organization();
      const made = await owner.step(
        "IDENTITY_SWAP_COMMAND",
        (signal) =>
          runCommand("mkfifo", [org.marker], {
            limitMs: stageTierMs.step,
            signal,
            clock: realClock,
          }),
        { cancel: { endMs: stageTierMs.step } }
      );
      expect(made.code).toBe(0);
      expect(await org.refusal()).toEqual(
        failureOf(WorkspaceIdentityError, {
          detail: { code: "MARK_CORRUPT", file: org.marker },
        })
      );
    }
  );
});

it("leaves no temporary file in the organization folder when writing the mark fails", async () => {
  const org = await organization();
  const failure = {
    in: org.folder,
    error: Object.assign(new Error("disk full"), { code: "ENOSPC" }),
    failedAt: [] as string[],
  };
  swap.failWrite = failure;
  const refused = await org.refusal();
  expect(refused).toEqual(
    failureOf(WorkspaceIdentityError, {
      detail: {
        code: "MARK_WRITE_BLOCKED",
        file: org.marker,
        errno: "ENOSPC",
      },
      cause: sameAs(failure.error),
    })
  );
  expect(failure.failedAt.map((file) => path.dirname(file))).toEqual([
    org.folder,
  ]);
  const entries = await owner.step("IDENTITY_SWAP_READ_CHECK", () =>
    readdir(org.folder)
  );
  expect(entries).toEqual([]);
});
