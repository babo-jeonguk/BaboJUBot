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
import { cleanThroughSupervisor, identity } from "@babojubot/process/recovery";
import { RuntimeFailure } from "./runtime-failure.ts";
const boot = () =>
  readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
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
/** 기록 하나를 복구하는 데 드는 가장 긴 길: 실행기 정리의 답. */
const recordRecoveryMs = cleanupAnswerMs;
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
/** 끝났음을 확인하지 못하면 까닭과 함께 던진다. 번호만으로는 아무것도 확인하지 않는다: 그 번호는 다시 주어졌을 수 있다. */
async function recoverRecord(saved: ProcessRecord, platform: NodeJS.Platform) {
  // 다른 부팅의 기록이 가리키는 프로세스는 이미 없다.
  if (platform === "linux" && saved.boot !== boot()) return;
  const { pid, lease, start } = saved;
  if (!lease || start === undefined || !/^\d+$/.test(start))
    throw new RuntimeFailure(
      "RECORD_WITHOUT_IDENTITY",
      `the record of process ${pid} does not hold its marker and exact start, so what the run left cannot be checked`
    );
  await cleanThroughSupervisor({ lease, recorded: { pid, start } });
}
