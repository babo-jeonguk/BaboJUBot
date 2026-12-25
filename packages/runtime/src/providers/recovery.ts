import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  readdirSync,
  renameSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  continueAfterFailure,
  hasErrorCode,
  orIfMissing,
  invariantBroken,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  cleanupAnswerMs,
  endLimitMs,
  realClock,
  reportAfter,
  treeStopMs,
  type Clock,
} from "@babojubot/process";
import {
  groupAlive,
  holdsLease,
  identity,
  members,
  cleanThroughSupervisor,
} from "@babojubot/process/recovery";
import { RuntimeFailure } from "./runtime-failure.ts";
const boot = () =>
  readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Windows는 다른 프로그램이 파일을 열어 둔 동안 덮어쓰기를 거절한다. 잠깐이므로 약 5초 동안 다시 시도한다.
export const startSaveTries = 20;
const startSaveRetryMs = 250;
export function recordProcess(
  home: string,
  tree: {
    pid: number;
    lease: string;
    supervisorStart: Promise<string | undefined>;
  },
  {
    platform = process.platform,
    clock = realClock,
  }: { platform?: NodeJS.Platform; clock?: Clock } = {}
) {
  const { pid, lease } = tree;
  const directory = path.join(home, "processes");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${pid}.json`);
  const temp = `${file}.tmp`;
  // recordProcess는 실행 직후에 돌아 동기여야 하므로 publishFile 대신 자기 임시 이름·이름 바꾸기를 둔다.
  const write = (record: object) => {
    try {
      writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
      renameSync(temp, file);
    } catch (e) {
      continueAfterFailure(
        () => rmSync(temp, { force: true }),
        (cleanup) =>
          diagnostic(
            "warn",
            "recovery.temporary-record-kept",
            "a temporary process record could not be removed",
            { cause: cleanup }
          )
      );
      throw e;
    }
  };
  if (platform === "linux") {
    write({ ...identity(pid), boot: boot(), lease });
    return () => rmSync(file, { force: true });
  }
  write({ pid, lease });
  let forgotten = false;
  const saveStart = (start: string, tries: number) => {
    if (forgotten) return;
    try {
      write({ pid, lease, start });
    } catch (error) {
      if (tries <= 1) {
        diagnostic(
          "warn",
          "recovery.start-time-unsaved",
          "could not save a process start time",
          { cause: error }
        );
        return;
      }
      clock.setTimeout(() => saveStart(start, tries - 1), startSaveRetryMs, {
        holdsProcess: false,
      });
    }
  };
  void tree.supervisorStart.then((start) => {
    if (start !== undefined) saveStart(start, startSaveTries);
  });
  return () => {
    forgotten = true;
    rmSync(file, { force: true });
  };
}
/** 번호로 프로세스가 있는지 본다. 권한이 없어 거절돼도 있는 것이다. Windows에서도 동작한다. */
function processAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
type Recorded = {
  ours?: { pid: number; start: string };
  settle: () => Promise<void>;
};
const nothingLeft: Recorded = { settle: async () => {} };
/** 살아 있는 실행기의 끄기(유예 2초, 마지막 확인 10초, 확인하지 못한 것 2초)보다 길다. */
export const recordedEndLimitMs = 20_000;
/** 기록 하나를 복구하는 정리: 실행기 정리의 답과 기록한 프로세스의 끝. */
export const recordRecoveryMs = cleanupAnswerMs + recordedEndLimitMs;
/** 복구 정리를 기다리는 시험의 기록 하나: 위 길에 실행기의 끝을 더한다. */
export const recoveryRecordMs = recordRecoveryMs + endLimitMs;
export const recoveryMs = (records: number) =>
  reportAfter(records * recoveryRecordMs);
/** 기록한 트리의 정리: 그 기록들의 복구를 기다린 뒤 그 트리를 끈다. 보고 여유는 그 합에 한 번만 붙는다. */
export const recordedTreeCleanupMs = (records: number) => {
  if (!Number.isSafeInteger(records) || records < 0)
    invariantBroken(
      `records must be a whole number of 0 or more, got ${records}`
    );
  return reportAfter(records * recoveryRecordMs + treeStopMs);
};
const leftoverTexts = {
  RECORDED_GROUP_STILL_RUNNING: "Recorded process group did not stop",
  REMAINING_GROUP_UNIDENTIFIED: "Cannot identify the remaining process group",
  REMAINING_PROCESS_UNIDENTIFIED: "Cannot identify a remaining process",
  RECORDED_START_TOO_COARSE:
    "The recorded start is too coarse to identify a remaining process",
  ORPHAN_GROUP_UNAUTHENTICATED:
    "Cannot authenticate an orphaned provider process group",
};
/** 우리 것인지, 끝났는지 확인하지 못해 기록을 남기는 까닭. */
const leftover = (code: keyof typeof leftoverTexts) =>
  new RuntimeFailure(code, `${leftoverTexts[code]}; manual cleanup required`);
const untilEnded = (
  running: () => boolean,
  ours?: Recorded["ours"]
): Recorded => ({
  ours,
  settle: async () => {
    const deadline = Date.now() + recordedEndLimitMs;
    while (running()) {
      if (Date.now() >= deadline)
        throw leftover("RECORDED_GROUP_STILL_RUNNING");
      await delay(250);
    }
  },
});
const unidentified = (
  remains: () => boolean,
  code: keyof typeof leftoverTexts
): Recorded => ({
  settle: async () => {
    if (remains()) throw leftover(code);
  },
});
function recordedWithoutProc(
  saved: { pid: number; start?: string; started?: number },
  platform: NodeJS.Platform
): Recorded {
  if (saved.start !== undefined && /^\d+$/.test(saved.start))
    return {
      ours: { pid: saved.pid, start: saved.start },
      settle: async () => {},
    };
  if (!processAlive(saved.pid))
    // 대표는 끝났는데 자식이 남았으면 번호만으로 우리 것인지 알 수 없다. 표식으로 확인되는 것만 끈다.
    return platform !== "win32" && groupAlive(saved.pid)
      ? unidentified(
          () => groupAlive(saved.pid),
          "REMAINING_GROUP_UNIDENTIFIED"
        )
      : nothingLeft;
  return unidentified(
    () => processAlive(saved.pid),
    saved.started === undefined
      ? "REMAINING_PROCESS_UNIDENTIFIED"
      : "RECORDED_START_TOO_COARSE"
  );
}
/** `providers`가 없으면 빈 목록이고, 그 밖의 읽기 실패는 던진다. */
function recordFolders(dataDir: string) {
  const providers = path.join(dataDir, "providers");
  return orIfMissing(
    () => readdirSync(providers),
    hasErrorCode("ENOENT"),
    []
  ).map((provider) => ({
    provider,
    directory: path.join(providers, provider, "processes"),
  }));
}
/** 쓰다 만 임시 파일 등 다른 이름은 기록이 아니다. */
function recordNames(directory: string) {
  return orIfMissing(
    () => readdirSync(directory),
    hasErrorCode("ENOENT"),
    []
  ).filter((name) => /^\d+\.json$/.test(name));
}
/** 복구와 달리 읽지 못한 자리를 넘기지 않고 던진다: 부르는 쪽은 빈 목록을 "남은 기록 없음"으로 쓴다. */
export function processRecordPids(dataDir: string): number[] {
  return recordFolders(dataDir).flatMap(({ directory }) =>
    recordNames(directory).map((name) => Number.parseInt(name, 10))
  );
}
export async function recoverProviderProcesses(
  dataDir: string,
  { platform = process.platform }: { platform?: NodeJS.Platform } = {}
) {
  // 기록 폴더를 읽지 못해도 서버는 뜬다. 읽지 못한 자리는 경고하고 넘기며, 그 기록은 다음 시작 때 다시 본다.
  const folders =
    continueAfterFailure(
      () => recordFolders(dataDir),
      (error) =>
        diagnostic(
          "warn",
          "recovery.records-unlisted",
          "the provider process records could not be listed; leftover processes are not recovered at this start",
          { cause: error }
        )
    ) ?? [];
  for (const { provider, directory } of folders) {
    const files = continueAfterFailure(
      () => recordNames(directory),
      (error) =>
        diagnostic(
          "warn",
          "recovery.provider-records-unread",
          "a provider's process records could not be read; they are not recovered at this start",
          { fields: { provider }, cause: error }
        )
    );
    if (files === undefined) continue;
    for (const name of files) {
      const file = path.join(directory, name);
      // 기록 하나 때문에 서버가 뜨지 못하면 안 된다. 끝났음을 확인하지 못한 기록은 남겨 다음 시작 때 다시 본다.
      try {
        const saved = readRecord(file);
        if (saved) await recoverRecord(saved, platform);
        rmSync(file, { force: true });
      } catch (error) {
        diagnostic(
          "warn",
          "recovery.record-kept",
          "a process record could not be recovered; it stays for the next start",
          { fields: { provider, record: name }, cause: error }
        );
      }
    }
  }
}
/** 번호 말고는 없어도 된다: /proc가 없는 시스템의 기록에는 시작 시각·부팅 식별자가 없고 `started`는 나중에 채워진다. */
// 1번은 신호를 보내면 모든 프로세스에 간다. 이 번호는 명령에도 쓰이니 숫자인지 꼭 본다.
const processRecordSchema = z.object({
  pid: z.number().int().gt(1),
  start: z.string().optional(),
  boot: z.string().optional(),
  lease: z.string().optional(),
  started: z.number().optional(),
});
type ProcessRecord = z.infer<typeof processRecordSchema>;
/** 파일을 읽지 못한 오류는 그대로 던져 기록을 남긴다. */
function readRecord(file: string) {
  let saved: unknown;
  try {
    saved = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if (e instanceof SyntaxError) return undefined;
    throw e;
  }
  const record = processRecordSchema.safeParse(saved);
  return record.success &&
    record.data.pid === Number(path.basename(file, ".json"))
    ? record.data
    : undefined;
}
async function recoverRecord(saved: ProcessRecord, platform: NodeJS.Platform) {
  // 다른 부팅의 기록이 가리키는 프로세스는 이미 없다.
  if (platform === "linux" && saved.boot !== boot()) return;
  // 우리 것인지는 정리 전에 본다(표식 정리가 표식을 가진 구성원을 끈 뒤에는 그것으로 확인할 수 없다).
  const recorded =
    platform === "linux"
      ? await recordedLinuxGroup(saved)
      : recordedWithoutProc(saved, platform);
  // 그룹 밖(새 세션)으로 나간 자손도 이 실행 시도의 표식을 가지므로 감독 실행기에 정리만 청한다. 신호는 확인한 바로 그 프로세스에만 간다.
  const lease = platform === "win32" ? undefined : saved.lease;
  if (lease || recorded.ours)
    // 기록한 실행기의 시작 시각 뒤에 생긴, 환경을 읽을 수 없는 이 사용자의 프로그램은 우리 것일 수 있어 확인하지 못한 것으로 남는다.
    await cleanThroughSupervisor({
      lease,
      since: runStart(saved, platform),
      recorded: recorded.ours,
    });
  await recorded.settle();
}
/** 실행기가 견주는 단위다(Linux 부팅 뒤 clock tick, macOS epoch 뒤 마이크로초). 모르면(예전 기록) 확인하지 못한 것을 찾지 않는다. */
function runStart(saved: ProcessRecord, platform: NodeJS.Platform) {
  return platform !== "win32" &&
    saved.start !== undefined &&
    /^\d+$/.test(saved.start)
    ? saved.start
    : undefined;
}
async function recordedLinuxGroup(saved: ProcessRecord): Promise<Recorded> {
  let leader: ReturnType<typeof identity> | undefined;
  try {
    leader = identity(saved.pid);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const remaining = members(saved.pid);
  let memberHoldsLease = false;
  for (const member of remaining)
    if (saved.lease && (await holdsLease(member.pid, saved.lease))) {
      memberHoldsLease = true;
      break;
    }
  const ours =
    leader !== undefined &&
    leader.start === saved.start &&
    leader.group === saved.pid;
  if (ours || memberHoldsLease)
    return untilEnded(
      () => members(saved.pid).length > 0,
      ours && saved.start !== undefined
        ? { pid: saved.pid, start: saved.start }
        : undefined
    );
  if (!leader && remaining.length)
    return unidentified(
      () => members(saved.pid).length > 0,
      "ORPHAN_GROUP_UNAUTHENTICATED"
    );
  return nothingLeft;
}
