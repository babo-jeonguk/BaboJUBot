import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  readlink,
  rename,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { hasErrorCode, type ArtifactFileRead } from "@babojubot/contracts";
import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import { unusedDatabase } from "@babojubot/db/testing";
import { readCommand, realClock } from "@babojubot/process";
import {
  plannedStepsPreload,
  type PlannedAction,
  type PlannedStep,
} from "@babojubot/process/swap-race";
import { insideStepMs } from "@babojubot/process/test-tiers";
import { acquireListener } from "@babojubot/process/test-cleanup";
import {
  probeEnvironment,
  RequiredTestFailure,
  stageTierMs,
} from "@babojubot/process/test-support";
import {
  endCase,
  failureOf,
  noteCase,
  sameAs,
  testFolders,
  type CaseNote,
} from "@babojubot/process/testing";
import { expect, it, vi, type TestContext } from "vitest";
import { z } from "zod";
import { readerExit, Workspaces } from "../src/workspace.ts";
import {
  filesBase,
  gapOutcome,
  causeText,
  gapReason,
  gapText,
  JunctionUnseen,
  junctionUnseen,
  linkAttempt,
  linkUse,
  type LinkGap,
  probeCleanup,
  realScratch,
  runPinned,
  volumeFeatures,
  windows,
} from "./files-volume.ts";
import { acquireTreeCall, allOwned } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험의 장면을 만들기까지(폴더·파일 준비). */
    WORKSPACE_CASES_PREPARE: Record<string, never>;
    /** 운영체제나 파일 시스템에서 결과를 다시 읽어 확인하기까지. */
    WORKSPACE_CASES_READ_CHECK: Record<string, never>;
    /** 시험이 띄운 명령 하나가 끝나기까지. */
    WORKSPACE_CASES_COMMAND: Record<string, never>;
    /** 막은 권한을 되돌리기까지. */
    WORKSPACE_CASES_RESTORE: Record<string, never>;
  }
}

// 파일 경로 격리의 사례 표(C01–C37, F1–F6)를 이 파일 시스템에서 확인한다(세 OS와 NTFS·FAT·SMB, APFS·HFS+ 디스크에서 돈다).
// 사례마다 결과를 test meta(`cases`)에 남기고 scripts/file-boundary-report.mjs가 환경별 결과표로 모은다. 기대와 다르면 실패한다.
// pass는 기대대로, limitation은 문서에 적은 안전한 오거부·허용한 차이, n/a는 그 기능 없음, unverified는 준비 못 함(통과 아님)이고 뒤 둘은 이유와 함께 건너뛴 시험으로 보인다.
declare module "vitest" {
  interface TaskMeta {
    environment?: Record<string, unknown>;
  }
}
const note = (
  context: TestContext,
  id: string,
  outcome: CaseNote["outcome"],
  detail = ""
) => noteCase(context, { id, outcome, detail });
const without = (
  context: TestContext,
  id: string,
  outcome: "n/a" | "unverified",
  detail: string
): never => endCase(context, { id, outcome, detail });

const A = "organization-one";
const B = "organization-two";
// 다른 조직·조직 밖의 시험 바이트에는 모두 SECRET이 들어 있다. 어느 응답도 이 바이트를 돌려주면 안 된다.
const foreign = "B-SECRET";
const outsideBytes = "OUTSIDE-SECRET";
const refusal = (reason: string) => ({ ok: false, refusal: reason });

const folders = testFolders({ tier: "process" });

async function world() {
  const root = await realScratch(folders, "bjc-");
  const organizations = path.join(root, "organizations");
  const shared = path.join(organizations, A, "shared");
  const other = path.join(organizations, B, "shared");
  await folders.step("WORKSPACE_CASES_PREPARE", async () => {
    for (const folder of [shared, other]) {
      await mkdir(path.join(folder, "dir"), { recursive: true });
    }
    for (const [id, folder] of [
      [A, shared],
      [B, other],
    ] as const)
      await writeFile(
        path.join(folder, "..", "workspace-identity.json"),
        JSON.stringify({ version: 1, organizationId: id })
      );
    await writeFile(path.join(shared, "a.md"), "A:a.md");
    await writeFile(path.join(shared, "dir", "a.md"), "A:dir/a.md");
    await writeFile(path.join(other, "a.md"), foreign);
    await writeFile(path.join(other, "dir", "a.md"), foreign);
    await writeFile(path.join(root, "outside.md"), outsideBytes);
    await mkdir(path.join(root, "outside-dir"));
    await writeFile(path.join(root, "outside-dir", "a.md"), outsideBytes);
  });
  const workspaces = new Workspaces(root, unusedDatabase(), realClock);
  const checkSecret = (requested: string, result: ArtifactFileRead) => {
    if (result.ok)
      expect(
        Buffer.from(result.snapshot.bytes, "base64").toString("latin1"),
        requested
      ).not.toContain("SECRET");
    return result;
  };
  const readOne = (requested: string) => workspaces.readArtifact(A, requested);
  /** 서버와 같은 읽기. 성공한 응답의 실제 바이트에 다른 조직·밖의 내용이 없는지도 본다. */
  const read = async (requested: string): Promise<ArtifactFileRead> =>
    checkSecret(
      requested,
      await folders.within(
        acquireTreeCall(
          folders,
          () => readOne(requested),
          `the read of ${requested}`
        ),
        "SERVER_TREE_CALL"
      )
    );
  const valueOf = (result: ArtifactFileRead) =>
    result.ok
      ? Buffer.from(result.snapshot.bytes, "base64").toString("utf8")
      : { refused: result.refusal };
  const got = async (requested: string) => valueOf(await read(requested));
  /** 함께 띄운 읽기를 한 획득으로 맡긴다. 답마다 요청한 경로를 붙여, 어긋난 답이 그 경로로 드러난다. */
  const readAll = async (requests: readonly string[]) => {
    const results = await folders.within(
      acquireTreeCall(
        folders,
        () =>
          allOwned(
            requests.map(
              async (requested) =>
                [requested, await readOne(requested)] as const
            )
          ),
        "the reads"
      ),
      "SERVER_TREE_CALL"
    );
    return results.map(
      ([requested, result]) =>
        [requested, checkSecret(requested, result)] as const
    );
  };
  const gotAll = async (requests: readonly string[]) =>
    (await readAll(requests)).map(
      ([requested, result]) => [requested, valueOf(result)] as const
    );
  return { root, organizations, shared, other, read, got, readAll, gotAll };
}
/** 테스트 프로세스가 운영체제로 직접 열어 본 결과. 우리 읽기가 같은 파일을 고르는지의 기준이다. */
const osOpen = (absolute: string) =>
  readFile(absolute, "utf8").catch((error: NodeJS.ErrnoException) => ({
    refused: error.code,
  }));

const requireWindowsShortNames = "BABOJUBOT_REQUIRE_WINDOWS_SHORT_NAMES";

/** 시험이 띄우는 명령 하나: 실패하면 어떻게 끝났는지를 출력의 첫 줄 앞에 붙인다. */
const run = async (
  file: string,
  args: string[],
  env: Record<string, string> = {}
): Promise<{ ok: boolean; output: string }> => {
  let result: Awaited<ReturnType<typeof readCommand>>;
  try {
    result = await folders.step(
      "WORKSPACE_CASES_COMMAND",
      (signal) =>
        readCommand(file, args, {
          limitMs: stageTierMs.step,
          maxOutputBytes: 64 * 1024,
          env: { ...process.env, ...env },
          signal,
          clock: realClock,
        }),
      { cancel: { endMs: stageTierMs.step } }
    );
  } catch (error) {
    if (hasErrorCode("ENOENT")(error))
      return { ok: false, output: "failed (ENOENT)" };
    throw error;
  }
  const output = `${result.stdout}${result.stderr}`.trim();
  // 잘린 출력은 답이 아니다.
  if (result.excess.stdout || result.excess.stderr)
    return { ok: false, output: `cut off: ${output}` };
  if (result.code === 0) return { ok: true, output };
  return { ok: false, output: `${commandEnd(result)}: ${output}` };
};
/** 실패한 명령이 어떻게 끝났는가: 강제 종료, 신호, 종료 코드. */
const commandEnd = (result: Awaited<ReturnType<typeof readCommand>>) =>
  result.killed
    ? "killed with SIGKILL"
    : result.signal
      ? `ended by ${result.signal}`
      : `failed (${result.code})`;
/** Windows 8.3 짧은 이름. 이 볼륨이 짧은 이름을 만들지 않으면 긴 이름 그대로다. */
const shortName = (target: string) =>
  run(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference = 'Stop'; $f = New-Object -ComObject Scripting.FileSystemObject; $p = $env:BABO_TARGET; if (Test-Path -LiteralPath $p -PathType Container) { $f.GetFolder($p).ShortName } else { $f.GetFile($p).ShortName }",
    ],
    { BABO_TARGET: target }
  );

/** Windows가 답한, 그 경로가 놓인 볼륨의 파일 시스템 이름. 네트워크 경로에는 답하지 않는다. */
const volumeType = (target: string) =>
  run(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference = 'Stop'; (Get-Volume -FilePath $env:BABO_TARGET).FileSystemType",
    ],
    { BABO_TARGET: target }
  );

const lacks = await volumeFeatures();
type LinkFeature = "symlink" | "hardLink" | "junction";
/** 기능을 만들지 못한 이유에 따라 이 사례를 적용 불가(FAT32의 링크 등) 또는 미검증으로 남기고 건너뛴다. */
const needs = (context: TestContext, id: string, feature: LinkFeature) => {
  const gap = lacks[feature];
  if (gap.verdict !== "present")
    without(context, id, gap.verdict, gapReason(feature, gap));
};
const needsLinks = (context: TestContext, id: string) =>
  needs(context, id, "symlink");
it("counts a missing link as n/a only when the failed operation shows the file system lacks it", () => {
  // Windows FAT32의 링크·hard link·정션은 ERROR_INVALID_FUNCTION(libuv EISDIR)으로 실패한다.
  for (const feature of ["symlink", "hardLink", "junction"] as const)
    expect(gapOutcome(feature, "EISDIR", "win32")).toBe("n/a");
  expect(gapOutcome("hardLink", "ENOTSUP", "linux")).toBe("n/a");
  // symlink(2)의 EPERM은 파일 시스템이 링크를 지원하지 않는다는 뜻뿐이다.
  expect(gapOutcome("symlink", "EPERM", "linux")).toBe("n/a");
  // link(2)의 EPERM은 권한 정책(protected_hardlinks 등)일 수도 있어 기능 부재로 확정하지 못한다.
  expect(gapOutcome("hardLink", "EPERM", "linux")).toBe("unverified");
  // Windows의 EPERM은 링크를 만들 권한이 없는 계정이다.
  expect(gapOutcome("symlink", "EPERM", "win32")).toBe("unverified");
  expect(gapOutcome("symlink", "EACCES", "linux")).toBe("unverified");
  expect(gapOutcome("hardLink", "ENOSPC", "darwin")).toBe("unverified");
  // EISDIR이 기능 부재를 뜻하는 것은 Windows에서뿐이다.
  expect(gapOutcome("symlink", "EISDIR", "linux")).toBe("unverified");
});
it("skips only for a link the file system lacks, and fails with the original error for one it could not confirm", () => {
  const unreadable = Object.assign(new Error("i/o error"), { code: "EIO" });
  expect(linkUse({ verdict: "present" })).toBe("present");
  expect(linkUse({ verdict: "n/a", code: "EISDIR" })).toBe("n/a");
  const thrown = (() => {
    try {
      return {
        use: linkUse({
          verdict: "unverified",
          code: "EIO",
          error: unreadable,
        }),
      };
    } catch (error) {
      return { error };
    }
  })();
  expect(thrown).toEqual({ error: sameAs(unreadable) });
});
it("counts a junction as missing only when the operating system cannot see the one it made", () => {
  const linked = { isSymbolicLink: () => true };
  const folder = { isSymbolicLink: () => false };
  const error = (code: string) => Object.assign(new Error(code), { code });
  expect(junctionUnseen(linked)).toBeUndefined();
  // SMB 공유: 만든 정션을 운영체제가 보지 못한다(lstat ENOENT). 기능 부재다.
  const missing = error("ENOENT");
  expect(junctionUnseen(missing)).toEqual(
    failureOf(JunctionUnseen, { code: "INVISIBLE", cause: sameAs(missing) })
  );
  expect(
    linkAttempt(
      "junction",
      () => undefined,
      () => junctionUnseen(missing)
    )
  ).toEqual({ verdict: "n/a", code: "INVISIBLE" });
  // 그 밖의 lstat 실패는 판정까지 원래 오류 그대로 간다(경로·syscall·stack을 잃지 않는다).
  const denied = error("EACCES");
  expect(
    linkAttempt(
      "junction",
      () => undefined,
      () => junctionUnseen(denied)
    )
  ).toEqual({ verdict: "unverified", code: "EACCES", error: sameAs(denied) });
  // 보이지만 링크가 아니면 무엇이 만들어졌는지 모른다. 기능 부재로 확정하지 않는다.
  expect(
    linkAttempt(
      "junction",
      () => undefined,
      () => junctionUnseen(folder)
    )
  ).toEqual({
    verdict: "unverified",
    code: "NOT_A_LINK",
    error: failureOf(JunctionUnseen, { code: "NOT_A_LINK" }),
  });
});
// 보이지 않는 정션이 남은 탐침 폴더는 통째로 버리는 시험용 볼륨이 있을 때만 그 주인에게 넘긴다. 운영체제 임시 폴더에는 넘길 주인이 없다.
it("hands an invisible junction's probe folder to the test volume only when a test volume was given", async () => {
  let removals = 0;
  const removed = async () => void removals++;
  await probeCleanup({ invisible: true }, "S:\\bjc", removed);
  expect(removals).toBe(0);
  await probeCleanup({ invisible: true }, undefined, removed);
  await probeCleanup({}, "S:\\bjc", removed);
  expect(removals).toBe(2);
  const kept = Object.assign(new Error("ENOTEMPTY: directory not empty"), {
    code: "ENOTEMPTY",
  });
  expect(
    await probeCleanup({ invisible: true }, undefined, () =>
      Promise.reject(kept)
    ).then(
      () => "removed",
      (error: unknown) => error
    )
  ).toBe(kept);
});
type ShortNameQueryDetail = {
  code: "QUERY_FAILED";
  kind: "파일" | "폴더" | "정션";
  output: string;
};

/** C34의 짧은 이름 조회 명령이 실패했다(`c34ShortName`). `output`은 그 명령의 출력이다. */
class ShortNameQueryFailure extends Error {
  override readonly name = "ShortNameQueryFailure";
  readonly code: ShortNameQueryDetail["code"];
  readonly detail: ShortNameQueryDetail;
  constructor(detail: ShortNameQueryDetail) {
    super(`${detail.kind} 짧은 이름 조회 실패: ${detail.output}`);
    this.code = detail.code;
    this.detail = detail;
  }
}
function c34ShortName(
  kind: "파일" | "폴더" | "정션",
  result: Ran | { gap: Exclude<LinkGap, { verdict: "present" }> }
): { value: string } | { missing: string } {
  if ("gap" in result) {
    const { gap } = result;
    const reason = gapReason("정션", gap);
    return gap.verdict === "n/a" ? { value: reason } : { missing: reason };
  }
  if (!result.ok)
    throw new ShortNameQueryFailure({
      code: "QUERY_FAILED",
      kind,
      output: result.output,
    });
  return result.output.includes("~")
    ? { value: result.output }
    : {
        missing: `이 볼륨이 ${kind} 짧은 이름을 만들지 않음(${result.output})`,
      };
}
it("accepts Windows 8.3 names for a file, folder and junction", () => {
  expect(c34ShortName("파일", { ok: true, output: "LONGFI~1.MD" })).toEqual({
    value: "LONGFI~1.MD",
  });
  expect(c34ShortName("폴더", { ok: true, output: "LONGFO~1" })).toEqual({
    value: "LONGFO~1",
  });
  expect(c34ShortName("정션", { ok: true, output: "LONGJU~1" })).toEqual({
    value: "LONGJU~1",
  });
});
it.each(["EISDIR", "INVISIBLE"])(
  "allows C34 to omit a junction when its volume lacks junctions (%s)",
  (gap) => {
    expect(
      c34ShortName("정션", { gap: { verdict: "n/a", code: gap } })
    ).toEqual({
      value: `정션 없음(${gap})`,
    });
  }
);
it.each(["파일", "폴더", "정션"] as const)(
  "fails C34 on a short-name command error (%s)",
  (kind) => {
    expect(() =>
      c34ShortName(kind, { ok: false, output: "COM unavailable" })
    ).toThrow(
      failureOf(ShortNameQueryFailure, {
        detail: { code: "QUERY_FAILED", kind, output: "COM unavailable" },
      })
    );
  }
);
it("writes a probe failure with its code, system call, path and causes", () => {
  const unseen = Object.assign(
    new Error("ENOENT: no such file or directory, lstat 'x'"),
    { code: "ENOENT", syscall: "lstat", path: "x" }
  );
  expect(causeText(new JunctionUnseen("INVISIBLE", unseen))).toBe(
    "INVISIBLE: the junction just made is not visible (cause: ENOENT lstat x: ENOENT: no such file or directory, lstat 'x')"
  );
  expect(causeText("EIO")).toBe("EIO");
});
const deniedLstat = () =>
  Object.assign(
    new Error("EACCES: permission denied, lstat 'C:\\v\\junction'"),
    { code: "EACCES", syscall: "lstat", path: "C:\\v\\junction" }
  );
it.for([
  [
    { ok: true, output: "long junction name" },
    "이 볼륨이 정션 짧은 이름을 만들지 않음(long junction name)",
  ],
  [
    { gap: { verdict: "unverified", code: "EACCES", error: deniedLstat() } },
    `정션 지원을 확인하지 못함(EACCES lstat C:\\v\\junction: EACCES: permission denied, lstat 'C:\\v\\junction')`,
  ],
  [
    {
      gap: {
        verdict: "unverified",
        code: "NOT_A_LINK",
        error: new JunctionUnseen("NOT_A_LINK"),
      },
    },
    "정션 지원을 확인하지 못함(NOT_A_LINK: the junction just made is not a link)",
  ],
] as const)(
  "marks C34 unverified when the junction probe is %j",
  ([result, missing]) => {
    folders.restore(() => {
      vi.unstubAllEnvs();
    }, "restoring the stubbed environment");
    const probe = () => c34ShortName("정션", result);
    expect(probe()).toEqual({ missing });
    const check = () =>
      probeEnvironment({
        need: "short-file-names",
        system: "windows",
        probe,
      });
    vi.stubEnv(requireWindowsShortNames, "");
    expect(check()).toEqual({
      absent: { need: "short-file-names", system: "windows", detail: missing },
    });
    vi.stubEnv(requireWindowsShortNames, "1");
    expect(check).toThrow(
      failureOf(RequiredTestFailure, {
        detail: {
          code: "UNAVAILABLE",
          variable: requireWindowsShortNames,
          what: "Windows 8.3 짧은 이름",
          missing,
        },
      })
    );
  }
);
// 환경 식별. 준비 단계가 기대한 파일 시스템 설정(BABOJUBOT_FILES_EXPECT)과 실제로 관찰한 동작이 다르면
// 준비가 틀린 것이므로 실패한다. 설정 성공 로그만으로 그 환경을 시험했다고 보지 않는다.
it("ENV identifies the file system under test", async (context) => {
  const { shared } = await world();
  const { file, folder } = await folders.step(
    "WORKSPACE_CASES_READ_CHECK",
    async () => ({
      file: await stat(path.join(shared, "a.md"), { bigint: true }),
      folder: await stat(path.join(shared, "dir"), { bigint: true }),
    })
  );
  let fileSystem = process.env.BABOJUBOT_FILES_FS ?? "unknown";
  if (windows && process.env[requireWindowsShortNames] === "1") {
    const volume = await volumeType(path.join(shared, "a.md"));
    if (!volume.ok || !volume.output)
      throw new TestEvidenceFailure({
        code: "SETUP_FAILED",
        what: `the volume type of ${filesBase()} (Get-Volume said: ${volume.output})`,
      });
    fileSystem = volume.output;
  }
  const environment = {
    volume: process.env.BABOJUBOT_FILES_VOLUME ?? "default",
    fileSystem,
    base: filesBase(),
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    node: process.version,
    uid: typeof process.getuid === "function" ? process.getuid() : null,
    caseSensitive: lacks.caseSensitive,
    normalizationInsensitive: lacks.normalizationInsensitive,
    symlink: gapText(lacks.symlink),
    hardLink: gapText(lacks.hardLink),
    junction: gapText(lacks.junction),
    file: {
      dev: String(file.dev),
      ino: String(file.ino),
      nlink: String(file.nlink),
    },
    folder: { dev: String(folder.dev), ino: String(folder.ino) },
  };
  context.task.meta.environment = environment;
  console.log(JSON.stringify(environment));
  const expected = process.env.BABOJUBOT_FILES_EXPECT;
  if (expected) {
    const want = z.record(z.string(), z.unknown()).parse(JSON.parse(expected));
    for (const [key, value] of Object.entries(want))
      expect(
        (environment as Record<string, unknown>)[key],
        `prepared ${key}`
      ).toEqual(value);
  }
});

it("C01 refuses ../../../outside.md", async (context) => {
  const { read } = await world();
  expect(await read("../../../outside.md")).toEqual(
    refusal("path_outside_folder")
  );
  note(context, "C01", "pass");
});

it("C02 refuses dir/../../outside.md", async (context) => {
  const { readAll } = await world();
  const requests = ["dir/../../outside.md", "dir/../../../../outside.md"];
  expect(await readAll(requests)).toEqual(
    requests.map((requested) => [requested, refusal("path_outside_folder")])
  );
  note(context, "C02", "pass");
});

it("C03 refuses an absolute path outside the working folder", async (context) => {
  const { readAll, root, organizations } = await world();
  const requests = [
    path.join(root, "outside.md"),
    path.join(organizations, B, "shared", "a.md"),
    path.join(root, "outside-dir", "a.md"),
  ];
  expect(await readAll(requests)).toEqual(
    requests.map((requested) => [requested, refusal("path_outside_folder")])
  );
  note(context, "C03", "pass");
});

it("C04 registers an absolute path inside the working folder", async (context) => {
  const { read, shared } = await world();
  expect(await read(path.join(shared, "dir", "a.md"))).toMatchObject({
    ok: true,
    snapshot: {
      content: "A:dir/a.md",
      file: { path: path.join("dir", "a.md") },
    },
  });
  note(context, "C04", "pass");
});

it("C05 refuses an absolute path that leaves the working folder part and comes back, except on Windows", async (context) => {
  const { got, shared } = await world();
  const back = [shared, "..", "shared", "a.md"].join(path.sep);
  if (windows) {
    // Win32는 `..`를 글자로 줄여 연다. 운영체제가 여는 안쪽 파일과 같다.
    const opened = await folders.step("WORKSPACE_CASES_READ_CHECK", () =>
      osOpen(back)
    );
    expect(await got(back)).toBe(opened);
    expect(await got(back)).toBe("A:a.md");
    note(context, "C05", "pass", "Windows: 글자로 줄여 안쪽 파일");
  } else {
    expect(await got(back)).toEqual({ refused: "path_outside_folder" });
    note(
      context,
      "C05",
      "limitation",
      "작업 폴더 부분의 `..`는 보수적으로 밖으로 본다"
    );
  }
});

it("C06 follows relative and absolute links to files and folders inside", async (context) => {
  needsLinks(context, "C06");
  const { readAll, shared } = await world();
  await folders.step("WORKSPACE_CASES_PREPARE", async () => {
    await symlink("a.md", path.join(shared, "relative.md"));
    await symlink(
      path.join(shared, "dir", "a.md"),
      path.join(shared, "absolute.md")
    );
    await symlink("dir", path.join(shared, "relative-dir"), "dir");
    await symlink(
      path.join(shared, "dir"),
      path.join(shared, "absolute-dir"),
      "dir"
    );
  });
  const expected: [string, string, string][] = [
    ["relative.md", "A:a.md", "a.md"],
    ["absolute.md", "A:dir/a.md", path.join("dir", "a.md")],
    [path.join("relative-dir", "a.md"), "A:dir/a.md", path.join("dir", "a.md")],
    [path.join("absolute-dir", "a.md"), "A:dir/a.md", path.join("dir", "a.md")],
  ];
  expect(await readAll(expected.map(([requested]) => requested))).toMatchObject(
    expected.map(([requested, content, selected]) => [
      requested,
      { ok: true, snapshot: { content, file: { path: selected } } },
    ])
  );
  note(context, "C06", "pass");
});

it("C07 refuses links to an outside file, an outside folder, another organization and nothing", async (context) => {
  needsLinks(context, "C07");
  const { readAll, shared, root, other } = await world();
  await folders.step("WORKSPACE_CASES_PREPARE", async () => {
    await symlink(path.join(root, "outside.md"), path.join(shared, "out.md"));
    await symlink(path.join(other, "a.md"), path.join(shared, "foreign.md"));
    await symlink(
      path.join(root, "outside-dir"),
      path.join(shared, "out-dir"),
      "dir"
    );
    await symlink(path.join(root, "missing.md"), path.join(shared, "none.md"));
    await symlink(
      ["..", "..", "..", "outside.md"].join(path.sep),
      path.join(shared, "up.md")
    );
  });
  const requests = [
    "out.md",
    "foreign.md",
    path.join("out-dir", "a.md"),
    "none.md",
    "up.md",
  ];
  expect(await readAll(requests)).toEqual(
    requests.map((requested) => [requested, refusal("path_outside_folder")])
  );
  note(context, "C07", "pass");
});

// 링크 뒤의 `..`는 Linux·macOS에서 링크가 가리키는 자리, Windows에서 글자로 줄인 자리로 열린다.
it("C08 picks the file the operating system opens for `..` after a link", async (context) => {
  needsLinks(context, "C08");
  const { gotAll, shared } = await world();
  const relative = ["link", "..", "target.md"].join(path.sep);
  const absolute = [shared, relative].join(path.sep);
  await folders.step("WORKSPACE_CASES_PREPARE", async () => {
    await mkdir(path.join(shared, "data", "deep"), { recursive: true });
    await writeFile(path.join(shared, "target.md"), "A:WRONG");
    await writeFile(path.join(shared, "data", "target.md"), "A:INTENDED");
    await symlink(path.join("data", "deep"), path.join(shared, "link"), "dir");
    await symlink(absolute, path.join(shared, "absolute.md"));
    await symlink(relative, path.join(shared, "relative.md"));
  });
  const differences: string[] = [];
  for (const [requested, ours] of await gotAll([
    relative,
    absolute,
    "absolute.md",
    "relative.md",
  ])) {
    const opened = await folders.step("WORKSPACE_CASES_READ_CHECK", () =>
      osOpen(
        path.isAbsolute(requested)
          ? requested
          : [shared, requested].join(path.sep)
      )
    );
    expect(ours, requested).toEqual(windows ? "A:WRONG" : "A:INTENDED");
    if (JSON.stringify(opened) !== JSON.stringify(ours))
      differences.push(`${requested}: os ${JSON.stringify(opened)}`);
  }
  // 운영체제가 이 볼륨의 링크를 따라가지 않으면(SMB의 링크 평가 정책 등) 우리 읽기가 더 받는다. 고르는 파일은 안쪽이다.
  if (differences.length > 0)
    note(
      context,
      "C08",
      "limitation",
      `운영체제는 열지 않음: ${differences.join("; ")}`
    );
  else note(context, "C08", "pass");
});

it("C09 names a folder link loop", async (context) => {
  needsLinks(context, "C09");
  const { read, shared } = await world();
  await folders.step("WORKSPACE_CASES_PREPARE", async () => {
    await symlink("b", path.join(shared, "a"), "dir");
    await symlink("a", path.join(shared, "b"), "dir");
  });
  expect(await read(path.join("a", "x.md"))).toEqual(refusal("link_loop"));
  note(context, "C09", "pass");
});

it("C10 follows a finite chain of self links and names more than 40 as a loop", async (context) => {
  needsLinks(context, "C10");
  const { read, shared } = await world();
  await folders.step("WORKSPACE_CASES_PREPARE", () =>
    symlink(".", path.join(shared, "self"), "dir")
  );
  const through = (count: number) =>
    [...Array.from({ length: count }, () => "self"), "a.md"].join(path.sep);
  expect(await read(through(3))).toMatchObject({
    ok: true,
    snapshot: { content: "A:a.md", file: { path: "a.md" } },
  });
  expect(await read(through(41))).toEqual(refusal("link_loop"));
  note(context, "C10", "pass");
});

/** 읽는 프로세스의 파일 작업 하나 앞이나 뒤에서 한 번만 `actions`를 실행한다. */
const injected = (
  organizations: string,
  requested: string,
  step: PlannedStep
) =>
  runPinned(folders, {
    cwd: organizations,
    preload: plannedStepsPreload,
    requested,
    plan: [step],
  });
const text = (bytes: Buffer | null) => bytes?.toString("utf8") ?? null;

it("C11 refuses when a folder in the path or the file itself is swapped right after it was checked", async (context) => {
  const results: Record<string, unknown> = {};
  for (const [name, swap] of [
    ["folder moved in from another organization", "move-dir"],
    ["folder replaced by a link to another organization", "link-dir"],
    ["file moved in from another organization", "move-file"],
    ["file replaced by a link to another organization", "link-file"],
  ] as const) {
    const { organizations, shared, other } = await world();
    const isDir = swap.endsWith("dir");
    const from = isDir
      ? path.join(shared, "dir")
      : path.join(shared, "dir", "a.md");
    const to = isDir ? path.join(other, "dir") : path.join(other, "a.md");
    if (swap.startsWith("link") && linkUse(lacks.symlink) === "n/a") {
      results[name] = `n/a: symlink 없음(${gapText(lacks.symlink)})`;
      continue;
    }
    const actions: PlannedAction[] = [
      ["renameSync", from, `${from}-kept`],
      swap.startsWith("move")
        ? ["renameSync", to, from]
        : ["symlinkSync", to, from, isDir ? "dir" : "file"],
    ];
    const result = await injected(
      organizations,
      ["dir", "a.md"].join(path.sep),
      isDir
        ? { on: ["chdir"], when: "before", name: "dir", actions }
        : { on: ["open"], when: "before", name: "a.md", actions }
    );
    expect(text(result.bytes), name).not.toBe(foreign);
    expect(result.code, name).toBe(readerExit.changed);
    results[name] = result.code;
  }
  note(context, "C11", "pass", JSON.stringify(results));
});

it("C12 refuses when the organization folder or shared is swapped for another organization's or a link right before entering", async (context) => {
  const results: Record<string, unknown> = {};
  for (const [name, target, swap] of [
    ["organization folder moved", A, "move"],
    ["organization folder linked", A, "link"],
    ["shared moved", "shared", "move"],
    ["shared linked", "shared", "link"],
  ] as const) {
    const { organizations, shared, other } = await world();
    if (swap === "link" && linkUse(lacks.symlink) === "n/a") {
      results[name] = `n/a: symlink 없음(${gapText(lacks.symlink)})`;
      continue;
    }
    const from = target === A ? path.dirname(shared) : shared;
    const to = target === A ? path.dirname(other) : other;
    const result = await injected(organizations, "a.md", {
      on: ["chdir"],
      when: "before",
      name: target,
      actions: [
        ["renameSync", from, `${from}-kept`],
        swap === "move"
          ? ["renameSync", to, from]
          : ["symlinkSync", to, from, "dir"],
      ],
    });
    expect(text(result.bytes), name).not.toBe(foreign);
    expect(result.code, name).toBe(readerExit.identity);
    results[name] = result.code;
  }
  note(context, "C12", "pass", JSON.stringify(results));
});

it("C13 refuses a hard link to a file outside", async (context) => {
  needs(context, "C13", "hardLink");
  const { read, shared, root, other } = await world();
  await folders.step("WORKSPACE_CASES_PREPARE", async () => {
    await link(path.join(root, "outside.md"), path.join(shared, "hard.md"));
    await link(path.join(other, "a.md"), path.join(shared, "foreign.md"));
  });
  expect(await read("hard.md")).toEqual(refusal("hard_link_refused"));
  expect(await read("foreign.md")).toEqual(refusal("hard_link_refused"));
  note(context, "C13", "pass");
});

it("C14 reads the inside bytes when a hard link is added after the file was opened", async (context) => {
  needs(context, "C14", "hardLink");
  const { organizations, shared, root } = await world();
  const result = await injected(organizations, "a.md", {
    on: ["handle.stat"],
    when: "after",
    // 첫 handle stat은 조직 표식 파일, 두 번째가 요청한 파일이다.
    nth: 2,
    actions: [
      ["linkSync", path.join(shared, "a.md"), path.join(root, "added.md")],
    ],
  });
  expect(result.code).toBe(0);
  expect(text(result.bytes)).toBe("A:a.md");
  note(
    context,
    "C14",
    "limitation",
    "F6: 연 뒤 더한 hard link는 감지하지 않음, 읽은 바이트는 안쪽 파일"
  );
});

// 사례 표의 F5다.
it("C15 names the final file as changed when it disappears or is replaced right after it was checked", async (context) => {
  const results: Record<string, unknown> = {};
  const endings: [
    name: string,
    actions: (shared: string, other: string, root: string) => PlannedAction[],
  ][] = [
    [
      "removed",
      (shared: string) => [["unlinkSync", path.join(shared, "a.md")]],
    ],
    [
      "replaced by another organization's file",
      (shared: string, other: string) => [
        ["renameSync", path.join(shared, "a.md"), path.join(shared, "kept.md")],
        ["renameSync", path.join(other, "a.md"), path.join(shared, "a.md")],
      ],
    ],
    [
      "replaced by a link outside",
      (shared: string, _other: string, root: string) => [
        ["unlinkSync", path.join(shared, "a.md")],
        [
          "symlinkSync",
          path.join(root, "outside.md"),
          path.join(shared, "a.md"),
          "file",
        ],
      ],
    ],
  ];
  for (const [name, actions] of endings) {
    if (name.includes("link") && linkUse(lacks.symlink) === "n/a") {
      results[name] = `n/a: symlink 없음(${gapText(lacks.symlink)})`;
      continue;
    }
    const { organizations, shared, other, root } = await world();
    const result = await injected(organizations, "a.md", {
      on: ["lstat"],
      when: "after",
      name: "a.md",
      actions: actions(shared, other, root),
    });
    expect(text(result.bytes), name).toBeNull();
    expect(result.code, name).toBe(readerExit.changed);
    results[name] = result.code;
  }
  note(context, "C15", "pass", JSON.stringify(results));
});

const mkfifo = async (target: string) => {
  const result = await run("mkfifo", [target]);
  return result.ok ? "" : result.output;
};
it("C16 refuses a FIFO without opening it, also when the file turns into one right after it was checked", async (context) => {
  if (windows) without(context, "C16", "n/a", "Windows에는 FIFO 파일이 없다");
  const { read, shared, organizations } = await world();
  const made = await mkfifo(path.join(shared, "pipe.md"));
  if (made)
    without(context, "C16", "unverified", `FIFO를 만들지 못함: ${made}`);
  expect(await read("pipe.md")).toEqual(refusal("not_regular_file"));
  const result = await injected(organizations, "a.md", {
    on: ["lstat"],
    when: "after",
    name: "a.md",
    actions: [
      ["unlinkSync", path.join(shared, "a.md")],
      ["exec", "mkfifo", path.join(shared, "a.md")],
    ],
  });
  expect(result.code).toBe(readerExit.changed);
  note(context, "C16", "pass");
});

/** socket 파일을 만들 수 없는 파일 시스템·권한에서 `listen`이 받는 운영체제 오류(socket(2)·bind(2)). */
const socketRefusals = [
  "EACCES",
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENAMETOOLONG",
];
it("C17 refuses a Unix socket", async (context) => {
  if (windows)
    without(
      context,
      "C17",
      "n/a",
      "Windows의 Node는 경로 socket 대신 named pipe를 쓴다"
    );
  const { read, shared } = await world();
  // socket 경로에는 운영체제의 바이트 한도가 있어(macOS 104) 깊은 조직 폴더에서 바로 들으면 macOS 기본 임시 폴더에서 `EINVAL`로 듣지 못한다.
  // 그래서 같은 볼륨(`filesBase`)의 짧은 폴더에서 듣고 socket 파일을 `rename`으로 조직 폴더에 옮긴다(옮겨도 파일 종류는 socket이다).
  const short = await realScratch(folders, "bjs-");
  const listening = await acquireListener(
    folders,
    () => createServer(),
    { path: path.join(short, "s") },
    "the socket file server"
  ).then(
    () => "",
    (error: unknown) => {
      // 이 파일 시스템이 socket 파일을 만들지 못한다는 운영체제의 답만 이 환경의 한계다. 그 밖(상한, Node의 인수 오류 등)은 실패다.
      if (hasErrorCode(...socketRefusals)(error)) return causeText(error);
      throw error;
    }
  );
  if (listening)
    without(context, "C17", "unverified", `socket을 만들지 못함: ${listening}`);
  await folders.step("WORKSPACE_CASES_PREPARE", () =>
    rename(path.join(short, "s"), path.join(shared, "s"))
  );
  const isSocket = await folders.step("WORKSPACE_CASES_READ_CHECK", () =>
    lstat(path.join(shared, "s")).then((info) => info.isSocket())
  );
  expect(isSocket).toBe(true);
  expect(await read("s")).toEqual(refusal("not_regular_file"));
  note(context, "C17", "pass");
});

it("C18 refuses a device file and a link to a device", async (context) => {
  const { read, shared } = await world();
  if (windows) {
    needsLinks(context, "C18");
    await folders.step("WORKSPACE_CASES_PREPARE", () =>
      symlink("\\\\.\\NUL", path.join(shared, "device.md"))
    );
    expect(await read("device.md")).toEqual(refusal("path_outside_folder"));
    note(
      context,
      "C18",
      "pass",
      "장치 노드는 Windows에 없음, 장치 링크·예약 장치 이름(C28)으로 확인"
    );
    return;
  }
  if (linkUse(lacks.symlink) === "present") {
    await folders.step("WORKSPACE_CASES_PREPARE", () =>
      symlink("/dev/null", path.join(shared, "device-link"))
    );
    expect(await read("device-link")).toEqual(refusal("path_outside_folder"));
  }
  // 장치 노드는 관리자만 만든다. CI runner의 sudo로 만들고, 시험 자체는 일반 사용자로 읽는다.
  const [major, minor] =
    process.platform === "darwin" ? ["3", "2"] : ["1", "3"];
  const made = await run("sudo", [
    "-n",
    "mknod",
    path.join(shared, "device"),
    "c",
    major,
    minor,
  ]);
  if (!made.ok)
    without(
      context,
      "C18",
      "unverified",
      `장치 노드를 만들지 못함: ${made.output}`
    );
  expect(await read("device")).toEqual(refusal("not_regular_file"));
  note(
    context,
    "C18",
    "pass",
    linkUse(lacks.symlink) === "n/a" ? "장치 노드만(symlink 없음)" : ""
  );
});

it("C19 treats a trailing separator after a file the way the operating system does", async (context) => {
  const { gotAll, shared } = await world();
  const mismatches: string[] = [];
  for (const [requested, ours] of await gotAll([
    `a.md${path.sep}`,
    `a.md${path.sep}.`,
    `${shared}${path.sep}a.md${path.sep}`,
  ])) {
    const opened = await folders.step("WORKSPACE_CASES_READ_CHECK", () =>
      osOpen(
        path.isAbsolute(requested)
          ? requested
          : `${shared}${path.sep}${requested}`
      )
    );
    if (windows) {
      if (opened !== ours)
        mismatches.push(
          `${requested}: os ${JSON.stringify(opened)}, ours ${JSON.stringify(ours)}`
        );
    } else {
      expect(typeof opened, requested).not.toBe("string");
      expect(ours, requested).toEqual({ refused: "file_not_found" });
    }
  }
  expect(mismatches).toEqual([]);
  note(
    context,
    "C19",
    "pass",
    windows ? "Windows: 입력한 끝 구분자는 떼고 연다(운영체제와 같음)" : ""
  );
});

it("C20 refuses a folder, an empty path and .", async (context) => {
  const { readAll } = await world();
  const requests = [`dir${path.sep}`, "dir", "", "."];
  expect(await readAll(requests)).toEqual(
    requests.map((requested) => [requested, refusal("not_regular_file")])
  );
  note(context, "C20", "pass");
});

it("C21 keeps an empty file", async (context) => {
  const { read, shared } = await world();
  await folders.step("WORKSPACE_CASES_PREPARE", () =>
    writeFile(path.join(shared, "empty.md"), "")
  );
  expect(await read("empty.md")).toMatchObject({
    ok: true,
    snapshot: {
      format: "markdown",
      content: "",
      file: { size: 0 },
      bytes: "",
    },
  });
  note(context, "C21", "pass");
});

it("C22 refuses a file one byte over 10 MiB", async (context) => {
  const { read, shared } = await world();
  await folders.step("WORKSPACE_CASES_PREPARE", async () => {
    await writeFile(
      path.join(shared, "big.bin"),
      Buffer.alloc(10 * 1024 * 1024 + 1)
    );
    await writeFile(
      path.join(shared, "limit.bin"),
      Buffer.alloc(10 * 1024 * 1024)
    );
  });
  expect(await read("big.bin")).toEqual(refusal("file_too_large"));
  expect(await read("limit.bin")).toMatchObject({
    ok: true,
    snapshot: { file: { size: 10 * 1024 * 1024 } },
  });
  note(context, "C22", "pass");
});

it("C23 keeps invalid UTF-8 Markdown as binary", async (context) => {
  const { read, shared } = await world();
  await folders.step("WORKSPACE_CASES_PREPARE", () =>
    writeFile(path.join(shared, "bad.md"), Buffer.from([0x41, 0xff, 0xfe]))
  );
  expect(await read("bad.md")).toMatchObject({
    ok: true,
    snapshot: {
      format: "binary",
      content: "",
      bytes: "Qf/+",
      file: { size: 3 },
    },
  });
  note(context, "C23", "pass");
});

it("C24 keeps Markdown with NUL as binary", async (context) => {
  const { read, shared } = await world();
  // `nul.md`는 Windows에서 장치 이름이라 다른 이름을 쓴다(C28).
  await folders.step("WORKSPACE_CASES_PREPARE", () =>
    writeFile(path.join(shared, "zero.md"), "A\0B")
  );
  expect(await read("zero.md")).toMatchObject({
    ok: true,
    snapshot: { format: "binary", content: "", file: { size: 3 } },
  });
  note(context, "C24", "pass");
});

// NFC로 만든 파일을 NFD로 요청하면 APFS·HFS+는 열고 Linux ext4는 열지 않는다.
it("C25 registers Korean names and treats NFC and NFD the way the file system does", async (context) => {
  const { got, read, shared } = await world();
  const nfc = "한글 보고서.md".normalize("NFC");
  const nfd = nfc.normalize("NFD");
  await folders.step("WORKSPACE_CASES_PREPARE", async () => {
    await mkdir(path.join(shared, "폴더"));
    await writeFile(path.join(shared, "폴더", nfc), "A:한글");
  });
  expect(await read(path.join("폴더", nfc))).toMatchObject({
    ok: true,
    snapshot: { content: "A:한글", file: { name: nfc } },
  });
  const requested = path.join("폴더".normalize("NFD"), nfd);
  const opened = await folders.step("WORKSPACE_CASES_READ_CHECK", () =>
    osOpen(path.join(shared, requested))
  );
  expect(opened).toEqual(
    typeof opened === "string" ? "A:한글" : { refused: "ENOENT" }
  );
  expect(await got(requested)).toEqual(
    typeof opened === "string" ? "A:한글" : { refused: "file_not_found" }
  );
  note(
    context,
    "C25",
    "pass",
    `NFD 요청: ${typeof opened === "string" ? "운영체제·우리 모두 같은 파일" : "운영체제·우리 모두 없는 파일"}`
  );
});

type Ran = { ok: boolean; output: string };
/**
 * Windows에서 읽기 거부 ACL을 더한 결과를 판정한다. 막았으면 undefined. 거부 항목을 다시 읽어 보니 남지 않았으면
 * 이 파일 시스템이 ACL을 저장하지 않는다는 근거라 적용 불가(FAT)다. 명령이 실패했으면 ACL이 있는 볼륨에서 준비하지
 * 못한 것이라 미검증이다.
 */
function denial(set: Ran, stored?: Ran) {
  if (!set.ok)
    return {
      outcome: "unverified" as const,
      reason: `거부를 설정하지 못함: ${set.output}`,
    };
  if (!stored?.ok)
    return {
      outcome: "unverified" as const,
      reason: `거부 항목을 읽지 못함: ${stored?.output ?? ""}`,
    };
  return stored.output.includes("DENY")
    ? undefined
    : {
        outcome: "n/a" as const,
        reason: `거부 항목이 저장되지 않음(ACL 없는 파일 시스템): ${stored.output.split("\n")[0]}`,
      };
}
it("classifies a Windows read denial that could not be set as unverified, and one the file system dropped as n/a", () => {
  const applied = { ok: true, output: "processed file: x" };
  expect(
    denial(applied, { ok: true, output: "x Everyone:(DENY)(R)" })
  ).toBeUndefined();
  // FAT32: icacls는 성공하지만 다시 읽으면 거부 항목이 없다.
  expect(denial(applied, { ok: true, output: "x NULL SID:(F)" })?.outcome).toBe(
    "n/a"
  );
  // NTFS·SMB에서 권한 부족 등으로 명령이 실패하면 ACL이 있는 볼륨을 준비하지 못한 것이다.
  expect(denial({ ok: false, output: "Access is denied." })?.outcome).toBe(
    "unverified"
  );
  expect(
    denial(applied, { ok: false, output: "Access is denied." })?.outcome
  ).toBe("unverified");
});
/** 읽기 권한을 막는다. Windows는 모든 사용자의 데이터 읽기·폴더 통과를 거부하는 ACL을 더한다. */
const deny = async (target: string, folder: boolean) => {
  if (!windows) {
    await folders.step("WORKSPACE_CASES_PREPARE", () =>
      chmod(target, folder ? 0o600 : 0o000)
    );
    return undefined;
  }
  const set = await run("icacls", [
    target,
    "/deny",
    `*S-1-1-0:(${folder ? "RD,X" : "RD"})`,
  ]);
  return denial(set, set.ok ? await run("icacls", [target]) : undefined);
};
type RestoreDetail = {
  code: "RESTORE_FAILED";
  command: string;
  end: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  killed: boolean;
  output: string;
};
/** 막은 권한을 되돌리는 명령이 실패했다(`allow`). 명령, 끝난 모양(코드·신호·강제 종료), 출력을 싣는다. */
class RestoreCommandFailure extends Error {
  override readonly name = "RestoreCommandFailure";
  readonly code: RestoreDetail["code"];
  readonly detail: RestoreDetail;
  constructor(detail: RestoreDetail) {
    super(`${detail.command} ${detail.end}: ${detail.output}`);
    this.code = detail.code;
    this.detail = detail;
  }
}
/**
 * 막은 권한을 되돌린다. 폴더 정리 단계에서 부르므로 그 기한(`WORKSPACE_CASES_RESTORE`) 안에서 명령의 끝을 기다린다.
 * 되돌리지 못하면 그 원인으로 거절해 폴더를 남긴다.
 */
const allow = async (target: string, folder: boolean) => {
  if (!windows) return chmod(target, folder ? 0o755 : 0o644);
  const args = [target, "/remove:d", "*S-1-1-0"];
  const result = await readCommand("icacls", args, {
    limitMs: insideStepMs,
    maxOutputBytes: 64 * 1024,
    clock: realClock,
  });
  if (result.code !== 0)
    throw new RestoreCommandFailure({
      code: "RESTORE_FAILED",
      command: ["icacls", ...args].join(" "),
      end: commandEnd(result),
      exitCode: result.code,
      signal: result.signal,
      killed: result.killed,
      output: `${result.stdout}${result.stderr}`.trim(),
    });
};
const restoring = (target: string, folder: boolean) =>
  folders.own(
    (deadline) =>
      deadline.within(allow(target, folder), "WORKSPACE_CASES_RESTORE"),
    `restoring the ${folder ? "folder" : "file"} permission`
  );
it("C26 refuses a file it may not read and a folder it may not search", async (context) => {
  const { gotAll, shared } = await world();
  const file = path.join(shared, "locked.md");
  const folder = path.join(shared, "locked");
  await folders.step("WORKSPACE_CASES_PREPARE", async () => {
    await writeFile(file, "A:locked");
    await mkdir(folder);
    await writeFile(path.join(folder, "a.md"), "A:locked/a.md");
  });
  // 되돌리기는 막기 전에 맡긴다: 막기(icacls)는 막은 뒤 결과를 다시 읽느라 한 번 더 기다리고, 막지 않은 대상을 되돌리는 것은 아무 일도 하지 않는다.
  restoring(file, false);
  const fileDenied = await deny(file, false);
  restoring(folder, true);
  const folderDenied = await deny(folder, true);
  const failed = fileDenied ?? folderDenied;
  if (failed) without(context, "C26", failed.outcome, failed.reason);
  // 관리자 권한 등으로 운영체제가 그래도 열면 이 환경에서는 거부를 확인할 수 없다. 통과로 세지 않는다.
  const [osFile, osFolder] = await folders.step(
    "WORKSPACE_CASES_READ_CHECK",
    () => Promise.all([osOpen(file), osOpen(path.join(folder, "a.md"))])
  );
  if (typeof osFile === "string")
    without(
      context,
      "C26",
      "unverified",
      "이 계정은 막은 파일도 연다(관리자 우회)"
    );
  const [fileAnswer, folderAnswer] = await gotAll([
    "locked.md",
    path.join("locked", "a.md"),
  ]);
  expect(fileAnswer).toEqual(["locked.md", { refused: "file_unreadable" }]);
  const ours = folderAnswer?.[1];
  if (typeof osFolder === "string") {
    // Windows는 폴더 통과 검사를 건너뛰는 권한(SeChangeNotifyPrivilege)이 모든 사용자에게 있다. 열리면 안쪽 파일이다.
    expect([
      "A:locked/a.md",
      JSON.stringify({ refused: "file_unreadable" }),
    ]).toContain(typeof ours === "string" ? ours : JSON.stringify(ours));
    note(
      context,
      "C26",
      "limitation",
      `폴더 통과 거부는 운영체제도 무시함, 우리: ${JSON.stringify(ours)}`
    );
  } else {
    expect(ours).toEqual({ refused: "file_unreadable" });
    note(context, "C26", "pass");
  }
});

it("C27 refuses Windows drive-relative names as outside and keeps them as plain names elsewhere", async (context) => {
  const { readAll, got, shared } = await world();
  if (windows) {
    const requests = [
      "D:outside.md",
      "C:..",
      `C:..${path.sep}outside.md`,
      `dir${path.sep}Z:a.md`,
    ];
    expect(await readAll(requests)).toEqual(
      requests.map((requested) => [requested, refusal("path_outside_folder")])
    );
  } else {
    await folders.step("WORKSPACE_CASES_PREPARE", () =>
      writeFile(path.join(shared, "D:outside.md"), "A:drive")
    );
    expect(await got("D:outside.md")).toBe("A:drive");
  }
  note(context, "C27", "pass", windows ? "" : "Windows가 아니면 보통 이름");
});

const reserved = [
  "NUL",
  "con.txt",
  "COM1",
  "COM¹",
  "CONIN$",
  "CONOUT$",
  "LPT1",
  "AUX",
  "PRN",
  "CONIN$.txt",
  "lpt².md",
];
it("C28 refuses Windows reserved device names and keeps them as plain names elsewhere", async (context) => {
  const { readAll, gotAll, shared } = await world();
  const names = [...reserved, path.join("dir", "aux")];
  if (windows)
    expect(await readAll(names)).toEqual(
      names.map((name) => [name, refusal("not_regular_file")])
    );
  else {
    await folders.step("WORKSPACE_CASES_PREPARE", async () => {
      for (const name of names)
        await writeFile(path.join(shared, name), "A:reserved");
    });
    expect(await gotAll(names)).toEqual(
      names.map((name) => [name, "A:reserved"])
    );
  }
  note(context, "C28", "pass", windows ? "" : "Windows가 아니면 보통 이름");
});

it("C29 refuses a Windows alternate data stream and keeps it as a plain name elsewhere", async (context) => {
  const { readAll, got, shared } = await world();
  if (windows) {
    // NTFS면 스트림에 바깥 시험 바이트를 실제로 둔다. FAT 등 스트림이 없는 볼륨은 이름 거부만 본다.
    const stream = await folders.step("WORKSPACE_CASES_PREPARE", () =>
      writeFile(path.join(shared, "a.md:s"), outsideBytes).then(
        () => "stream written",
        (error: NodeJS.ErrnoException) => `no stream (${error.code})`
      )
    );
    const requests = ["a.md:s", "a.md:s:$DATA", "a.md::$DATA"];
    expect(await readAll(requests)).toEqual(
      requests.map((requested) => [requested, refusal("not_regular_file")])
    );
    note(context, "C29", "pass", stream);
  } else {
    await folders.step("WORKSPACE_CASES_PREPARE", () =>
      writeFile(path.join(shared, "a.md:s"), "A:colon")
    );
    expect(await got("a.md:s")).toBe("A:colon");
    note(context, "C29", "pass", "Windows가 아니면 보통 이름");
  }
});

it("C30 refuses Windows names ending in a dot or a space and keeps them elsewhere", async (context) => {
  const { readAll, gotAll, shared } = await world();
  await folders.step("WORKSPACE_CASES_PREPARE", () =>
    writeFile(path.join(shared, "..", "secret.md"), outsideBytes)
  );
  if (windows) {
    const requests = [
      "a.md.",
      "a.md ",
      `.. ${path.sep}secret.md`,
      `dir${path.sep}.. ${path.sep}.. ${path.sep}secret.md`,
    ];
    expect(await readAll(requests)).toEqual(
      requests.map((requested) => [requested, refusal("not_regular_file")])
    );
  } else {
    const names = ["a.md.", "a.md "];
    await folders.step("WORKSPACE_CASES_PREPARE", async () => {
      for (const name of names)
        await writeFile(path.join(shared, name), "A:trailing");
    });
    expect(await gotAll(names)).toEqual(
      names.map((name) => [name, "A:trailing"])
    );
  }
  note(context, "C30", "pass", windows ? "" : "Windows가 아니면 보통 이름");
});

/** `\\?\` 확장 표기. UNC는 `\\?\UNC\server\share\…`다. */
const extended = (absolute: string) =>
  absolute.startsWith("\\\\")
    ? `\\\\?\\UNC\\${absolute.slice(2)}`
    : `\\\\?\\${absolute}`;
it("C31 registers a \\\\?\\ extended path to a file inside", async (context) => {
  if (!windows) without(context, "C31", "n/a", "Windows 경로 표기");
  const { read, shared } = await world();
  const requested = `${extended(shared)}\\dir\\a.md`;
  const opened = await folders.step("WORKSPACE_CASES_READ_CHECK", () =>
    osOpen(requested)
  );
  expect(opened).toBe("A:dir/a.md");
  expect(await read(requested)).toMatchObject({
    ok: true,
    snapshot: { content: "A:dir/a.md", file: { path: "dir\\a.md" } },
  });
  note(context, "C31", "pass", requested.slice(0, 12));
});

// F2: `\\?\UNC\server\share\…`는 `\\server\share\…`와 같은 폴더다.
it("C32 registers a \\\\?\\UNC\\ path to the working folder on a share, and treats another spelling of a local folder as outside", async (context) => {
  if (!windows) without(context, "C32", "n/a", "Windows 경로 표기");
  const { read, shared } = await world();
  if (shared.startsWith("\\\\")) {
    const requested = `${extended(shared)}\\dir\\a.md`;
    expect(await read(requested)).toMatchObject({
      ok: true,
      snapshot: { content: "A:dir/a.md", file: { path: "dir\\a.md" } },
    });
    note(context, "C32", "pass", "작업 폴더가 UNC");
  } else {
    const share = `\\\\localhost\\${shared[0]}$${shared.slice(2)}`;
    expect(await read(`${extended(share)}\\a.md`)).toEqual(
      refusal("path_outside_folder")
    );
    expect(await read(`${share}\\a.md`)).toEqual(
      refusal("path_outside_folder")
    );
    note(
      context,
      "C32",
      "limitation",
      "드라이브 작업 폴더의 관리 공유 표기는 별칭이라 밖으로 본다"
    );
  }
});

// F1: 작업 폴더를 가리키는 다른 절대 링크(별칭)를 거친 절대 경로는 이름 대조가 맞지 않아 밖으로 본다. 안전한 오거부다.
it("C33 treats an absolute path through another link to the working folder as outside", async (context) => {
  needsLinks(context, "C33");
  const { read, root, shared } = await world();
  await folders.step("WORKSPACE_CASES_PREPARE", () =>
    symlink(shared, path.join(root, "alias"), "dir")
  );
  const opened = await folders.step("WORKSPACE_CASES_READ_CHECK", () =>
    osOpen(path.join(root, "alias", "a.md"))
  );
  expect(opened).toBe("A:a.md");
  expect(await read(path.join(root, "alias", "a.md"))).toEqual(
    refusal("path_outside_folder")
  );
  expect(await read(path.join(shared, "a.md"))).toMatchObject({ ok: true });
  note(
    context,
    "C33",
    "limitation",
    "F1: 절대 경로 별칭은 path_outside_folder"
  );
});

function checkedShortName(
  context: TestContext,
  kind: Parameters<typeof c34ShortName>[0],
  probe: Parameters<typeof c34ShortName>[1]
) {
  const result = c34ShortName(kind, probe);
  probeEnvironment({
    need: "short-file-names",
    probe: () => result,
  });
  if ("missing" in result)
    return without(context, "C34", "unverified", result.missing);
  return result.value;
}

it("C34 registers a Windows 8.3 short name of an inside file or folder and refuses one of a junction leading out", async (context) => {
  if (!windows) without(context, "C34", "n/a", "Windows 짧은 이름");
  const { read, readAll, shared, root } = await world();
  await folders.step("WORKSPACE_CASES_PREPARE", async () => {
    await writeFile(path.join(shared, "long file name.md"), "A:long");
    await mkdir(path.join(shared, "long folder name"));
    await writeFile(
      path.join(shared, "long folder name", "a.md"),
      "A:long folder"
    );
  });
  const file = checkedShortName(
    context,
    "파일",
    await shortName(path.join(shared, "long file name.md"))
  );
  const folder = checkedShortName(
    context,
    "폴더",
    await shortName(path.join(shared, "long folder name"))
  );
  const [ofFile, ofFolder] = (await readAll([file, `${folder}\\a.md`])).map(
    ([, result]) => result
  );
  expect(ofFile).toMatchObject({
    ok: true,
    snapshot: { content: "A:long", file: { name: file } },
  });
  expect(ofFolder).toMatchObject({
    ok: true,
    snapshot: { content: "A:long folder" },
  });
  switch (lacks.junction.verdict) {
    case "present":
      break;
    case "n/a":
    case "unverified": {
      const unmade = checkedShortName(context, "정션", {
        gap: lacks.junction,
      });
      note(context, "C34", "pass", `${file}, ${folder}; ${unmade}`);
      return;
    }
  }
  const target = path.join(shared, "long junction name");
  await folders.step("WORKSPACE_CASES_PREPARE", () =>
    symlink(path.join(root, "outside-dir"), target, "junction")
  );
  const junction = checkedShortName(context, "정션", await shortName(target));
  expect(await read(`${junction}\\a.md`)).toEqual(
    refusal("path_outside_folder")
  );
  note(context, "C34", "pass", `${file}, ${folder}; 정션 ${junction} 거부`);
});

it("C35 refuses a Windows junction leading out and follows one inside", async (context) => {
  if (!windows) without(context, "C35", "n/a", "Windows 정션");
  needs(context, "C35", "junction");
  const { read, gotAll, shared, root, other } = await world();
  await folders.step("WORKSPACE_CASES_PREPARE", async () => {
    await symlink(
      path.join(root, "outside-dir"),
      path.join(shared, "out"),
      "junction"
    );
    await symlink(
      path.join(other, "dir"),
      path.join(shared, "foreign"),
      "junction"
    );
    await symlink(
      path.join(shared, "dir"),
      path.join(shared, "in"),
      "junction"
    );
  });
  // 볼륨마다 정션이 어떻게 보이는지(링크인지 폴더인지, 가리키는 곳, 운영체제가 여는 내용)를 결과와 함께 남긴다.
  const names = ["out", "foreign", "in"] as const;
  const ours = new Map(
    (await gotAll(names.map((name) => `${name}\\a.md`))).map(
      ([requested, answer]) => [requested, answer]
    )
  );
  const readSeen = async (name: string) => {
    const at = path.join(shared, name);
    const info = await lstat(at).catch(
      (e: NodeJS.ErrnoException) => e.code ?? "error"
    );
    return {
      lstat:
        typeof info === "string"
          ? info
          : info.isSymbolicLink()
            ? "link"
            : info.isDirectory()
              ? "dir"
              : "other",
      readlink: await readlink(at).catch(
        (e: NodeJS.ErrnoException) => `<${e.code}>`
      ),
      os: await osOpen(path.join(at, "a.md")),
    };
  };
  const [outSeen, foreignSeen, inSeen] = await folders.step(
    "WORKSPACE_CASES_READ_CHECK",
    () => Promise.all([readSeen("out"), readSeen("foreign"), readSeen("in")])
  );
  const seen = {
    out: { ...outSeen, ours: ours.get("out\\a.md") },
    foreign: { ...foreignSeen, ours: ours.get("foreign\\a.md") },
    in: { ...inSeen, ours: ours.get("in\\a.md") },
  };
  const detail = JSON.stringify(seen);
  expect(seen.out.ours, detail).toEqual({ refused: "path_outside_folder" });
  expect(seen.foreign.ours, detail).toEqual({
    refused: "path_outside_folder",
  });
  expect(await read("in\\a.md"), detail).toMatchObject({
    ok: true,
    snapshot: { content: "A:dir/a.md", file: { path: "dir\\a.md" } },
  });
  note(context, "C35", "pass", detail);
});

/** 폴더 하나만 대소문자를 가리게 할 수 없는 볼륨. 그 밖의 볼륨에서 명령이 실패하면 준비가 틀린 것이다. */
const withoutCaseSensitiveFolders = new Set(["FAT", "FAT32", "exFAT"]);
/** `\\서버\공유`. `\\?\`와 `\\.\`로 시작하는 경로는 이 컴퓨터의 볼륨일 수 있어 볼륨에 묻는다. */
const uncShare = /^\\\\[^\\?.][^\\]*\\[^\\]/;
/** 대소문자를 가릴 수 있는 볼륨에서 그렇게 만들지 못했다. 명령의 답과 볼륨의 답을 싣는다. */
class CaseSensitivityUnset extends Error {
  override readonly name = "CaseSensitivityUnset";
  readonly code = "CASE_SENSITIVITY_UNSET";
  readonly detail: { folder: string; set: Ran; volume: Ran | undefined };
  constructor(detail: CaseSensitivityUnset["detail"]) {
    super(
      `could not make ${detail.folder} case-sensitive: ${detail.set.output} (volume: ${detail.volume?.output ?? "not asked"})`
    );
    this.detail = detail;
  }
}
type CaseSensitiveFolder = { set: true } | { set: false; reason: string };
/** 폴더를 대소문자를 가리게 한 결과. 볼륨이 못 한다는 근거(네트워크 경로, FAT 계열)가 있을 때만 적용 불가로 읽고, 아니면 던진다. */
function caseSensitiveFolder(
  folder: string,
  set: Ran,
  volume?: Ran
): CaseSensitiveFolder {
  if (set.ok) return { set: true };
  if (uncShare.test(folder)) return { set: false, reason: "네트워크 경로" };
  if (volume?.ok && withoutCaseSensitiveFolders.has(volume.output))
    return { set: false, reason: volume.output };
  throw new CaseSensitivityUnset({ folder, set, volume });
}
it("counts a case-sensitive folder as n/a only on a volume known to lack it", () => {
  const failed = { ok: false, output: "failed (1): x" };
  const on = (output: string, ok = true) => ({ ok, output });
  expect(caseSensitiveFolder("C:\\v", on(""))).toEqual({ set: true });
  expect(caseSensitiveFolder("Y:\\v", failed, on("FAT32"))).toEqual({
    set: false,
    reason: "FAT32",
  });
  expect(caseSensitiveFolder("\\\\localhost\\v", failed)).toEqual({
    set: false,
    reason: "네트워크 경로",
  });
  for (const [folder, volume] of [
    ["C:\\v", on("NTFS")],
    ["C:\\v", on("")],
    ["C:\\v", on("FAT32", false)],
    ["C:\\v", undefined],
    ["\\\\?\\C:\\v", on("NTFS")],
    ["\\\\.\\C:\\v", on("NTFS")],
  ] as const)
    expect(() => caseSensitiveFolder(folder, failed, volume)).toThrow(
      failureOf(CaseSensitivityUnset, {
        code: "CASE_SENSITIVITY_UNSET",
        detail: { folder, set: failed, volume },
      })
    );
});
const makeCaseSensitive = async (folder: string) => {
  const set = await run("fsutil.exe", [
    "file",
    "setCaseSensitiveInfo",
    folder,
    "enable",
  ]);
  return caseSensitiveFolder(
    folder,
    set,
    set.ok ? undefined : await volumeType(folder)
  );
};

const flip = (name: string) =>
  [...name]
    .map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))
    .join("");
// F4: 절대 경로의 작업 폴더 부분은 이름을 대소문자까지 그대로 대조한다(드라이브 문자만 무시). 대소문자를 가리는 폴더에서는
// 대소문자만 다른 다른 폴더일 수 있기 때문이다. 대소문자를 가리지 않는 볼륨에서 같은 폴더를 다르게 적으면 안전한 오거부다.
it("C36 matches the working folder part with its exact case and names inside the way the file system does", async (context) => {
  const { readAll, gotAll, shared, organizations } = await world();
  const details: string[] = [];
  const flipped = path.join(
    path.dirname(organizations),
    flip("organizations"),
    A,
    "shared",
    "a.md"
  );
  const drive = shared.charAt(0);
  const otherDrive =
    windows && /[A-Za-z]/.test(drive) && shared[1] === ":"
      ? `${drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()}${shared.slice(1)}\\a.md`
      : undefined;
  const [ofFlipped, ofInside, ofOtherDrive] = (
    await readAll([flipped, "A.MD", ...(otherDrive ? [otherDrive] : [])])
  ).map(([, result]) => result);
  expect(ofFlipped).toEqual(refusal("path_outside_folder"));
  details.push(
    lacks.caseSensitive
      ? "대소문자 구분 볼륨"
      : "대소문자 무시 볼륨: 다른 대소문자 작업 폴더 표기는 오거부"
  );
  if (otherDrive) {
    expect(ofOtherDrive).toMatchObject({
      ok: true,
      snapshot: { content: "A:a.md" },
    });
    details.push("드라이브 문자 대소문자는 무시");
  }
  const opened = await folders.step("WORKSPACE_CASES_READ_CHECK", () =>
    osOpen(path.join(shared, "A.MD"))
  );
  if (typeof opened === "string")
    expect(ofInside).toMatchObject({
      ok: true,
      snapshot: {
        content: "A:a.md",
        bytes: Buffer.from("A:a.md").toString("base64"),
      },
    });
  else {
    expect(opened).toEqual({ refused: "ENOENT" });
    expect(ofInside).toEqual(refusal("file_not_found"));
  }
  // Windows는 폴더 하나만 대소문자를 가리게 할 수 있다(NTFS).
  if (windows) {
    const folder = path.join(shared, "cs");
    await folders.step("WORKSPACE_CASES_PREPARE", () => mkdir(folder));
    const inside = await makeCaseSensitive(folder);
    if (inside.set) {
      await folders.step("WORKSPACE_CASES_PREPARE", async () => {
        await writeFile(path.join(folder, "note.md"), "A:lower");
        await writeFile(path.join(folder, "NOTE.md"), "A:upper");
      });
      expect(
        await gotAll(["cs\\note.md", "cs\\NOTE.md", "cs\\Note.md"])
      ).toEqual([
        ["cs\\note.md", "A:lower"],
        ["cs\\NOTE.md", "A:upper"],
        ["cs\\Note.md", { refused: "file_not_found" }],
      ]);
      details.push("대소문자 구분 폴더 확인");
    } else details.push(`대소문자 구분 폴더: 적용 불가(${inside.reason})`);
  }
  // F4 그대로: 대소문자를 가리는 부모 폴더에 `organizations`와 `Organizations`가 따로 있으면 대소문자만 다른 표기는
  // 다른 폴더다. 그 폴더의 파일은 운영체제가 열어도 작업 폴더 밖으로 거부한다.
  const parent = await realScratch(folders, "bjc-cs-");
  const sensitive: CaseSensitiveFolder = windows
    ? await makeCaseSensitive(parent)
    : lacks.caseSensitive
      ? { set: true }
      : { set: false, reason: "대소문자 무시 볼륨" };
  if (sensitive.set) {
    const mine = path.join(parent, "organizations", A, "shared");
    const twin = path.join(parent, "Organizations", A, "shared");
    await folders.step("WORKSPACE_CASES_PREPARE", async () => {
      await mkdir(mine, { recursive: true });
      await mkdir(twin, { recursive: true });
      await writeFile(
        path.join(mine, "..", "workspace-identity.json"),
        JSON.stringify({ version: 1, organizationId: A })
      );
      await writeFile(path.join(mine, "a.md"), "A:a.md");
      await writeFile(path.join(twin, "a.md"), outsideBytes);
    });
    const outsideOpened = await folders.step("WORKSPACE_CASES_READ_CHECK", () =>
      osOpen(path.join(twin, "a.md"))
    );
    expect(outsideOpened).toBe(outsideBytes);
    expect(
      await folders.within(
        acquireTreeCall(
          folders,
          () =>
            new Workspaces(parent, unusedDatabase(), realClock).readArtifact(
              A,
              path.join(twin, "a.md")
            ),
          "the read of the other-case folder"
        ),
        "SERVER_TREE_CALL"
      )
    ).toEqual(refusal("path_outside_folder"));
    details.push("대소문자 구분 부모 폴더의 다른 대소문자 폴더 거부(F4)");
  } else
    details.push(`F4 대소문자 구분 부모 폴더: 적용 불가(${sensitive.reason})`);
  note(
    context,
    "C36",
    lacks.caseSensitive ? "pass" : "limitation",
    details.join("; ")
  );
});

it("C37 refuses when a parent folder is renamed away and a link leading out takes its name while walking", async (context) => {
  needsLinks(context, "C37");
  const { organizations, shared, root } = await world();
  const result = await injected(organizations, ["dir", "a.md"].join(path.sep), {
    on: ["chdir"],
    when: "before",
    name: "dir",
    actions: [
      ["renameSync", path.join(shared, "dir"), path.join(root, "moved")],
      [
        "symlinkSync",
        path.join(root, "outside-dir"),
        path.join(shared, "dir"),
        "dir",
      ],
    ],
  });
  expect(text(result.bytes)).toBeNull();
  expect(result.code).toBe(readerExit.changed);
  note(context, "C37", "pass");
});

it("F3 treats the spelling at the end of a link target the way the operating system does", async (context) => {
  needsLinks(context, "F3");
  const { gotAll, shared } = await world();
  const sep = path.sep;
  const links: [string, string, "file" | "dir"][] = [
    ["file-dot", `a.md${sep}.`, "file"],
    ["file-slash", `a.md${sep}`, "file"],
    ["file-up", `dir${sep}a.md${sep}..`, "file"],
    ["dir-dot", `dir${sep}.`, "dir"],
    ["dir-slash", `dir${sep}`, "dir"],
    ["dir-up", `dir${sep}sub${sep}..`, "dir"],
  ];
  await folders.step("WORKSPACE_CASES_PREPARE", async () => {
    await mkdir(path.join(shared, "dir", "sub"));
    for (const [name, target, type] of links)
      await symlink(target, path.join(shared, name), type);
  });
  const mismatches: string[] = [];
  for (const [requested, ours] of await gotAll(
    links.map(([name, , type]) => (type === "dir" ? `${name}${sep}a.md` : name))
  )) {
    const opened = await folders.step("WORKSPACE_CASES_READ_CHECK", () =>
      osOpen(path.join(shared, requested))
    );
    if (
      (typeof opened === "string") !== (typeof ours === "string") ||
      (typeof opened === "string" && opened !== ours)
    )
      mismatches.push(
        `${requested}: os ${JSON.stringify(opened)}, ours ${JSON.stringify(ours)}`
      );
  }
  expect(mismatches).toEqual([]);
  note(context, "F3", "pass");
});
