import { execFile, type ExecFileException } from "node:child_process";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { pinnedReaderFile } from "../src/workspace.ts";
import { removeFolder } from "@babojubot/process/remove-folder";
import { withCleanup } from "@babojubot/process/test-cleanup";
import { testFolders } from "@babojubot/process/testing";
import { ownedStep, workspaceFolderMs } from "./support.ts";

/**
 * 파일 경계 시험이 임시 폴더를 만드는 곳. 환경별 전체 검증(CI `files-*` job)은 시험용 디스크·공유의 폴더를
 * `BABOJUBOT_FILES_TMPDIR`로 넘겨 그 파일 시스템에서 같은 시험을 돌린다. 없으면 운영체제의 임시 폴더다.
 */
export const filesBase = () => process.env.BABOJUBOT_FILES_TMPDIR || tmpdir();

/**
 * 시험이 띄운 프로그램이 어떻게 끝났는지(실패 원인으로 남긴다). 시한(`timeout`)이나 정리가 죽였으면 그 신호를, 스스로 끝났으면 종료 코드나
 * 띄우기 실패 코드를 적는다.
 */
export const childEnded = (error: ExecFileException) =>
  error.killed
    ? `killed with ${error.signal}`
    : error.signal
      ? `ended by ${error.signal}`
      : `failed (${error.code})`;

/** 시험 파일의 폴더 정리(`testFolders`, `@babojubot/process/testing`). 폴더와 그 안에서 도는 것의 끝을 함께 맡는다. */
export type Folders = ReturnType<typeof testFolders>;
/**
 * 시험마다 새 임시 폴더(`filesBase()` 아래). 시험 파일의 폴더 정리(`folders`)에 먼저 등록한 뒤 만든다. 그 안에서 도는 것(읽는 프로세스,
 * socket 파일 서버, 막은 권한)도 `folders.acquire`·`folders.ownChild`로 얻으면, 정리가 그것을 모두 끝낸 뒤에만 폴더를 지운다(끝나지
 * 않으면 남기고 실패).
 */
export const scratch = (folders: Folders, prefix: string) =>
  folders.within(
    folders.make(prefix, filesBase()),
    workspaceFolderMs,
    `the ${prefix} folder was not made`
  );
/**
 * 지우기의 다시 시도. SMB 등에서는 지운 항목이 잠시 남아 폴더를 바로 지우지 못하므로 기본보다 길게 다시 시도한다. 시험 파일의 폴더
 * 정리(`folderOwner`)와 `remove`가 함께 쓴다.
 */
export const removeRetries = {
  retries: 10,
  retryDelayMs: 200,
  // 폴더 하나 지우기를 기다리는 시한(`testFolders`). 다시 시도 사이 대기의 합(200ms × 1..10 = 11초, `removeFolder`)보다 길게 둔다.
  removeTimeoutMs: 30_000,
} as const;
/**
 * 시험이 띄운 프로그램(읽는 프로세스 `runPinned`, workspace-cases의 명령)이 시한에 닿아 SIGKILL을 받은 뒤 끝(`close`)을 확인하는 시한.
 * 프로그램의 시한(`pinnedRunMs`·`commandMs`)은 신호를 보내는 때이고 끝은 이 몫이다: 그 프로그램을 맡은 소유자가 놓을 때 이 안에 끝을
 * 기다린다(`folderOwner`의 `stopTimeoutMs`, `ownChild`의 놓기 기한). 끝나지 않으면 정리가 실패로 알리고 폴더를 남긴다. 기다리는 시험의
 * 러너 시한은 프로그램마다 그 시한과 이 몫을 따로 더한다. 10초인 까닭: SIGKILL은 잡을 수 없어 프로세스는 곧바로 끝나고, 남는 것은
 * 출력이 닫히는 시간뿐이다(공유 시험 컴퓨터의 부하에서도 1초 안쪽). 이 값은 그 소유자가 시한을 정하지 않은 다른 획득·놓기의 기본
 * 시한이기도 하며, 소유자의 원래 기본값(`testFolders`의 `stopTimeoutMs` 10초)과 같다.
 */
export const childEndMs = 10_000;
/**
 * 시험 파일의 폴더 소유자 설정(`testFolders(afterEach, folderOwner)`): 지우기 다시 시도(`removeRetries`)와 정리 단계마다의 시한
 * (`stopTimeoutMs`). 단계 시한은 시험이 띄운 프로그램이 SIGKILL을 받은 뒤 그 끝(`close`)을 소유자가 기다리는 시한이기도 하다
 * (`childEndMs`, `ownChild`의 놓기).
 */
export const folderOwner = {
  ...removeRetries,
  stopTimeoutMs: childEndMs,
} as const;
/**
 * 본문이 폴더 하나를 지운다(시험의 장면). 실제 지우기(`removeFolder`, 다시 시도 `removeRetries`)를 소유자가 스스로 끝나는 획득으로
 * 얻고 같은 시한(`removeRetries.removeTimeoutMs`)으로 기다린다: 넘겨도 정리가 그 끝을 확인한 뒤에만 상위 폴더를 지운다.
 */
export const remove = (folders: Folders, folder: string) =>
  ownedStep(
    folders,
    `the removal of ${folder}`,
    () =>
      removeFolder(folder, {
        retries: removeRetries.retries,
        retryDelayMs: removeRetries.retryDelayMs,
      }),
    removeRetries.removeTimeoutMs
  );

/** 이 파일 시스템에 없는 기능과 그 오류 코드. 빈 문자열이면 있다(FAT은 링크가 없다). */
export type FeatureGaps = {
  symlink: string;
  hardLink: string;
  junction: string;
};
/**
 * 기능 탐침의 실패가 이 파일 시스템에 그 기능이 없다는 근거면 적용 불가(n/a), 아니면 준비하지 못한 것이라
 * 미검증이다. 같은 오류 코드도 어떤 작업이 실패했는지에 따라 뜻이 달라 작업과 함께 판정한다.
 */
export function gapOutcome(
  feature: keyof FeatureGaps,
  code: string,
  platform: NodeJS.Platform = process.platform
): "n/a" | "unverified" {
  const absent =
    ["ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(code) ||
    // Windows의 ERROR_INVALID_FUNCTION(libuv EISDIR): FAT32는 링크·hard link·정션을 만들지 못한다.
    (platform === "win32" && code === "EISDIR") ||
    absentByFeature(feature, code, platform);
  return absent ? "n/a" : "unverified";
}
/** 기능마다 그 기능에만 있는 "없음"의 근거. */
function absentByFeature(
  feature: keyof FeatureGaps,
  code: string,
  platform: NodeJS.Platform
): boolean {
  switch (feature) {
    // symlink(2)의 EPERM은 링크를 지원하지 않는 파일 시스템뿐이다. Windows의 EPERM은 링크 권한이 없는 계정이다.
    case "symlink":
      return platform !== "win32" && code === "EPERM";
    // link(2)의 EPERM은 권한 정책일 수도 있어 근거가 아니다.
    case "hardLink":
      return false;
    // SMB 공유: 만든 정션을 운영체제가 보지 못한다.
    case "junction":
      return code === "INVISIBLE";
  }
}
/**
 * 만든 정션을 lstat한 결과. 링크로 보이면 "", 운영체제가 보지 못하면(ENOENT) INVISIBLE, 그 밖의 오류는 그 코드,
 * 보이지만 링크가 아니면 NOT_A_LINK.
 */
export function junctionSeen(
  result: { isSymbolicLink(): boolean } | NodeJS.ErrnoException
) {
  if (result instanceof Error)
    return result.code === "ENOENT"
      ? "INVISIBLE"
      : (result.code ?? String(result));
  return result.isSymbolicLink() ? "" : "NOT_A_LINK";
}
let gaps: Promise<FeatureGaps> | undefined;
export const featureGaps = () =>
  (gaps ??= (async () => {
    // 탐지는 모듈을 읽는 때(수집 시점) 한 번 돈다. 시험마다 도는 소유자와 수명이 맞지 않아 탐지가 자기 소유자를 갖고, 몸이 끝나면(성공이든
    // 실패든) 그 정리를 직접 부른다(`withCleanup`: 몸의 실패와 정리의 실패를 함께 알린다). 러너 hook은 시험 밖에서 부를 수 없어, 정리를
    // 받기만 하는 hook을 넘긴다(러너 hook이 아니라 다시 열지도 않는다).
    let cleanup!: () => Promise<void>;
    const probeFolders = testFolders((run) => {
      cleanup = run;
    }, folderOwner);
    return withCleanup(async (defer) => {
      defer(() => cleanup());
      // 이 탐지가 정션을 만들었는데 운영체제가 보지 못한다고 쟀는가(`junctionSeen`의 INVISIBLE). 탐지 폴더의 지우기 목록이 읽는다.
      let junctionInvisible = false;
      // 탐지 폴더는 소유자가 얻고, 쓰는 것이 모두 끝난 것을 확인한 뒤 폴더 단계에서 지운다(앞 단계의 실패가 있으면 남긴다). 하나만
      // 예외다: 이 탐지가 정션을 만들었는데 보이지 않는다고 잰 폴더(SMB 공유)는 그 정션을 클라이언트가 지울 수 없어(rmdir ENOTEMPTY)
      // 지우기 목록에서 빼고 볼륨의 주인에게 넘긴다. CI의 볼륨 정리(`scripts/files/cleanup-windows.ps1`, always)가 공유를 해제하고 디스크
      // 이미지를 떼며 함께 없앤다. 그 밖의 지우기 실패는 정리의 실패다(main은 모든 지우기 실패를 경고로 넘겼다).
      const made = await probeFolders.within(
        probeFolders.acquire(
          () => mkdtemp(path.join(filesBase(), "bjc-probe-")),
          { removeFolders: (folder) => (junctionInvisible ? [] : [folder]) },
          "the feature probe folder",
          { startMs: workspaceFolderMs }
        ),
        workspaceFolderMs,
        "the feature probe folder was not made"
      );
      const probe = await realpath(made);
      const attempt = async (work: () => Promise<unknown>) => {
        try {
          await work();
          return "";
        } catch (error) {
          return (error as NodeJS.ErrnoException).code ?? String(error);
        }
      };
      await writeFile(path.join(probe, "file"), "x");
      await mkdir(path.join(probe, "folder"));
      const symlinkGap = await attempt(async () => {
        await symlink("file", path.join(probe, "link"), "file");
        await symlink("folder", path.join(probe, "folder-link"), "dir");
      });
      const hardLinkGap = await attempt(() =>
        link(path.join(probe, "file"), path.join(probe, "hard"))
      );
      // SMB 공유에 만든 정션은 만들어져도 운영체제가 보지 못한다(lstat ENOENT). 보이는 정션만 있다고 본다.
      const junctionGap = windows
        ? (await attempt(() =>
            symlink(
              path.join(probe, "folder"),
              path.join(probe, "junction"),
              "junction"
            )
          )) ||
          junctionSeen(
            await lstat(path.join(probe, "junction")).catch(
              (error: NodeJS.ErrnoException) => error
            )
          )
        : "not Windows";
      junctionInvisible = junctionGap === "INVISIBLE";
      return {
        symlink: symlinkGap,
        hardLink: hardLinkGap,
        junction: junctionGap,
      };
    });
  })());

export const windows = process.platform === "win32";

/** 읽는 프로세스 하나의 결과. 끝난 코드(성공이면 0), 고른 위치, 읽은 바이트다. */
export type PinnedResult = {
  code: unknown;
  parts: string[] | null;
  bytes: Buffer | null;
};
/**
 * 읽는 프로세스보다 먼저 도는 코드(`--import`). `node:fs/promises`의 함수를 바꿔 끼우고, 바꾼 값이 이 뒤에 가져오는 ES
 * module(`@babojubot/files` 포함)에도 보이게 한다(node:module `syncBuiltinESMExports`). 빈 코드면 아무것도 앞에 두지 않는다.
 */
export const preloadArgs = (code: string) =>
  code === ""
    ? []
    : [
        "--import",
        `data:text/javascript,${encodeURIComponent(
          `${code}\nprocess.getBuiltinModule("node:module").syncBuiltinESMExports();\n`
        )}`,
      ];
/**
 * 바꿔치기를 넣은 읽는 프로세스 하나(`runPinned`)의 상한: 넘기면 SIGKILL을 보낸다(execFile `timeout`·`killSignal`). 이 시한은 신호를
 * 보내는 때이지 끝을 보장하지 않으므로, 그것을 기다리는 시험의 러너 시한은 이 값과 끝 확인(`childEndMs`)을 따로 더한다.
 */
const pinnedRunMs = 30_000;
/** 읽는 프로세스 하나(`runPinned`)를 기다리는 차례 단계의 상한: 그 시한(신호를 보내는 때)과 끝 확인. */
export const pinnedRunStepMs = pinnedRunMs + childEndMs;
/**
 * 서버와 같은 읽는 프로세스(`pinnedReaderFile`)를 띄우되 `preload` 코드를 먼저 돌려 파일 작업 사이에 바꿔치기를 넣는다.
 * `cwd`는 서버처럼 `organizations` 폴더의 실제 경로다.
 */
export const runPinned = (
  folders: Folders,
  cwd: string,
  preload: string,
  options: {
    organizationId?: string;
    requested: string;
    plan?: unknown;
    maxBytes?: number;
  }
) =>
  new Promise<PinnedResult>((resolve) => {
    const organizationId = options.organizationId ?? "organization-one";
    const shared = path.join(cwd, organizationId, "shared");
    // 폴더 정리에 등록한 뒤 띄운다(정리가 시작됐으면 띄우지 않고 던진다). 그 폴더(`cwd`)는 이 프로세스의 끝(`close`)을 확인한 뒤에만
    // 지운다.
    folders.ownChild(() =>
      execFile(
        process.execPath,
        [
          ...preloadArgs(preload),
          pinnedReaderFile,
          JSON.stringify([
            options.maxBytes ?? 1000,
            organizationId,
            options.requested,
            shared,
            shared,
          ]),
        ],
        {
          cwd,
          encoding: "buffer",
          timeout: pinnedRunMs,
          // 시한에 닿은 읽는 프로세스는 잡을 수 없는 신호로 끝낸다: 시험이 넣은 preload가 신호 처리를 바꿔도 남지 않는다(소유자의 놓기
          // `ownChild`와 같은 신호). Windows에는 신호가 없어 Node가 어느 신호든 TerminateProcess로 끝내므로 같은 동작이다.
          killSignal: "SIGKILL",
          env: {
            ...(process.env.SystemRoot
              ? { SystemRoot: process.env.SystemRoot }
              : {}),
            PLAN: JSON.stringify(options.plan ?? {}),
          },
        },
        (error, stdout) => {
          // 종료 코드가 없으면(신호로 끝남) 어떻게 끝났는지를 대신 남긴다. 알려진 종료 코드가 아니므로 시험이 그 값을 실패로 보인다.
          if (error)
            return resolve({
              code: error.code ?? childEnded(error),
              parts: null,
              bytes: null,
            });
          const at = stdout.indexOf(0x0a);
          resolve({
            code: 0,
            parts: JSON.parse(stdout.subarray(0, at).toString("utf8")),
            bytes: stdout.subarray(at + 1),
          });
        }
      )
    );
  });

/** 실제 경로로 푼 임시 폴더. 읽는 프로세스의 `cwd`처럼 링크 없는 경로가 필요할 때 쓴다. */
export const realScratch = async (folders: Folders, prefix: string) =>
  realpath(await scratch(folders, prefix));
