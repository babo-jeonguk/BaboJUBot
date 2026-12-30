import { realClock } from "@babojubot/process";
import {
  cp,
  link,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { keepAppending } from "./appending-writer.ts";
import { filesBase, linkNeed, remove, volumeFeatures } from "./files-volume.ts";
import path from "node:path";
import type { ArtifactFileRead } from "@babojubot/contracts";
import { expect, it, vi } from "vitest";
import {
  PinnedReaderFailure,
  WorkspaceIdentityError,
  Workspaces,
} from "../src/workspace.ts";
import { readerExit } from "../src/workspace-reader-contract.ts";
import { acquireTreeCall, allOwned } from "./support.ts";
import { present, TestEvidenceFailure } from "@babojubot/contracts/testing";
import { unusedDatabase } from "@babojubot/db/testing";
import {
  failureOf,
  needs,
  sameAs,
  testFolders,
} from "@babojubot/process/testing";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 폴더와 표식, 링크 같은 준비를 하기까지. */
    WORKSPACE_PREPARE: Record<string, never>;
    /** 운영체제가 실제로 여는 파일을 읽어 확인하기까지. */
    WORKSPACE_READ_CHECK: Record<string, never>;
    /** 읽는 동안 파일에 쓰는 writer를 얻기까지. */
    WORKSPACE_APPEND_WRITER: Record<string, never>;
  }
}

/**
 * 정확히 그 폴더(`at`, 그 시험 root의 `organizations` 실제 경로)에서 도는 공용 실행(`runForAnswer`)만 `result`로 갈음하고 그 폴더를 `ranAt`에 남긴다.
 * 비어 있거나 다른 폴더의 실행은 실제로 돈다.
 * 상한에 닿아 끈 명령은 끈 이유(`stopped`)와 그 트리를 끝낸 신호를 함께 가질 수 있어, 두 값을 함께 가진 결과를 주입해 둘 다 남는지 본다.
 */
const tree = vi.hoisted(() => ({
  fault: undefined as
    undefined | { at: string; result: () => unknown; ranAt: string[] },
}));
vi.mock("@babojubot/process", async (importOriginal) => {
  const real = await importOriginal<typeof import("@babojubot/process")>();
  return {
    ...real,
    runForAnswer: (...args: Parameters<typeof real.runForAnswer>) => {
      const { fault } = tree;
      const [{ cwd }] = args;
      if (fault?.at !== cwd) return real.runForAnswer(...args);
      fault.ranAt.push(cwd);
      return Promise.resolve(fault.result());
    },
  };
});
const stoppedBySignal = () => ({
  started: true,
  code: null,
  signal: "SIGKILL",
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
  stopped: "limit",
});

const folders = testFolders({ tier: "process" });

// 링크 없는 볼륨(FAT32)의 경계 사례는 workspace-cases.test.ts가 같은 볼륨에서 확인한다.
const volume = await volumeFeatures();
const links = linkNeed("file-links", volume.symlink);
const hardLinks = linkNeed("hard-links", volume.hardLink);
const org = "organization-one";
async function folder() {
  const root = await folders.within(
    folders.make("babojubot-workspace-", filesBase()),
    "SERVER_WORKSPACE"
  );
  // 끄기를 읽기보다 먼저 맡겨, 그 폴더를 읽는 호출이 끝난 것을 확인한 뒤에 끈다.
  folders.restore(() => {
    tree.fault = undefined;
  }, "turning the file reader fault off");
  const shared = path.join(root, "organizations", org, "shared");
  await folders.step("WORKSPACE_PREPARE", async () => {
    await mkdir(shared, { recursive: true });
    await writeFile(
      path.join(shared, "..", "workspace-identity.json"),
      JSON.stringify({ version: 1, organizationId: org })
    );
  });
  return { root, shared };
}
const acquiredRead = (root: string, relative: string) =>
  acquireTreeCall(
    folders,
    () =>
      new Workspaces(root, unusedDatabase(), realClock).readArtifact(
        org,
        relative
      ),
    "a read of the data folder"
  );
const read = (root: string, relative: string) =>
  folders.within(acquiredRead(root, relative), "SERVER_TREE_CALL");
/** 받은 거절은 정리가 다시 알리지 않는다. 읽는 프로세스가 상한에 닿는 길은 기대한 거절이 아니라 시험이 그 문구로 실패한다. */
const refusedRead = (root: string, relative: string) =>
  folders.rejection(acquiredRead(root, relative), "SERVER_TREE_CALL");
/** 읽기마다 요청한 경로와, 그 결과에서 `take`가 꺼낸 것을 짝지어 돌려준다. 꺼내기의 실패도 읽기의 실패와 함께 모은다. */
const readsTaking = <T>(
  root: string,
  requests: readonly string[],
  take: (requested: string, result: ArtifactFileRead) => T
) =>
  folders.within(
    acquireTreeCall(
      folders,
      () =>
        allOwned(
          requests.map(async (requested) => {
            const workspaces = new Workspaces(
              root,
              unusedDatabase(),
              realClock
            );
            const result = await workspaces.readArtifact(org, requested);
            return [requested, take(requested, result)] as const;
          })
        ),
      "the reads of the data folder"
    ),
    "SERVER_TREE_CALL"
  );
const contentOf = (requested: string, result: ArtifactFileRead) => {
  if (!result.ok)
    throw new TestEvidenceFailure({
      code: "UNEXPECTED_KIND",
      what: `the read of ${requested}`,
      expected: "ok",
      actual: result.refusal,
    });
  return result.snapshot.content;
};
const readWave = (root: string, requests: readonly string[]) =>
  readsTaking(root, requests, (_requested, result) => result);
const contentWave = (root: string, requests: readonly string[]) =>
  readsTaking(root, requests, contentOf);
const content = async (root: string, relative: string) =>
  contentOf(relative, await read(root, relative));
const refusal = (reason: string) => ({ ok: false, refusal: reason });

it(
  "accepts a data folder reached through a symbolic link",
  needs(links),
  async () => {
    const { root, shared } = await folder();
    await folders.step("WORKSPACE_PREPARE", () =>
      writeFile(path.join(shared, "a.md"), "내용")
    );
    const linked = await folders.within(
      folders.acquire(
        (): Promise<string> =>
          symlink(root, `${root}-link`).then(() => `${root}-link`),
        "remove folder",
        "a link to the data folder"
      ),
      "WORKSPACE_PREPARE"
    );
    expect(await content(linked, "a.md")).toBe("내용");
  }
);

it(
  "accepts an organizations folder kept on another disk through a link",
  needs(links),
  async () => {
    const { root, shared } = await folder();
    await folders.step("WORKSPACE_PREPARE", () =>
      writeFile(path.join(shared, "a.md"), "내용")
    );
    const moved = await folders.within(
      folders.acquire(
        (): Promise<string> =>
          rename(path.join(root, "organizations"), `${root}-moved`).then(
            () => `${root}-moved`
          ),
        "remove folder",
        "the organizations folder moved out"
      ),
      "WORKSPACE_PREPARE"
    );
    await folders.step("WORKSPACE_PREPARE", () =>
      symlink(moved, path.join(root, "organizations"))
    );
    expect(await content(root, "a.md")).toBe("내용");
  }
);

// 조직 폴더 자체가 다른 조직을 가리키면 그 안에서 경로를 비교해도 소용없다. 경계는 데이터 폴더에서 정한다.
// 서버가 만든 폴더 배치가 어긋난 것이라 에이전트가 고칠 경로 문제가 아니다.
it.each(["shared", "."])(
  "refuses another organization's files when the organization's %s folder is replaced by a link",
  needs(links),
  async (replaced) => {
    const { root, shared } = await folder();
    const other = path.join(
      root,
      "organizations",
      "organization-two",
      "shared"
    );
    await folders.step("WORKSPACE_PREPARE", async () => {
      await mkdir(other, { recursive: true });
      await writeFile(
        path.join(other, "..", "workspace-identity.json"),
        JSON.stringify({ version: 1, organizationId: "organization-two" })
      );
      await writeFile(path.join(other, "secret.md"), "다른 조직");
    });
    await remove(folders, shared);
    if (replaced === "shared")
      await folders.step("WORKSPACE_PREPARE", () => symlink(other, shared));
    else {
      await remove(folders, path.dirname(shared));
      await folders.step("WORKSPACE_PREPARE", () =>
        symlink(path.dirname(other), path.dirname(shared))
      );
    }
    expect(await refusedRead(root, "secret.md")).toEqual(
      failureOf(WorkspaceIdentityError, {
        detail: { code: "READER_IDENTITY_UNCONFIRMED" },
      })
    );
  }
);

// 읽는 프로세스를 상한에서 끈 것은 서버 쪽 문제다.
it("names both why the file reader was stopped and the signal that ended it", async () => {
  const { root } = await folder();
  const at = await folders.step("WORKSPACE_PREPARE", () =>
    realpath(path.join(root, "organizations"))
  );
  const fault = {
    at,
    result: stoppedBySignal,
    ranAt: [] as string[],
  };
  tree.fault = fault;
  expect(await refusedRead(root, "notes.md")).toEqual(
    failureOf(PinnedReaderFailure, {
      detail: { code: "STOPPED", stoppedBy: "limit", signal: "SIGKILL" },
    })
  );
  expect(fault.ranAt).toEqual([fault.at]);
});

const ended = {
  started: true,
  code: 0,
  signal: null,
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
};
it.each<{ what: string; trouble: () => { result: object; failure: unknown } }>([
  {
    what: "it could not start",
    trouble: () => {
      const error = Object.assign(new Error("no memory"), { code: "ENOMEM" });
      return {
        result: { started: false, reason: "spawn failed", error },
        failure: failureOf(PinnedReaderFailure, {
          detail: { code: "READER_NOT_STARTED", reason: "spawn failed" },
          cause: sameAs(error),
        }),
      };
    },
  },
  {
    what: "it answered without a header",
    trouble: () => ({
      result: ended,
      failure: failureOf(PinnedReaderFailure, {
        detail: { code: "READER_HEADER_INVALID" },
      }),
    }),
  },
  {
    what: "a signal ended it",
    trouble: () => ({
      result: { ...ended, code: null, signal: "SIGSEGV" },
      failure: failureOf(PinnedReaderFailure, {
        detail: { code: "READER_SIGNALLED", signal: "SIGSEGV" },
      }),
    }),
  },
  {
    what: "it reports that it failed",
    trouble: () => ({
      result: { ...ended, code: readerExit.failed },
      failure: failureOf(PinnedReaderFailure, {
        detail: { code: "READER_FAILED", exitCode: readerExit.failed },
      }),
    }),
  },
])(
  "tells the file reader's own trouble from a refused file when $what",
  async ({ trouble }) => {
    const { result, failure } = trouble();
    const { root } = await folder();
    const at = await folders.step("WORKSPACE_PREPARE", () =>
      realpath(path.join(root, "organizations"))
    );
    const fault = { at, result: () => result, ranAt: [] as string[] };
    tree.fault = fault;
    expect(await refusedRead(root, "notes.md")).toEqual(failure);
    expect(fault.ranAt).toEqual([fault.at]);
  }
);

it("refuses another organization's real folder moved to this organization's name", async () => {
  const { root, shared } = await folder();
  const mine = path.dirname(shared);
  const other = path.join(root, "organizations", "organization-two");
  await folders.step("WORKSPACE_PREPARE", async () => {
    await mkdir(path.join(other, "shared"), { recursive: true });
    await writeFile(
      path.join(other, "workspace-identity.json"),
      JSON.stringify({ version: 1, organizationId: "organization-two" })
    );
    await writeFile(path.join(other, "shared", "secret.md"), "다른 조직");
  });
  await folders.step("WORKSPACE_PREPARE", async () => {
    await rename(mine, `${mine}-kept`);
    await rename(other, mine);
  });
  expect(await refusedRead(root, "secret.md")).toEqual(
    failureOf(WorkspaceIdentityError, {
      detail: { code: "READER_IDENTITY_UNCONFIRMED" },
    })
  );
});

it.each([
  ["missing", null],
  ["unreadable", "{broken"],
  ["for another organization", JSON.stringify({ organizationId: "other" })],
])("refuses a folder whose mark is %s", async (_name, mark) => {
  const { root, shared } = await folder();
  const marker = path.join(shared, "..", "workspace-identity.json");
  await folders.step("WORKSPACE_PREPARE", async () => {
    await writeFile(path.join(shared, "a.md"), "내용");
    if (mark === null) await rm(marker);
    else await writeFile(marker, mark);
  });
  expect(await refusedRead(root, "a.md")).toEqual(
    failureOf(WorkspaceIdentityError, {
      detail: { code: "READER_IDENTITY_UNCONFIRMED" },
    })
  );
});

it("refuses a mark reached through a link", needs(links), async () => {
  const { root, shared } = await folder();
  const marker = path.join(shared, "..", "workspace-identity.json");
  await folders.step("WORKSPACE_PREPARE", async () => {
    await writeFile(path.join(shared, "a.md"), "내용");
    await writeFile(
      path.join(root, "elsewhere.json"),
      JSON.stringify({ organizationId: org })
    );
    await rm(marker);
    await symlink(path.join(root, "elsewhere.json"), marker);
  });
  expect(await refusedRead(root, "a.md")).toEqual(
    failureOf(WorkspaceIdentityError, {
      detail: { code: "READER_IDENTITY_UNCONFIRMED" },
    })
  );
});

it("accepts a folder restored by copying, and a data folder that moved", async () => {
  const { root, shared } = await folder();
  const organizations = path.join(root, "organizations");
  await folders.step("WORKSPACE_PREPARE", async () => {
    await writeFile(path.join(shared, "a.md"), "내용");
    await cp(organizations, `${organizations}-copy`, { recursive: true });
  });
  await remove(folders, organizations);
  await folders.step("WORKSPACE_PREPARE", () =>
    rename(`${organizations}-copy`, organizations)
  );
  const moved = await folders.within(
    folders.acquire(
      (): Promise<string> =>
        rename(root, `${root}-moved`).then(() => `${root}-moved`),
      "remove folder",
      "the data folder moved"
    ),
    "WORKSPACE_PREPARE"
  );
  expect(await content(moved, "a.md")).toBe("내용");
});

it(
  "accepts a link that stays inside the folder and refuses one that leaves",
  needs(links),
  async () => {
    const { root, shared } = await folder();
    await folders.step("WORKSPACE_PREPARE", async () => {
      await writeFile(path.join(shared, "a.md"), "내용");
      await symlink(path.join(shared, "a.md"), path.join(shared, "inner.md"));
    });
    expect(await content(root, "inner.md")).toBe("내용");
    await folders.step("WORKSPACE_PREPARE", async () => {
      await writeFile(path.join(root, "outside.md"), "밖");
      await symlink(path.join(root, "outside.md"), path.join(shared, "out.md"));
    });
    const outside = ["out.md", "../../../outside.md"];
    expect(await readWave(root, outside)).toEqual(
      outside.map((requested) => [requested, refusal("path_outside_folder")])
    );
  }
);

it(
  "refuses a hard link because it can reach another organization's file",
  needs(hardLinks),
  async () => {
    const { root, shared } = await folder();
    await folders.step("WORKSPACE_PREPARE", async () => {
      await writeFile(path.join(root, "outside.md"), "밖");
      await link(path.join(root, "outside.md"), path.join(shared, "hard.md"));
    });
    expect(await read(root, "hard.md")).toEqual(refusal("hard_link_refused"));
  }
);

/** 쓰는 동안 읽기 시험이 차례로 읽는 횟수(한 차례는 함께 읽는 다섯 번). */
const appendingReadWaves = 4;
it("takes what a file holds now even if it is still being written", async () => {
  const { root, shared } = await folder();
  const file = path.join(shared, "run.log");
  await folders.step("WORKSPACE_PREPARE", () => writeFile(file, "시작\n"));
  await folders.within(
    keepAppending(folders, file, "더\n"),
    "WORKSPACE_APPEND_WRITER"
  );
  // 쓰는 동안 다른 순간들의 파일을 열도록 읽기 스무 번을 네 차례에 나눠 읽는다. 한 차례의 다섯 읽기는 서로 기대지 않아 함께
  // 읽는다(한 단계).
  for (let wave = 0; wave < appendingReadWaves; wave++)
    for (const [, text] of await contentWave(
      root,
      Array.from({ length: 5 }, () => "run.log")
    ))
      expect(text.length).toBeGreaterThan(0);
});

// 에이전트가 스스로 고칠 수 있게 거부마다 이유가 다르다. 경로는 에이전트의 작업 폴더(조직 공유 폴더) 기준이다.
it("tells why a path is refused", async () => {
  const { root, shared } = await folder();
  await folders.step("WORKSPACE_PREPARE", async () => {
    await writeFile(path.join(shared, "a.md"), "내용");
    await mkdir(path.join(shared, "directory"));
    await writeFile(
      path.join(shared, "big.bin"),
      Buffer.alloc(10 * 1024 * 1024 + 1)
    );
  });
  // 작업 폴더의 이름을 한 번 더 붙인 경로는 없는 파일이다.
  const expected: [string, string][] = [
    ["shared/a.md", "file_not_found"],
    ["missing.md", "file_not_found"],
    ["a.md/inner.md", "file_not_found"],
    ["directory", "not_regular_file"],
    [".", "not_regular_file"],
    ["big.bin", "file_too_large"],
  ];
  const results = await readWave(
    root,
    expected.map(([requested]) => requested)
  );
  expect(results).toEqual(
    expected.map(([requested, reason]) => [requested, refusal(reason)])
  );
});

it(
  "accepts an absolute path inside the working folder and refuses one outside",
  needs(links),
  async () => {
    const { root, shared } = await folder();
    await folders.step("WORKSPACE_PREPARE", async () => {
      await writeFile(path.join(shared, "a.md"), "내용");
      await writeFile(path.join(root, "outside.md"), "밖");
    });
    const [inside, outside] = (
      await readWave(root, [
        path.join(shared, "a.md"),
        path.join(root, "outside.md"),
      ])
    ).map(([, result]) => result);
    expect(inside).toMatchObject({ ok: true, snapshot: { content: "내용" } });
    expect(outside).toEqual(refusal("path_outside_folder"));
    // 데이터 폴더를 링크로 가리켜도 작업 폴더 경로는 그 링크 아래로 보인다.
    const linked = await folders.within(
      folders.acquire(
        (): Promise<string> =>
          symlink(root, `${root}-link`).then(() => `${root}-link`),
        "remove folder",
        "a link to the data folder"
      ),
      "WORKSPACE_PREPARE"
    );
    expect(
      await content(
        linked,
        path.join(linked, "organizations", org, "shared", "a.md")
      )
    ).toBe("내용");
  }
);

// 링크 뒤의 `..`는 운영체제가 여는 것과 같은 파일을 고른다. Linux·macOS는 링크를 따라간 자리에서 올라가고,
// Windows는 경로의 `..`를 글자로 줄여 연다(Win32). 절대 경로를 서버가 글자로 먼저 줄이면 Linux·macOS에서 다른 파일이 된다.
it(
  "registers the file the operating system opens for `..` after a link, in relative and absolute paths and link targets",
  needs(links),
  async () => {
    const { root, shared } = await folder();
    const relative = `link${path.sep}..${path.sep}target.md`;
    const absolute = `${shared}${path.sep}${relative}`;
    await folders.step("WORKSPACE_PREPARE", async () => {
      await mkdir(path.join(shared, "data", "deep"), { recursive: true });
      await writeFile(path.join(shared, "target.md"), "WRONG");
      await writeFile(path.join(shared, "data", "target.md"), "INTENDED");
      await symlink(path.join("data", "deep"), path.join(shared, "link"));
      await symlink(absolute, path.join(shared, "absolute.md"));
      await symlink(relative, path.join(shared, "relative.md"));
    });
    const requests = [relative, absolute, "absolute.md", "relative.md"];
    const opened = await folders.step("WORKSPACE_READ_CHECK", async () => {
      const values: string[] = [];
      for (const requested of requests)
        values.push(
          await readFile(
            path.isAbsolute(requested)
              ? requested
              : `${shared}${path.sep}${requested}`,
            "utf8"
          )
        );
      return values;
    });
    for (const [index, requested] of requests.entries())
      expect(opened[index], requested).toBe(
        process.platform === "win32" ? "WRONG" : "INTENDED"
      );
    expect(await contentWave(root, requests)).toEqual(
      requests.map((requested) => [
        requested,
        process.platform === "win32" ? "WRONG" : "INTENDED",
      ])
    );
  }
);

// Linux·macOS는 파일 뒤에 `/`나 `/.`가 남으면 폴더가 아니므로 열 수 없다(ENOTDIR).
// Windows는 입력한 경로의 끝 구분자는 떼고 열지만, 끝이 구분자인 링크 대상은 열지 못한다.
it(
  "treats the spelling of a path the way the operating system does",
  needs(links),
  async () => {
    const { root, shared } = await folder();
    const sep = path.sep;
    await folders.step("WORKSPACE_PREPARE", async () => {
      await mkdir(path.join(shared, "dir"));
      await writeFile(path.join(shared, "report.md"), "CONTENT");
      await writeFile(path.join(shared, "dir", "a.md"), "A");
      await symlink(`report.md${sep}.`, path.join(shared, "alias.md"));
      await symlink(`report.md${sep}`, path.join(shared, "alias-slash.md"));
      await symlink(`dir${sep}`, path.join(shared, "dir-link"));
    });
    const cases = [
      `report.md${sep}`,
      `report.md${sep}.`,
      "alias.md",
      "alias-slash.md",
      `dir${sep}`,
      `dir${sep}.`,
      `dir-link${sep}a.md`,
      "dir-link",
      `dir${sep}${sep}a.md`,
      `.${sep}dir${sep}.${sep}a.md`,
      "",
      `dir${sep}a.md${sep}..`,
      `${shared}${sep}report.md${sep}`,
      `${shared}${sep}report.md${sep}.`,
      `${shared}${sep}${sep}dir${sep}a.md`,
      `${shared}${sep}`,
    ];
    const results = await readWave(root, cases);
    const opened = await folders.step("WORKSPACE_READ_CHECK", async () => {
      const values = new Map<
        string,
        string | { refused: string | undefined }
      >();
      for (const requested of cases)
        values.set(
          requested,
          await readFile(
            path.isAbsolute(requested)
              ? requested
              : `${shared}${sep}${requested}`,
            "utf8"
          ).catch((error: NodeJS.ErrnoException) => ({
            refused: error.code,
          }))
        );
      return values;
    });
    const mismatches: string[] = [];
    for (const [requested, result] of results) {
      const osOpened = present(opened.get(requested), "what the system opened");
      const ours = result.ok
        ? result.snapshot.content
        : { refused: result.refusal };
      if (
        (typeof osOpened === "string") !== (typeof ours === "string") ||
        (typeof osOpened === "string" && osOpened !== ours)
      )
        mismatches.push(
          `${JSON.stringify(requested)}: os ${JSON.stringify(osOpened)}, ours ${JSON.stringify(ours)}`
        );
    }
    expect(mismatches).toEqual([]);
    // 파일을 폴더처럼 지나가려 한 것은 파일이 없는 것과 같다.
    if (process.platform !== "win32") {
      const passed = [
        `report.md${sep}`,
        "alias.md",
        `${shared}${sep}report.md${sep}.`,
      ];
      expect(await readWave(root, passed)).toEqual(
        passed.map((requested) => [requested, refusal("file_not_found")])
      );
    }
  }
);

// Windows는 이름 하나를 다른 드라이브·장치·스트림으로 읽거나 끝의 점·공백을 떼어 읽으므로(Win32) 파일 시스템에 넘기기 전에 거부한다.
// 다른 드라이브를 가리키는 이름은 폴더 밖이다(Go filepath.IsLocal·os.Root, cap-std, node-tar CVE-2021-37713).
// 끝에 공백을 붙인 ".. "는 Windows에서 위 폴더로 올라가므로 이것도 막는다. Linux·macOS에서는 모두 보통 파일 이름이다.
it(
  "refuses names Windows reads as another drive, a device, a stream or a shortened name, and keeps them as plain names elsewhere",
  needs(links),
  async () => {
    const { root, shared } = await folder();
    const sep = path.sep;
    await folders.step("WORKSPACE_PREPARE", async () => {
      await mkdir(path.join(shared, "dir"));
      await writeFile(path.join(shared, "report.md"), "CONTENT");
      await writeFile(path.join(root, "organizations", "secret.md"), "SECRET");
    });
    if (process.platform === "win32") {
      await folders.step("WORKSPACE_PREPARE", () =>
        symlink("D:outside.md", path.join(shared, "drive-link.md"))
      );
      const expected: [string, string][] = [
        ...[
          "D:outside.md",
          "C:outside.md",
          `Z:..${sep}outside.md`,
          `dir${sep}D:outside.md`,
          "drive-link.md",
        ].map((requested): [string, string] => [
          requested,
          "path_outside_folder",
        ]),
        ...[
          "NUL",
          "con.txt",
          "COM1",
          "COM\u00b9",
          `dir${sep}aux`,
          "report.md:stream",
          "report.md.",
          "report.md ",
          `dir${sep}..${sep}.. ${sep}.. ${sep}secret.md`,
          `.. ${sep}.. ${sep}secret.md`,
        ].map((requested): [string, string] => [requested, "not_regular_file"]),
      ];
      const results = await readWave(
        root,
        expected.map(([requested]) => requested)
      );
      expect(results).toEqual(
        expected.map(([requested, reason]) => [requested, refusal(reason)])
      );
      expect(await content(root, "report.md")).toBe("CONTENT");
    } else {
      const names = [
        "D:outside.md",
        "NUL",
        "con.txt",
        "report.md:stream",
        "report.md.",
        "report.md ",
      ];
      await folders.step("WORKSPACE_PREPARE", async () => {
        for (const name of names)
          await writeFile(path.join(shared, name), name);
      });
      expect(await readWave(root, names)).toMatchObject(
        names.map((name) => [
          name,
          { ok: true, snapshot: { file: { name, size: name.length } } },
        ])
      );
    }
  }
);

it(
  "refuses every path outside the working folder the same way, whether or not something is there",
  needs(links),
  async () => {
    const { root, shared } = await folder();
    await folders.step("WORKSPACE_PREPARE", async () => {
      await writeFile(path.join(root, "outside.md"), "밖");
      await mkdir(path.join(root, "outside-dir"));
    });
    const outside = [
      "../../../outside.md",
      "../../../missing.md",
      "../workspace-identity.json",
      "../nothing.md",
      path.join(root, "outside.md"),
      path.join(root, "missing.md"),
      path.join(root, "missing-dir", "x.md"),
    ];
    const refusedAll = async (requests: string[]) => {
      expect(await readWave(root, requests)).toEqual(
        requests.map((requested) => [requested, refusal("path_outside_folder")])
      );
    };
    await refusedAll(outside);
    await folders.step("WORKSPACE_PREPARE", async () => {
      await symlink(
        path.join(root, "outside.md"),
        path.join(shared, "to-file.md")
      );
      await symlink(
        path.join(root, "missing.md"),
        path.join(shared, "to-none.md")
      );
      await symlink(
        path.join(root, "outside-dir"),
        path.join(shared, "to-dir")
      );
      await symlink("../../../missing-dir", path.join(shared, "to-none-dir"));
    });
    await refusedAll([
      "to-file.md",
      "to-none.md",
      "to-dir/x.md",
      "to-none-dir/x.md",
    ]);
  }
);

it(
  "follows links that stay inside, including relative and chained ones",
  needs(links),
  async () => {
    const { root, shared } = await folder();
    await folders.step("WORKSPACE_PREPARE", async () => {
      await mkdir(path.join(shared, "data", "deep"), { recursive: true });
      await writeFile(path.join(shared, "data", "deep", "a.md"), "내용");
      await symlink("data/deep", path.join(shared, "short"));
      await symlink("short/a.md", path.join(shared, "chain.md"));
      await symlink(path.join(shared, "chain.md"), path.join(shared, "abs.md"));
    });
    const [viaShort, viaChain] = (
      await readWave(root, ["short/a.md", "abs.md"])
    ).map(([, result]) => result);
    expect(viaShort).toMatchObject({ ok: true, snapshot: { content: "내용" } });
    // 남는 경로는 링크를 푼 실제 위치다.
    expect(viaChain).toMatchObject({
      ok: true,
      snapshot: {
        content: "내용",
        file: { path: path.join("data", "deep", "a.md") },
      },
    });
    await folders.step("WORKSPACE_PREPARE", () =>
      symlink("data/none.md", path.join(shared, "dangling.md"))
    );
    expect(await read(root, "dangling.md")).toEqual(refusal("file_not_found"));
  }
);

it(
  "names a link loop instead of reporting a missing file",
  needs(links),
  async () => {
    const { root, shared } = await folder();
    await folders.step("WORKSPACE_PREPARE", async () => {
      await symlink("b.md", path.join(shared, "a.md"));
      await symlink("a.md", path.join(shared, "b.md"));
    });
    expect(await read(root, "a.md")).toEqual(refusal("link_loop"));
    await folders.step("WORKSPACE_PREPARE", () =>
      symlink(".", path.join(shared, "self"))
    );
    expect(await read(root, "self/self/a.md")).toEqual(refusal("link_loop"));
  }
);

it("treats a name too long for the file system as no file", async () => {
  const { root } = await folder();
  expect(await read(root, `${"가".repeat(200)}.md`)).toEqual(
    refusal("file_not_found")
  );
});
