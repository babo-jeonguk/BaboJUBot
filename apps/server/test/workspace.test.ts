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
import {
  featureGaps,
  filesBase,
  folderOwner,
  remove,
  removeRetries,
} from "./files-volume.ts";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceIdentityError, Workspaces } from "../src/workspace.ts";
import { unused } from "./stand-ins.ts";
import {
  acquireTreeCall,
  allOwned,
  ownedTreeCall,
  pinnedReadMs,
  readTestMs,
  workspaceFolderMs,
} from "./support.ts";
import { testFolders } from "@babojubot/process/testing";

/**
 * 공용 실행(`runTree`)의 결과를 갈음한다. 정확히 그 폴더(`at`, 그 시험 root의 `organizations` 실제 경로)에서 도는 실행만 `result`로
 * 갈음하고 그 폴더를 `ranAt`에 남긴다. 비어 있거나 다른 폴더의 실행은 실제로 돈다(#286). 상한에 닿아 끈 명령은 끈 이유(`stopped`)와 그
 * 트리를 끝낸 신호를 함께 가질 수 있다. 두 값을 함께 가진 결과를 주입해 둘 다 남는지 본다(#286 리뷰 1회차 STD-2).
 */
const tree = vi.hoisted(() => ({
  fault: undefined as
    undefined | { at: string; result: () => unknown; ranAt: string[] },
}));
vi.mock("@babojubot/process", async (importOriginal) => {
  const real = await importOriginal<typeof import("@babojubot/process")>();
  return {
    ...real,
    runTree: (...args: Parameters<typeof real.runTree>) => {
      const { fault } = tree;
      const [{ cwd }] = args;
      if (fault?.at !== cwd) return real.runTree(...args);
      fault.ranAt.push(cwd);
      return Promise.resolve(fault.result());
    },
  };
});
/** 상한에 닿아 끈 트리의 결과: 끈 이유와 끝낸 신호를 함께 가진다. */
const stoppedBySignal = () => ({
  started: true,
  code: null,
  signal: "SIGKILL",
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
  stopped: "limit",
});

// 진행 중인 덧붙이기와 읽기(`acquire`)가 모두 끝난 것을 확인한 뒤에만 폴더를 지운다. 확인하지 못하면 폴더를 남기고 그 실패를 알린다.
// 정리 실패는 hook 오류로 따로 보고되어 시험의 단언 실패를 가리지 않는다.
const folders = testFolders(afterEach, folderOwner);

// 링크를 만들 수 없는 파일 시스템(FAT32)에서는 링크가 필요한 시험을 건너뛴다. 그 볼륨의 링크 없는 경계 사례는
// workspace-cases.test.ts가 같은 볼륨에서 돌고, 링크 사례는 적용 불가로 결과표에 남는다.
const lacks = await featureGaps();
const withLinks = it.skipIf(lacks.symlink !== "");
const withHardLinks = it.skipIf(lacks.hardLink !== "");
const org = "organization-one";
async function folder() {
  const root = await folders.within(
    folders.make("babojubot-workspace-", filesBase()),
    workspaceFolderMs,
    "the workspace folder was not made"
  );
  // 시험이 거는 읽는 프로세스 결함은 그 폴더를 읽는 호출이 끝난 것을 확인한 뒤에 끈다(끄기를 읽기보다 먼저 맡긴다).
  folders.own(async () => {
    tree.fault = undefined;
  }, "turning the file reader fault off");
  const shared = path.join(root, "organizations", org, "shared");
  await mkdir(shared, { recursive: true });
  await writeFile(
    path.join(shared, "..", "workspace-identity.json"),
    JSON.stringify({ version: 1, organizationId: org })
  );
  return { root, shared };
}
/** 읽기의 획득. 소유자에 등록한 뒤 시작해, 시험이 끊겨도 정리가 그 끝(읽는 프로세스 포함)을 확인한 뒤 폴더를 지운다. */
const acquiredRead = (root: string, relative: string) =>
  acquireTreeCall(
    folders,
    () => new Workspaces(root, unused("db")).readArtifact(org, relative),
    "a read of the data folder",
    pinnedReadMs
  );
/** 읽기의 결과. 획득을 끝 확인 시한과 같은 이름의 상한(`pinnedReadMs`)으로 기다린다. */
const read = (root: string, relative: string) =>
  ownedTreeCall(
    folders,
    () => new Workspaces(root, unused("db")).readArtifact(org, relative),
    `the read of ${relative}`,
    pinnedReadMs
  );
/**
 * 읽기가 기대한 대로 거절하기를 소유자의 `rejection`으로 받는다(받은 거절은 정리가 다시 알리지 않는다). 기대한 길은 읽는 프로세스가 제품
 * 상한(`pinnedReadLimitMs`) 안에 끝나 서버가 거절하는 것이고, 그 끝을 받아 거절하기까지의 몫(서버 작업 하나, `eventuallyMs`)을 더한다
 * (`pinnedReadMs`, 읽기 획득의 끝 확인 시한과 같은 이름).
 * 실제 읽는 프로세스가 상한에 닿는 길은 기대한 거절이 아니라 시험이 그 문구로 실패하고, 끝나지 않은 트리는 정리가 확인한다.
 */
const refusedRead = (root: string, relative: string) =>
  folders.rejection(
    acquiredRead(root, relative),
    pinnedReadMs,
    "the read did not fail"
  );
/** 받은 파일의 본문. 거부됐으면 실패한다. */
const content = async (root: string, relative: string) => {
  // 받는 길도 거절 길(`refusedRead`)과 같은 상한으로 기다린다(`read`).
  const result = await read(root, relative);
  if (!result.ok) throw new Error(`${relative} was refused: ${result.refusal}`);
  return result.snapshot.content;
};
const refusal = (refusal: string) => ({ ok: false, refusal });

withLinks(
  "accepts a data folder reached through a symbolic link",
  async () => {
    const { root, shared } = await folder();
    await writeFile(path.join(shared, "a.md"), "내용");
    const linked = await folders.within(
      folders.acquire(
        () => symlink(root, `${root}-link`).then(() => `${root}-link`),
        "remove folder",
        "a link to the data folder",
        { startMs: workspaceFolderMs }
      ),
      workspaceFolderMs,
      "a link to the data folder was not made"
    );
    expect(await content(linked, "a.md")).toBe("내용");
  },
  readTestMs(1, 2)
);

withLinks(
  "accepts an organizations folder kept on another disk through a link",
  async () => {
    const { root, shared } = await folder();
    await writeFile(path.join(shared, "a.md"), "내용");
    const moved = await folders.within(
      folders.acquire(
        () =>
          rename(path.join(root, "organizations"), `${root}-moved`).then(
            () => `${root}-moved`
          ),
        "remove folder",
        "the organizations folder moved out",
        { startMs: workspaceFolderMs }
      ),
      workspaceFolderMs,
      "the organizations folder moved out was not made"
    );
    await symlink(moved, path.join(root, "organizations"));
    expect(await content(root, "a.md")).toBe("내용");
  },
  readTestMs(1, 2)
);

// 조직 폴더 자체가 다른 조직을 가리키면 그 안에서 경로를 비교해도 소용없다. 경계는 데이터 폴더에서 정한다.
// 서버가 만든 폴더 배치가 어긋난 것이라 에이전트가 고칠 경로 문제가 아니다(PR #131 리뷰 S1).
withLinks.each(["shared", "."])(
  "refuses another organization's files when the organization's %s folder is replaced by a link",
  async (replaced) => {
    const { root, shared } = await folder();
    const other = path.join(
      root,
      "organizations",
      "organization-two",
      "shared"
    );
    await mkdir(other, { recursive: true });
    await writeFile(
      path.join(other, "..", "workspace-identity.json"),
      JSON.stringify({ version: 1, organizationId: "organization-two" })
    );
    await writeFile(path.join(other, "secret.md"), "다른 조직");
    // 폴더 지우기는 저마다 지우기 시한(`remove`, `removeRetries.removeTimeoutMs`) 안에 끝나지 않으면 그 폴더를 밝혀 실패한다.
    await remove(folders, shared);
    if (replaced === "shared") await symlink(other, shared);
    else {
      await remove(folders, path.dirname(shared));
      await symlink(path.dirname(other), path.dirname(shared));
    }
    expect(await refusedRead(root, "secret.md")).toBeInstanceOf(
      WorkspaceIdentityError
    );
  },
  // 폴더 지우기 둘(조직 폴더를 바꾸는 경우)
  readTestMs(1) + 2 * removeRetries.removeTimeoutMs
);

// 온전한 다른 조직의 폴더가 이 이름으로 옮겨져도 폴더가 자기 ID를 말하므로 구별된다.
// 읽는 프로세스를 상한에서 끈 것은 서버 쪽 문제다. 끈 이유와 끝낸 신호를 함께 남긴다(#286 리뷰 1회차 STD-2).
it(
  "names both why the file reader was stopped and the signal that ended it",
  async () => {
    const { root } = await folder();
    const fault = {
      at: await realpath(path.join(root, "organizations")),
      result: stoppedBySignal,
      ranAt: [] as string[],
    };
    tree.fault = fault;
    expect(await refusedRead(root, "notes.md")).toMatchObject({
      message: expect.stringContaining(
        "file reader was stopped at its limit limit (signal SIGKILL)"
      ),
    });
    expect(fault.ranAt).toEqual([fault.at]);
  },
  readTestMs(1)
);

it(
  "refuses another organization's real folder moved to this organization's name",
  async () => {
    const { root, shared } = await folder();
    const mine = path.dirname(shared);
    const other = path.join(root, "organizations", "organization-two");
    await mkdir(path.join(other, "shared"), { recursive: true });
    await writeFile(
      path.join(other, "workspace-identity.json"),
      JSON.stringify({ version: 1, organizationId: "organization-two" })
    );
    await writeFile(path.join(other, "shared", "secret.md"), "다른 조직");
    await rename(mine, `${mine}-kept`);
    await rename(other, mine);
    expect(await refusedRead(root, "secret.md")).toBeInstanceOf(
      WorkspaceIdentityError
    );
  },
  readTestMs(1)
);

it.each([
  ["missing", null],
  ["unreadable", "{broken"],
  ["for another organization", JSON.stringify({ organizationId: "other" })],
])(
  "refuses a folder whose mark is %s",
  async (_name, content) => {
    const { root, shared } = await folder();
    await writeFile(path.join(shared, "a.md"), "내용");
    const marker = path.join(shared, "..", "workspace-identity.json");
    if (content === null) await rm(marker);
    else await writeFile(marker, content);
    expect(await refusedRead(root, "a.md")).toBeInstanceOf(
      WorkspaceIdentityError
    );
  },
  readTestMs(1)
);

withLinks(
  "refuses a mark reached through a link",
  async () => {
    const { root, shared } = await folder();
    await writeFile(path.join(shared, "a.md"), "내용");
    const marker = path.join(shared, "..", "workspace-identity.json");
    await writeFile(
      path.join(root, "elsewhere.json"),
      JSON.stringify({ organizationId: org })
    );
    await rm(marker);
    await symlink(path.join(root, "elsewhere.json"), marker);
    expect(await refusedRead(root, "a.md")).toBeInstanceOf(
      WorkspaceIdentityError
    );
  },
  readTestMs(1)
);

it(
  "accepts a folder restored by copying, and a data folder that moved",
  async () => {
    const { root, shared } = await folder();
    await writeFile(path.join(shared, "a.md"), "내용");
    const organizations = path.join(root, "organizations");
    await cp(organizations, `${organizations}-copy`, { recursive: true });
    await remove(folders, organizations);
    await rename(`${organizations}-copy`, organizations);
    const moved = await folders.within(
      folders.acquire(
        () => rename(root, `${root}-moved`).then(() => `${root}-moved`),
        "remove folder",
        "the data folder moved",
        { startMs: workspaceFolderMs }
      ),
      workspaceFolderMs,
      "the data folder moved was not made"
    );
    expect(await content(moved, "a.md")).toBe("내용");
  },
  // 폴더 단계 넷(폴더 만들기·복사·되돌린 이름·옮긴 데이터 폴더)과 지우기 하나(`remove`)
  readTestMs(1, 4) + removeRetries.removeTimeoutMs
);

withLinks(
  "accepts a link that stays inside the folder and refuses one that leaves",
  async () => {
    const { root, shared } = await folder();
    await writeFile(path.join(shared, "a.md"), "내용");
    await symlink(path.join(shared, "a.md"), path.join(shared, "inner.md"));
    expect(await content(root, "inner.md")).toBe("내용");
    await writeFile(path.join(root, "outside.md"), "밖");
    await symlink(path.join(root, "outside.md"), path.join(shared, "out.md"));
    // 밖을 가리키는 두 경로는 서로 기대지 않아 함께 읽는다(한 단계, 답마다 경로를 붙여 비교한다).
    const outside = ["out.md", "../../../outside.md"];
    expect(
      await allOwned(
        outside.map(async (requested) => [
          requested,
          await read(root, requested),
        ])
      )
    ).toEqual(
      outside.map((requested) => [requested, refusal("path_outside_folder")])
    );
  },
  readTestMs(2)
);

withHardLinks(
  "refuses a hard link because it can reach another organization's file",
  async () => {
    const { root, shared } = await folder();
    await writeFile(path.join(root, "outside.md"), "밖");
    await link(path.join(root, "outside.md"), path.join(shared, "hard.md"));
    expect(await read(root, "hard.md")).toEqual(refusal("hard_link_refused"));
  },
  readTestMs(1)
);

/** 쓰는 동안 읽기 시험이 차례로 읽는 횟수(한 차례는 함께 읽는 다섯 번). */
const appendingReadWaves = 4;
it(
  "takes what a file holds now even if it is still being written",
  async () => {
    const { root, shared } = await folder();
    const file = path.join(shared, "run.log");
    await writeFile(file, "시작\n");
    keepAppending(folders, file, "더\n");
    // 쓰는 동안 다른 순간들의 파일을 열도록 읽기 스무 번을 네 차례에 나눠 읽는다. 한 차례의 다섯 읽기는 서로 기대지 않아 함께
    // 읽는다(한 단계).
    for (let wave = 0; wave < appendingReadWaves; wave++)
      for (const text of await allOwned(
        Array.from({ length: 5 }, () => content(root, "run.log"))
      ))
        expect(text.length).toBeGreaterThan(0);
  },
  readTestMs(appendingReadWaves)
);

// #124: 에이전트가 스스로 고칠 수 있게 거부마다 이유가 다르다. 경로는 에이전트의 작업 폴더(조직 공유 폴더) 기준이다.
it(
  "tells why a path is refused",
  async () => {
    const { root, shared } = await folder();
    await writeFile(path.join(shared, "a.md"), "내용");
    await mkdir(path.join(shared, "directory"));
    await writeFile(
      path.join(shared, "big.bin"),
      Buffer.alloc(10 * 1024 * 1024 + 1)
    );
    // 작업 폴더의 이름을 한 번 더 붙인 경로(#103 시연의 실수)는 없는 파일이다.
    const expected: [string, string][] = [
      ["shared/a.md", "file_not_found"],
      ["missing.md", "file_not_found"],
      ["a.md/inner.md", "file_not_found"],
      ["directory", "not_regular_file"],
      [".", "not_regular_file"],
      ["big.bin", "file_too_large"],
    ];
    // 읽기끼리는 서로 기대지 않아 함께 읽는다(한 단계, 답마다 경로를 붙여 비교한다).
    expect(
      await allOwned(
        expected.map(async ([requested]) => [
          requested,
          await read(root, requested),
        ])
      )
    ).toEqual(
      expected.map(([requested, reason]) => [requested, refusal(reason)])
    );
  },
  readTestMs(1)
);

// 셸에서 흔히 쓰는 절대 경로도 작업 폴더 안을 가리키면 받는다. 경계는 실제 경로로 정하므로 밖은 그대로 거부한다.
withLinks(
  "accepts an absolute path inside the working folder and refuses one outside",
  async () => {
    const { root, shared } = await folder();
    await writeFile(path.join(shared, "a.md"), "내용");
    await writeFile(path.join(root, "outside.md"), "밖");
    // 안과 밖의 읽기는 서로 기대지 않아 함께 읽는다(한 단계).
    const [inside, outside] = await allOwned([
      read(root, path.join(shared, "a.md")),
      read(root, path.join(root, "outside.md")),
    ]);
    expect(inside).toMatchObject({ ok: true, snapshot: { content: "내용" } });
    expect(outside).toEqual(refusal("path_outside_folder"));
    // 데이터 폴더를 링크로 가리켜도 작업 폴더 경로는 그 링크 아래로 보인다.
    const linked = await folders.within(
      folders.acquire(
        () => symlink(root, `${root}-link`).then(() => `${root}-link`),
        "remove folder",
        "a link to the data folder",
        { startMs: workspaceFolderMs }
      ),
      workspaceFolderMs,
      "a link to the data folder was not made"
    );
    expect(
      await content(
        linked,
        path.join(linked, "organizations", org, "shared", "a.md")
      )
    ).toBe("내용");
  },
  readTestMs(2, 2)
);

// 링크 뒤의 `..`는 운영체제가 여는 것과 같은 파일을 고른다. Linux·macOS는 링크를 따라간 자리에서 올라가고,
// Windows는 경로의 `..`를 글자로 줄여 연다(Win32). 절대 경로를 서버가 글자로 먼저 줄이면 Linux·macOS에서 다른 파일이 된다(PR #131 리뷰 3회차 P5).
withLinks(
  "registers the file the operating system opens for `..` after a link, in relative and absolute paths and link targets",
  async () => {
    const { root, shared } = await folder();
    await mkdir(path.join(shared, "data", "deep"), { recursive: true });
    await writeFile(path.join(shared, "target.md"), "WRONG");
    await writeFile(path.join(shared, "data", "target.md"), "INTENDED");
    await symlink(path.join("data", "deep"), path.join(shared, "link"));
    const relative = `link${path.sep}..${path.sep}target.md`;
    const absolute = `${shared}${path.sep}${relative}`;
    await symlink(absolute, path.join(shared, "absolute.md"));
    await symlink(relative, path.join(shared, "relative.md"));
    const requests = [relative, absolute, "absolute.md", "relative.md"];
    for (const requested of requests)
      expect(
        await readFile(
          path.isAbsolute(requested)
            ? requested
            : `${shared}${path.sep}${requested}`,
          "utf8"
        ),
        requested
      ).toBe(process.platform === "win32" ? "WRONG" : "INTENDED");
    // 우리 읽기끼리는 서로 기대지 않아 함께 읽는다(한 단계, 답마다 경로를 붙여 비교한다).
    expect(
      await allOwned(
        requests.map(async (requested) => [
          requested,
          await content(root, requested),
        ])
      )
    ).toEqual(
      requests.map((requested) => [
        requested,
        process.platform === "win32" ? "WRONG" : "INTENDED",
      ])
    );
  },
  readTestMs(1)
);

// 경로 끝의 구분자·`.`·겹친 구분자 같은 표기도 운영체제와 같게 다룬다. 운영체제가 열지 못하면 거부하고, 열면 같은 내용이다.
// Linux·macOS는 파일 뒤에 `/`나 `/.`가 남으면 폴더가 아니므로 열 수 없다(ENOTDIR, PR #131 리뷰 4회차 P7). Windows는 입력한 경로의 끝 구분자는 떼고 열지만, 끝이 구분자인 링크 대상은 열지 못한다.
withLinks(
  "treats the spelling of a path the way the operating system does",
  async () => {
    const { root, shared } = await folder();
    const sep = path.sep;
    await mkdir(path.join(shared, "dir"));
    await writeFile(path.join(shared, "report.md"), "CONTENT");
    await writeFile(path.join(shared, "dir", "a.md"), "A");
    await symlink(`report.md${sep}.`, path.join(shared, "alias.md"));
    await symlink(`report.md${sep}`, path.join(shared, "alias-slash.md"));
    await symlink(`dir${sep}`, path.join(shared, "dir-link"));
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
    // 어긋난 표기를 한 번에 모두 보인다. 우리 읽기끼리는 서로 기대지 않아 함께 읽는다(한 단계).
    const results = await allOwned(
      cases.map((requested) => read(root, requested))
    );
    const mismatches: string[] = [];
    for (const [index, requested] of cases.entries()) {
      const opened = await readFile(
        path.isAbsolute(requested) ? requested : `${shared}${sep}${requested}`,
        "utf8"
      ).catch((error: NodeJS.ErrnoException) => ({ refused: error.code }));
      const result = results[index]!;
      const ours = result.ok
        ? result.snapshot.content
        : { refused: result.refusal };
      if (
        (typeof opened === "string") !== (typeof ours === "string") ||
        (typeof opened === "string" && opened !== ours)
      )
        mismatches.push(
          `${JSON.stringify(requested)}: os ${JSON.stringify(opened)}, ours ${JSON.stringify(ours)}`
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
      expect(
        await allOwned(
          passed.map(async (requested) => [
            requested,
            await read(root, requested),
          ])
        )
      ).toEqual(
        passed.map((requested) => [requested, refusal("file_not_found")])
      );
    }
  },
  readTestMs(2)
);

// Windows는 이름 하나를 다른 드라이브·장치·스트림으로 읽거나 끝의 점·공백을 떼어 읽는다(Win32). 그런 이름은 파일 시스템에 넘기기 전에
// 거부한다. 다른 드라이브를 가리키는 이름은 폴더 밖이다(Go filepath.IsLocal·os.Root, cap-std, node-tar CVE-2021-37713, PR #131 리뷰 5회차 S3).
// 끝에 공백을 붙인 ".. "는 Windows에서 위 폴더로 올라가므로 이것도 막는다. Linux·macOS에서는 모두 보통 파일 이름이다.
withLinks(
  "refuses names Windows reads as another drive, a device, a stream or a shortened name, and keeps them as plain names elsewhere",
  async () => {
    const { root, shared } = await folder();
    const sep = path.sep;
    await mkdir(path.join(shared, "dir"));
    await writeFile(path.join(shared, "report.md"), "CONTENT");
    await writeFile(path.join(root, "organizations", "secret.md"), "SECRET");
    if (process.platform === "win32") {
      await symlink("D:outside.md", path.join(shared, "drive-link.md"));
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
      // 읽기끼리는 서로 기대지 않아 함께 읽는다(한 단계, 답마다 이름을 붙여 비교한다).
      expect(
        await allOwned(
          expected.map(async ([requested]) => [
            requested,
            await read(root, requested),
          ])
        )
      ).toEqual(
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
      for (const name of names) await writeFile(path.join(shared, name), name);
      // 읽기끼리는 서로 기대지 않아 함께 읽는다(한 단계, 답마다 이름을 붙여 비교한다).
      expect(
        await allOwned(
          names.map(async (name) => [name, await read(root, name)])
        )
      ).toMatchObject(
        names.map((name) => [
          name,
          { ok: true, snapshot: { file: { name, size: name.length } } },
        ])
      );
    }
  },
  readTestMs(2)
);

// 절대 경로의 작업 폴더 부분은 이름 그대로 같아야 한다. 그 안에 `..`를 섞어 돌아오는 드문 경로는 폴더 밖으로 본다.
// Windows는 운영체제처럼 글자로 먼저 줄이므로 작업 폴더 안의 파일이다.
it(
  "refuses an absolute path that wanders out of the working folder part and back, except on Windows",
  async () => {
    const { root, shared } = await folder();
    await writeFile(path.join(shared, "a.md"), "내용");
    const back = [shared, "..", "shared", "a.md"].join(path.sep);
    if (process.platform === "win32")
      expect(await content(root, back)).toBe("내용");
    else expect(await read(root, back)).toEqual(refusal("path_outside_folder"));
  },
  readTestMs(1)
);

// PR #131 리뷰 S1: 작업 폴더 밖은 그곳에 무엇이 있는지 보지 않고 거부한다. 있든 없든, 링크로 가리키든 같은 응답이다.
withLinks(
  "refuses every path outside the working folder the same way, whether or not something is there",
  async () => {
    const { root, shared } = await folder();
    await writeFile(path.join(root, "outside.md"), "밖");
    await mkdir(path.join(root, "outside-dir"));
    const outside = [
      "../../../outside.md",
      "../../../missing.md",
      "../workspace-identity.json",
      "../nothing.md",
      path.join(root, "outside.md"),
      path.join(root, "missing.md"),
      path.join(root, "missing-dir", "x.md"),
    ];
    // 읽기끼리는 서로 기대지 않아 함께 읽는다(한 단계, 답마다 경로를 붙여 비교한다).
    const refusedAll = async (requests: string[]) =>
      expect(
        await allOwned(
          requests.map(async (requested) => [
            requested,
            await read(root, requested),
          ])
        )
      ).toEqual(
        requests.map((requested) => [requested, refusal("path_outside_folder")])
      );
    await refusedAll(outside);
    // 밖을 가리키는 링크도 대상이 있든 없든 같다. 폴더를 가리키는 링크를 거쳐도 같다.
    await symlink(
      path.join(root, "outside.md"),
      path.join(shared, "to-file.md")
    );
    await symlink(
      path.join(root, "missing.md"),
      path.join(shared, "to-none.md")
    );
    await symlink(path.join(root, "outside-dir"), path.join(shared, "to-dir"));
    await symlink("../../../missing-dir", path.join(shared, "to-none-dir"));
    await refusedAll([
      "to-file.md",
      "to-none.md",
      "to-dir/x.md",
      "to-none-dir/x.md",
    ]);
  },
  readTestMs(2)
);

withLinks(
  "follows links that stay inside, including relative and chained ones",
  async () => {
    const { root, shared } = await folder();
    await mkdir(path.join(shared, "data", "deep"), { recursive: true });
    await writeFile(path.join(shared, "data", "deep", "a.md"), "내용");
    await symlink("data/deep", path.join(shared, "short"));
    await symlink("short/a.md", path.join(shared, "chain.md"));
    await symlink(path.join(shared, "chain.md"), path.join(shared, "abs.md"));
    // 두 읽기는 서로 기대지 않아 함께 읽는다(한 단계).
    const [viaShort, viaChain] = await allOwned([
      read(root, "short/a.md"),
      read(root, "abs.md"),
    ]);
    expect(viaShort).toMatchObject({ ok: true, snapshot: { content: "내용" } });
    // 남는 경로는 링크를 푼 실제 위치다.
    expect(viaChain).toMatchObject({
      ok: true,
      snapshot: {
        content: "내용",
        file: { path: path.join("data", "deep", "a.md") },
      },
    });
    // 링크가 가리키는 곳에 없는 파일은 그대로 없는 파일이다.
    await symlink("data/none.md", path.join(shared, "dangling.md"));
    expect(await read(root, "dangling.md")).toEqual(refusal("file_not_found"));
  },
  readTestMs(2)
);

// PR #131 리뷰 P2: 돌고 도는 링크는 없는 파일이 아니라 링크 문제로 알린다.
withLinks(
  "names a link loop",
  async () => {
    const { root, shared } = await folder();
    await symlink("b.md", path.join(shared, "a.md"));
    await symlink("a.md", path.join(shared, "b.md"));
    expect(await read(root, "a.md")).toEqual(refusal("link_loop"));
    await symlink(".", path.join(shared, "self"));
    expect(await read(root, "self/self/a.md")).toEqual(refusal("link_loop"));
  },
  readTestMs(2)
);

it(
  "treats a name too long for the file system as no file",
  async () => {
    const { root } = await folder();
    expect(await read(root, `${"가".repeat(200)}.md`)).toEqual(
      refusal("file_not_found")
    );
  },
  readTestMs(1)
);
