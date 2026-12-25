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
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  cleanupAnswerMs,
  endLimitMs,
  realClock,
  reportAfter,
  stopProblemOf,
  treeStopMs,
  TreeStopFailure,
  type Clock,
} from "@babojubot/process";
import {
  cleanThroughSupervisor,
  identity,
  recordFile,
  supervisorBoot,
} from "@babojubot/process/recovery";
import { RuntimeFailure } from "./runtime-failure.ts";
/** 이 연결 폴더의 실행 기록이 있는 자리. */
export const recordFolder = (home: string) => path.join(home, "processes");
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
  const boot = supervisorBoot();
  const directory = recordFolder(home);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = recordFile(directory, pid);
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
    write({ ...identity(pid), boot, lease });
    return () => rmSync(file, { force: true });
  }
  write({ pid, boot, lease });
  let forgotten = false;
  const saveStart = (start: string, tries: number) => {
    if (forgotten) return;
    try {
      write({ pid, boot, lease, start });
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
/** 복구의 가장 긴 길: 기록들은 나란히 다루므로 실행기 정리의 답 하나와 그 실행기의 끝이다. */
const recoveryEndMs = cleanupAnswerMs + endLimitMs;
export const recoveryMs = reportAfter(recoveryEndMs);
/** 기록한 트리의 정리: 복구를 기다린 뒤 그 트리를 끈다. 보고 여유는 그 합에 한 번만 붙는다. */
export const recordedTreeCleanupMs = reportAfter(recoveryEndMs + treeStopMs);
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
/** 폴더를 읽지 못해도 서버는 뜬다. 읽지 못한 자리는 경고하고 넘기며, 그 기록은 다음 시작 때 다시 본다. */
function readableRecords(dataDir: string) {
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
  return folders.flatMap(({ provider, directory }) => {
    const names = continueAfterFailure(
      () => recordNames(directory),
      (error) =>
        diagnostic(
          "warn",
          "recovery.provider-records-unread",
          "a provider's process records could not be read; they are not recovered at this start",
          { fields: { provider }, cause: error }
        )
    );
    return (names ?? []).map((name) => ({
      provider,
      name,
      file: path.join(directory, name),
    }));
  });
}
/** 기록 하나 때문에 서버가 뜨지 못하면 안 된다. 끝났음을 확인하지 못한 기록은 남겨 다음 시작 때 다시 본다. */
export async function recoverProviderProcesses(dataDir: string) {
  await Promise.all(
    readableRecords(dataDir).map(async ({ provider, name, file }) => {
      const verdict = await recoverRecord(file);
      switch (verdict.kind) {
        case "closed":
          return;
        case "unconfirmed":
          diagnostic(
            "warn",
            "recovery.record-unconfirmed",
            "what a run left could not be confirmed to have ended; its record stays for the next start",
            {
              fields: {
                provider,
                record: name,
                problem: stopProblemOf(verdict.failure),
              },
              cause: verdict.failure,
            }
          );
          return;
        case "failed":
          diagnostic(
            "warn",
            "recovery.record-kept",
            "a process record could not be recovered; it stays for the next start",
            { fields: { provider, record: name }, cause: verdict.cause }
          );
          return;
      }
    })
  );
}
const processRecordSchema = z.object({
  pid: z.number(),
  /** 실행기가 읽는 정수 그대로다. 시작을 알리기 전에 서버가 죽었거나 예전 판의 기록이면 없다. */
  start: z.string().regex(/^\d+$/).optional(),
  /** Windows에는 없다. */
  boot: z.string().optional(),
  lease: z.string().min(1).optional(),
});
type ProcessRecord = z.infer<typeof processRecordSchema>;
/** 기록이 없으면 `undefined`다: 서버를 잃은 실행기는 제 트리의 끝을 확인하면 제 기록을 지운다. */
function readRecord(file: string): ProcessRecord | undefined {
  const text = orIfMissing(
    () => readFileSync(file, "utf8"),
    hasErrorCode("ENOENT"),
    undefined
  );
  if (text === undefined) return undefined;
  const name = path.basename(file);
  const refused = (why: string, options?: ErrorOptions) =>
    new RuntimeFailure(
      "RECORD_UNREADABLE",
      `the process record ${name} ${why}`,
      options
    );
  let record: ProcessRecord;
  try {
    record = processRecordSchema.parse(JSON.parse(text));
  } catch (cause) {
    throw refused("is not in the form this product writes", { cause });
  }
  if (`${record.pid}.json` !== name)
    throw refused(`is of another process, ${record.pid}`);
  return record;
}
/** 끝났음을 확인했을 때만 `closed`이고 그때만 기록이 지워진다. */
type RecordVerdict =
  | { kind: "closed" }
  /** 정리를 청했지만 끝을 확인하지 못했다. 까닭과 남은 프로그램은 실패가 갖는다. */
  | { kind: "unconfirmed"; failure: TreeStopFailure }
  /** 기록으로 아무것도 확인할 수 없거나, 확인한 기록을 지우지 못했다. */
  | { kind: "failed"; cause: unknown };
async function recoverRecord(file: string): Promise<RecordVerdict> {
  try {
    const record = readRecord(file);
    if (record !== undefined) {
      await confirmEnded(record);
      rmSync(file, { force: true });
    }
    return { kind: "closed" };
  } catch (error) {
    return error instanceof TreeStopFailure
      ? { kind: "unconfirmed", failure: error }
      : { kind: "failed", cause: error };
  }
}
/** 번호만으로는 아무것도 확인하지 않는다: 그 번호는 다시 주어졌을 수 있다. */
async function confirmEnded({ pid, lease, start, boot }: ProcessRecord) {
  const current = supervisorBoot();
  // 다른 부팅의 기록이 가리키는 프로세스는 이미 없다.
  if (boot !== undefined && current !== undefined && boot !== current) return;
  const bootUnknown = boot === undefined && process.platform !== "win32";
  if (lease === undefined || start === undefined || bootUnknown)
    throw new RuntimeFailure(
      "RECORD_WITHOUT_IDENTITY",
      `the record of process ${pid} does not hold its marker, exact start and boot, so what the run left cannot be checked`
    );
  await cleanThroughSupervisor({ lease, recorded: { pid, start } });
}
