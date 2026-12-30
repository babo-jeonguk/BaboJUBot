import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { attemptAll } from "@babojubot/contracts";
import { only, present } from "@babojubot/contracts/testing";
import { z } from "zod";
import { runTree, type TreeRun, realClock } from "@babojubot/process";
import { removeFolder } from "@babojubot/process/remove-folder";
import {
  acquireRun,
  ownedTreeRunCapMs,
  ownedTreeRunEndMs,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { probeEnvironment } from "@babojubot/process/test-support";
import { pinnedReaderFile, pinnedReadLimitMs } from "../src/workspace.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 본문이 시험의 장면으로 폴더 하나를 지우기까지. */
    WORKSPACE_REMOVE: Record<string, never>;
  }
}

/**
 * 파일 경계 시험이 임시 폴더를 만드는 곳. 환경별 전체 검증(CI `files-*` job)은 실행이 끝나면 통째로 버리는 시험용 디스크·공유의 폴더를
 * `BABOJUBOT_FILES_TMPDIR`로 넘겨 그 파일 시스템에서 같은 시험을 돌린다. 없으면 운영체제의 임시 폴더다.
 */
const testVolume = () => process.env.BABOJUBOT_FILES_TMPDIR || undefined;
export const filesBase = () => testVolume() ?? tmpdir();

export type Folders = Pick<
  TieredOwner,
  "make" | "within" | "step" | "acquire" | "own"
>;

/** 실제 경로로 푼 임시 폴더. 읽는 프로세스의 `cwd`처럼 링크 없는 경로가 필요할 때 쓴다. */
export const realScratch = async (folders: Folders, prefix: string) => {
  const made = await folders.within(
    folders.make(prefix, filesBase()),
    "SERVER_WORKSPACE"
  );
  return folders.step("SERVER_WORKSPACE", () => realpath(made));
};

/**
 * 본문이 폴더 하나를 지운다(시험의 장면). SMB 등에서는 지운 항목이 잠시 남아 바로 지우지 못하므로 기본보다 길게 다시 시도한다.
 * 다시 시도 사이 대기의 합(200ms × 1..10 = 11초)은 단계 상한 안이다.
 */
export const remove = (folders: Pick<Folders, "step">, folder: string) =>
  folders.step("WORKSPACE_REMOVE", () =>
    removeFolder(folder, { retries: 10, retryDelayMs: 200, clock: realClock })
  );

/**
 * 링크 기능 하나의 탐침 판정: 있음, 이 파일 시스템에 없다는 근거가 있는 적용 불가(FAT의 링크 등), 확인하지 못한 미검증(만들기의
 * 원래 오류를 싣는다). 판정은 탐침이 한 번 내리고(`gapOutcome`) 시험은 그 판정만 읽는다.
 */
export type LinkGap =
  | { verdict: "present" }
  | { verdict: "n/a"; code: string }
  | { verdict: "unverified"; code: string; error: unknown };
/** 이 파일 시스템의 링크 기능 판정과 이름을 견주는 방식. */
export type VolumeFeatures = {
  symlink: LinkGap;
  hardLink: LinkGap;
  junction: LinkGap;
  caseSensitive: boolean;
  /** NFC로 만든 이름을 NFD로 열 수 있는가. */
  normalizationInsensitive: boolean;
};
type LinkFeature = "symlink" | "hardLink" | "junction";
/**
 * 기능 탐침의 실패가 이 파일 시스템에 그 기능이 없다는 근거면 적용 불가(n/a), 아니면 준비하지 못한 것이라
 * 미검증이다. 같은 오류 코드도 어떤 작업이 실패했는지에 따라 뜻이 달라 작업과 함께 판정한다.
 */
export function gapOutcome(
  feature: LinkFeature,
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
function absentByFeature(
  feature: LinkFeature,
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
/** 만든 정션을 운영체제가 보지 못하거나(`INVISIBLE`, lstat ENOENT) 본 것이 링크가 아니다(`NOT_A_LINK`). */
export class JunctionUnseen extends Error {
  override readonly name = "JunctionUnseen";
  readonly code: "INVISIBLE" | "NOT_A_LINK";
  constructor(code: JunctionUnseen["code"], cause?: unknown) {
    super(
      `the junction just made is ${code === "INVISIBLE" ? "not visible" : "not a link"}`,
      { cause }
    );
    this.code = code;
  }
}

/** 만든 정션을 lstat한 결과로 본 판정. 링크로 보이면 undefined, 그 밖의 lstat 실패는 원래 오류 그대로 돌려준다. */
export function junctionUnseen(
  result: { isSymbolicLink(): boolean } | NodeJS.ErrnoException
): unknown {
  if (result instanceof Error)
    return result.code === "ENOENT"
      ? new JunctionUnseen("INVISIBLE", result)
      : result;
  return result.isSymbolicLink() ? undefined : new JunctionUnseen("NOT_A_LINK");
}

export const windows = process.platform === "win32";

const gapOf = (feature: LinkFeature, error: unknown): LinkGap => {
  const code =
    error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : String(error);
  return gapOutcome(feature, code) === "n/a"
    ? { verdict: "n/a", code }
    : { verdict: "unverified", code, error };
};
/** 링크 하나를 만들어 보고 판정한다. `seen`은 만든 뒤 운영체제가 그것을 보는지 본다(정션). 판정은 받은 실패를 그대로 싣는다. */
export const linkAttempt = (
  feature: LinkFeature,
  work: () => unknown,
  seen: () => unknown = () => undefined
): LinkGap => {
  try {
    work();
    const unseen = seen();
    return unseen === undefined
      ? { verdict: "present" }
      : gapOf(feature, unseen);
  } catch (error) {
    return gapOf(feature, error);
  }
};
/**
 * 이 시험이 링크 기능을 쓸 수 있는가: 있으면 `present`, 없다는 근거가 있으면 `n/a`(건너뜀). 확인하지 못했으면 건너뛰지 않고 만들기의
 * 원래 오류로 실패한다.
 */
export function linkUse(gap: LinkGap): "present" | "n/a" {
  switch (gap.verdict) {
    case "present":
      return "present";
    case "n/a":
      return "n/a";
    case "unverified":
      throw gap.error;
  }
}
/** 잰 링크 기능을 시험의 `needs`에 넘길 필요조건으로 바꾼다. 확인하지 못한 기능은 그 원래 오류로 시험 파일을 실패시킨다. */
export const linkNeed = (need: "file-links" | "hard-links", gap: LinkGap) =>
  probeEnvironment({
    need,
    probe: () =>
      linkUse(gap) === "present" ? { value: true } : { missing: gapText(gap) },
  });
/** 오류를 글로: 운영체제 오류의 code·syscall·path와 message, 그 원인(`cause`)을 차례로 잇는다. */
export function causeText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { code, syscall, path: at } = error as NodeJS.ErrnoException;
  const fields = [code, syscall, at].filter((field) => field !== undefined);
  const own = fields.length
    ? `${fields.join(" ")}: ${error.message}`
    : error.message;
  return error.cause === undefined
    ? own
    : `${own} (cause: ${causeText(error.cause)})`;
}
/** 시험이 남기는 없는 기능의 까닭: 적용 불가는 그 코드, 미검증은 탐침의 원래 오류 전체(`causeText`). */
export function gapReason(
  what: string,
  gap: Exclude<LinkGap, { verdict: "present" }>
) {
  return gap.verdict === "n/a"
    ? `${what} 없음(${gap.code})`
    : `${what} 지원을 확인하지 못함(${causeText(gap.error)})`;
}
/** 보고서에 적는 판정: 있으면 `yes`, 아니면 그 코드와 판정. */
export function gapText(gap: LinkGap) {
  switch (gap.verdict) {
    case "present":
      return "yes";
    case "n/a":
    case "unverified":
      return `${gap.code} (${gap.verdict})`;
  }
}
/** 그 이름으로 열리는가. 없음 말고 다른 실패는 탐침의 실패다. */
const opens = (file: string) =>
  statSync(file, { throwIfNoEntry: false }) !== undefined;
function look(probe: string, made: { invisible?: true }): VolumeFeatures {
  writeFileSync(path.join(probe, "file"), "x");
  mkdirSync(path.join(probe, "folder"));
  const symlinkGap = linkAttempt("symlink", () => {
    symlinkSync("file", path.join(probe, "link"), "file");
    symlinkSync("folder", path.join(probe, "folder-link"), "dir");
  });
  const hardLinkGap = linkAttempt("hardLink", () =>
    linkSync(path.join(probe, "file"), path.join(probe, "hard"))
  );
  // SMB 공유에 만든 정션은 만들어져도 운영체제가 보지 못한다(lstat ENOENT). 보이는 정션만 있다고 본다.
  const junctionGap: LinkGap = windows
    ? linkAttempt(
        "junction",
        () =>
          symlinkSync(
            path.join(probe, "folder"),
            path.join(probe, "junction"),
            "junction"
          ),
        () => {
          const unseen = junctionUnseen(
            lstatOrError(path.join(probe, "junction"))
          );
          // 보이지 않는 정션을 본 순간 정리 방식이 정해진다: 뒤의 재기가 실패해도 그대로 쓴다.
          if (unseen instanceof JunctionUnseen && unseen.code === "INVISIBLE")
            made.invisible = true;
          return unseen;
        }
      )
    : { verdict: "n/a", code: "not Windows" };
  const korean = "한글.md";
  writeFileSync(path.join(probe, korean.normalize("NFC")), "x");
  return {
    symlink: symlinkGap,
    hardLink: hardLinkGap,
    junction: junctionGap,
    caseSensitive: !opens(path.join(probe, "FILE")),
    normalizationInsensitive: opens(path.join(probe, korean.normalize("NFD"))),
  };
}
const lstatOrError = (file: string) => {
  try {
    return lstatSync(file);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const failure: NodeJS.ErrnoException = error;
    return failure;
  }
};
/**
 * 잰 탐침 폴더를 치운다. 정션이 보이지 않는다고 잰 폴더(SMB 공유)는 클라이언트가 지울 수 없어(rmdir ENOTEMPTY), 통째로 버리는 시험용
 * 볼륨(`volume`)을 받은 실행에서만 그 볼륨의 주인에게 넘긴다: CI의 볼륨 정리(`scripts/files/cleanup-windows.ps1`, always)가 함께 없앤다.
 * 넘길 주인이 없으면 지워 보고, 지우지 못하면 그 실패로 수집이 실패한다.
 */
export async function probeCleanup(
  made: { invisible?: true },
  volume: string | undefined,
  removeProbe: () => Promise<void>
) {
  if (made.invisible && volume !== undefined) return;
  await removeProbe();
}
/** 탐침 폴더 하나를 만들어 재고 그 자리에서 치운다(`probeCleanup`). 재기의 실패와 치우기의 실패를 함께 알린다. */
async function probeVolume(): Promise<VolumeFeatures> {
  // 만든 경로를 바로 정리 범위에 넣고, 실제 경로 풀기부터 재기 안에서 한다.
  const probe = mkdtempSync(path.join(filesBase(), "bjc-probe-"));
  const made: { invisible?: true } = {};
  let measured: VolumeFeatures | undefined;
  await attemptAll(
    [
      () => {
        measured = look(realpathSync(probe), made);
      },
      () =>
        probeCleanup(made, testVolume(), () =>
          removeFolder(probe, {
            retries: 10,
            retryDelayMs: 200,
            clock: realClock,
          })
        ),
    ],
    "the volume probe failed"
  );
  return present(measured, "the features of the test volume");
}
let features: Promise<VolumeFeatures> | undefined;
/** 시험 파일을 읽는 때(수집 시점) 한 번 잰다. 소유자 없이 자기 폴더를 열고 닫아 값만 남긴다. */
export const volumeFeatures = () => (features ??= probeVolume());

type PinnedLaunch = {
  cwd: string;
  /** 읽는 프로세스보다 먼저 도는 module의 주소. */
  preload?: string;
  organizationId?: string;
  requested: string;
  plan?: unknown;
  maxBytes?: number;
};
type PinnedResult = {
  code: number | string;
  parts: string[] | null;
  bytes: Buffer | null;
};
type PinnedRunDetail =
  | { code: "RUN_REJECTED"; index: number }
  | { code: "NOT_STARTED"; index: number; reason: string }
  | { code: "STOPPED"; index: number; stoppedBy: string; stderr: string };

function pinnedRunMessage(detail: PinnedRunDetail) {
  switch (detail.code) {
    case "RUN_REJECTED":
      return `pinned reader ${detail.index} failed without a result`;
    case "NOT_STARTED":
      return `pinned reader ${detail.index} did not start: ${detail.reason}`;
    case "STOPPED":
      return `pinned reader ${detail.index} was stopped at its ${detail.stoppedBy} limit`;
  }
}
/**
 * 시험이 띄운 읽는 프로세스가 결과 없이 거절했거나(원인은 그 거절), 시작하지 못했거나, 상한으로 꺼졌다. `index`는 함께 띄운 것
 * 가운데 그 차례다.
 */
export class PinnedRunFailure extends Error {
  override readonly name = "PinnedRunFailure";
  readonly code: PinnedRunDetail["code"];
  readonly detail: PinnedRunDetail;
  constructor(detail: PinnedRunDetail, options?: ErrorOptions) {
    super(pinnedRunMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

const pinnedTree = (launch: PinnedLaunch, signal: AbortSignal) => {
  const organizationId = launch.organizationId ?? "organization-one";
  const shared = path.join(launch.cwd, organizationId, "shared");
  const maxBytes = launch.maxBytes ?? 1000;
  return runTree({
    command: [process.execPath],
    args: [
      ...(launch.preload === undefined ? [] : ["--import", launch.preload]),
      pinnedReaderFile,
      JSON.stringify([
        maxBytes,
        organizationId,
        launch.requested,
        shared,
        shared,
      ]),
    ],
    cwd: launch.cwd,
    env: {
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      PLAN: JSON.stringify(launch.plan ?? {}),
    },
    limitMs: pinnedReadLimitMs,
    signal,
    maxOutputBytes: maxBytes + 64 * 1024,
    overflow: "stop",
    clock: realClock,
  });
};
/** 끝난 실행 하나의 결과. 0이 아닌 끝은 종료 코드(신호로 끝났으면 그 신호)를 돌려주고, 시험이 그 값을 판정한다. */
function pinnedResult(run: TreeRun, index: number): PinnedResult {
  if (!run.started)
    throw new PinnedRunFailure(
      { code: "NOT_STARTED", index, reason: run.reason },
      { cause: run.error }
    );
  if (run.stopped)
    throw new PinnedRunFailure({
      code: "STOPPED",
      index,
      stoppedBy: run.stopped,
      stderr: run.stderr.toString("utf8"),
    });
  if (run.code !== 0)
    return {
      code: run.code ?? `ended by ${run.signal}`,
      parts: null,
      bytes: null,
    };
  const at = run.stdout.indexOf(0x0a);
  return {
    code: 0,
    parts: z
      .array(z.string())
      .parse(JSON.parse(run.stdout.subarray(0, at).toString("utf8"))),
    bytes: run.stdout.subarray(at + 1),
  };
}

/**
 * 함께 띄운 실행들의 끝을 저마다 분류해(결과 없는 거절·시작 실패·멈춤) 차례대로 결과를 돌려준다. 하나의 실패가 다른 실행의 분류를
 * 건너뛰지 않고, 실패는 모두 그 차례와 원인을 싣고 함께 던진다.
 */
export async function pinnedOutcomes(
  settled: readonly PromiseSettledResult<TreeRun>[]
): Promise<PinnedResult[]> {
  const results: PinnedResult[] = [];
  await attemptAll(
    settled.map((outcome, index) => () => {
      if (outcome.status === "rejected")
        throw new PinnedRunFailure(
          { code: "RUN_REJECTED", index },
          { cause: outcome.reason }
        );
      results[index] = pinnedResult(outcome.value, index);
    }),
    "pinned readers failed"
  );
  return results;
}

/**
 * 서버와 같은 읽는 프로세스(`pinnedReaderFile`)를 함께 띄우되 저마다 `preload`를 먼저 돌려 파일 작업 사이에 바꿔치기를 넣는다.
 * 한 물결을 획득 하나로 맡겨 모두의 끝을 기다린 뒤 결과를 차례대로 돌려주고, 실패는 모두 모아 던진다. 출력은 바이트 그대로다.
 * `cwd`는 서버처럼 `organizations` 폴더의 실제 경로다.
 */
export async function runPinnedAll(
  folders: Pick<Folders, "acquire" | "within" | "own">,
  launches: readonly PinnedLaunch[]
): Promise<PinnedResult[]> {
  const settled = await folders.within(
    acquireRun(
      folders,
      async (signal) => {
        const ended = await Promise.allSettled(
          launches.map((launch) => pinnedTree(launch, signal))
        );
        // 결과 없이 거절한 실행이 있으면 획득이 실패해야 정리가 그 끝을 확인하지 못한 것으로 폴더를 남긴다. 그 실패에 다른 실행의 분류도 싣는다.
        if (ended.some((outcome) => outcome.status === "rejected"))
          await pinnedOutcomes(ended);
        return ended;
      },
      `${launches.length} pinned reader(s)`,
      {
        cap: ownedTreeRunCapMs(pinnedReadLimitMs),
        endMs: ownedTreeRunEndMs,
      }
    ),
    "TREE_RUN_END"
  );
  return pinnedOutcomes(settled);
}

/** 읽는 프로세스 하나(`runPinnedAll`의 물결 하나). */
export const runPinned = async (
  folders: Pick<Folders, "acquire" | "within" | "own">,
  launch: PinnedLaunch
) => only(await runPinnedAll(folders, [launch]), "the reading process");
