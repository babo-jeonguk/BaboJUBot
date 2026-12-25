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
  type CleanupNotice,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  cleanupAnswerMs,
  endLimitMs,
  onlyOutsideLeft,
  realClock,
  reportAfter,
  stopProblemOf,
  TreeStopFailure,
  type Clock,
  type LeftRun,
  type ProgramsLeft,
} from "@babojubot/process";
import {
  cleanThroughSupervisor,
  identity,
  recordFile,
  supervisorBoot,
} from "@babojubot/process/recovery";
import { cleanupList, type CleanupSubject } from "./cleanup-list.ts";
import { RuntimeFailure } from "./runtime-failure.ts";
/** 이 서버가 적은 실행의 표식. 그 기록은 도는 실행의 것일 수 있어 지난 실행의 것으로 읽지 않는다. */
const recordedHere = new Set<string>();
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
  recordedHere.add(lease);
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
    return () => {
      rmSync(file, { force: true });
      recordedHere.delete(lease);
    };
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
    recordedHere.delete(lease);
  };
}
/** 복구의 가장 긴 길: 기록들은 나란히 다루므로 실행기 정리의 답 하나와 그 실행기의 끝이다. */
const recoveryEndMs = cleanupAnswerMs + endLimitMs;
export const recoveryMs = reportAfter(recoveryEndMs);
const connectionFolders = (dataDir: string) => path.join(dataDir, "providers");
/** `providers`가 없으면 빈 목록이고, 그 밖의 읽기 실패는 던진다. */
function recordFolders(dataDir: string) {
  const providers = connectionFolders(dataDir);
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
/** 폴더나 기록 하나 때문에 서버가 뜨지 못하면 안 된다. 끝났음을 확인하지 못한 기록은 남기고, 사람이 할 일이 있으면 안내한다. */
export async function recoverProviderProcesses(dataDir: string) {
  for (const subject of await leftIn(dataDir)) cleanupList.accept(subject);
}
/** 풀리지 않은 것만 돌려준다. */
async function leftIn(dataDir: string): Promise<CleanupSubject[]> {
  let folders: ReturnType<typeof recordFolders>;
  try {
    folders = recordFolders(dataDir);
  } catch (cause) {
    diagnostic(
      "warn",
      "recovery.records-unlisted",
      "the provider process records could not be listed; what earlier runs left is not recovered",
      { cause }
    );
    return [
      recordNotice(connectionFolders(dataDir), "inaccessible", () =>
        leftIn(dataDir)
      ),
    ];
  }
  return (await Promise.all(folders.map(leftInFolder))).flat();
}
type RecordFolder = ReturnType<typeof recordFolders>[number];
async function leftInFolder(folder: RecordFolder): Promise<CleanupSubject[]> {
  const { provider, directory } = folder;
  let names: string[];
  try {
    names = recordNames(directory);
  } catch (cause) {
    diagnostic(
      "warn",
      "recovery.provider-records-unread",
      "a provider's process records could not be read; what its earlier runs left is not recovered",
      { fields: { provider }, cause }
    );
    return [
      recordNotice(directory, "inaccessible", () => leftInFolder(folder)),
    ];
  }
  const left = await Promise.all(
    names.map((name) => leftOfRecord(path.join(directory, name)))
  );
  return left.flat();
}
async function leftOfRecord(file: string): Promise<CleanupSubject[]> {
  const verdict = await judgeRecord(file);
  const fields = {
    provider: path.basename(path.dirname(path.dirname(file))),
    record: path.basename(file),
  };
  switch (verdict.kind) {
    case "closed":
      return [];
    case "of-this-server":
      return [];
    case "unconfirmed": {
      const { run, cause } = verdict;
      const stopped = cause instanceof TreeStopFailure;
      diagnostic(
        "warn",
        "recovery.record-unconfirmed",
        "what a run left could not be confirmed to have ended; its record stays",
        {
          fields: {
            ...fields,
            ...(stopped && { problem: stopProblemOf(cause) }),
          },
          cause,
        }
      );
      return [endedRunSubject(run, stopped ? cause.programs : undefined, file)];
    }
    case "unusable":
      diagnostic(
        "warn",
        "recovery.record-kept",
        "a process record could not be read or removed; it stays",
        { fields, cause: verdict.cause }
      );
      return [unusableRecord(file, verdict.cause)];
  }
}
const unusableRecord = (file: string, cause: unknown) =>
  recordNotice(
    file,
    cause instanceof RuntimeFailure ? "invalid" : "inaccessible",
    () => leftOfRecord(file)
  );
/** 그 자리를 다시 보아 같은 까닭이 없으면 풀렸다. 그때 새로 알게 된 것은 따로 알린다. */
function recordNotice(
  place: string,
  problem: Extract<CleanupNotice, { kind: "record" }>["problem"],
  look: () => Promise<CleanupSubject[]>
): CleanupSubject {
  const key = `record:${place}`;
  return {
    key,
    target: { kind: "record", path: place, problem },
    async recheck() {
      const found = await look();
      const same = found.find((subject) => subject.key === key);
      return same
        ? { kind: "still-left", subject: same }
        : { kind: "resolved", found };
    },
  };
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
type RunVerdict =
  | { kind: "closed" }
  /** 정리를 청했지만 끝을 확인하지 못했다. 까닭과 남은 프로그램은 `TreeStopFailure`가 갖는다. */
  | { kind: "unconfirmed"; run: EndedRun; cause: unknown };
type RecordVerdict =
  | RunVerdict
  /** 이 서버가 적은 기록이라 아무것도 판정하지 않았다. 도는 실행의 것일 수 있고, 그 끝은 실행 쪽이 다룬다. */
  | { kind: "of-this-server" }
  /** 기록으로 아무것도 확인할 수 없거나, 끝을 확인한 기록을 지우지 못했다. */
  | { kind: "unusable"; cause: unknown };
async function judgeRecord(file: string): Promise<RecordVerdict> {
  try {
    const record = readRecord(file);
    if (record === undefined) return { kind: "closed" };
    if (ofAnotherBoot(record)) {
      rmSync(file, { force: true });
      return { kind: "closed" };
    }
    const run = EarlierRun.of(record);
    return run ? await judgeRun(run, file) : { kind: "of-this-server" };
  } catch (cause) {
    return { kind: "unusable", cause };
  }
}
/** 다른 부팅의 기록이 가리키는 프로세스는 이미 없다. */
function ofAnotherBoot({ boot }: ProcessRecord) {
  const current = supervisorBoot();
  return boot !== undefined && current !== undefined && boot !== current;
}
/** 기록에서만 만드는, 이 서버가 시작하지 않은 실행. */
class EarlierRun {
  readonly #lease: string;
  readonly supervisor: { pid: number; start: string };
  private constructor(lease: string, supervisor: EarlierRun["supervisor"]) {
    this.#lease = lease;
    this.supervisor = supervisor;
  }
  get lease() {
    return this.#lease;
  }
  /** 이 서버가 적은 기록이면 `undefined`다. 번호만으로는 아무것도 확인하지 않는다: 그 번호는 다시 주어졌을 수 있다. */
  static of({ pid, lease, start, boot }: ProcessRecord) {
    if (lease !== undefined && recordedHere.has(lease)) return undefined;
    const bootUnknown = boot === undefined && process.platform !== "win32";
    if (lease === undefined || start === undefined || bootUnknown)
      throw withoutIdentity(
        `the record of process ${pid} does not hold its marker, exact start and boot`
      );
    return new EarlierRun(lease, { pid, start });
  }
}
const withoutIdentity = (missing: string) =>
  new RuntimeFailure(
    "RECORD_WITHOUT_IDENTITY",
    `${missing}, so what the run left cannot be checked`
  );
/** 다시 확인은 남은 것을 끄므로 도는 실행은 받지 않는다: 끄기가 거절된 실행과 지난 서버의 실행뿐이다. */
type EndedRun = LeftRun | EarlierRun;
/** 확인한 기록을 지우지 못하면 던진다. */
async function judgeRun(run: EndedRun, file?: string): Promise<RunVerdict> {
  const { lease, supervisor: recorded } = run;
  try {
    if (recorded === undefined)
      throw withoutIdentity("the run's supervisor did not tell its start");
    await cleanThroughSupervisor({ lease, recorded });
  } catch (cause) {
    return { kind: "unconfirmed", run, cause };
  }
  recordedHere.delete(lease);
  // 번호는 다시 주어진다. 그 사이 다른 실행이 같은 이름으로 적었으면 지우지 않는다.
  if (file !== undefined && readRecord(file)?.lease === lease)
    rmSync(file, { force: true });
  return { kind: "closed" };
}
/** `home`은 그 실행을 기록한 연결 폴더다. */
export const leftRunSubject = (
  run: LeftRun,
  programs: ProgramsLeft,
  home?: string
) =>
  endedRunSubject(
    run,
    programs,
    home !== undefined && run.supervisor
      ? recordFile(recordFolder(home), run.supervisor.pid)
      : undefined
  );
/** 실행의 표식이 열쇠라, 남은 기록과 이 서버가 남긴 것이 같은 실행이면 하나다. */
function endedRunSubject(
  run: EndedRun,
  programs: ProgramsLeft | undefined,
  file: string | undefined
): CleanupSubject {
  return {
    key: `run:${run.lease}`,
    ...(programs && {
      target: {
        kind: "programs",
        total: programs.group + programs.outside,
        programs: programs.listed.map(({ pid, name }) => ({
          pid,
          ...(name !== undefined && { name }),
        })),
      },
    }),
    async recheck() {
      let verdict: RunVerdict;
      try {
        verdict = await judgeRun(run, file);
      } catch (cause) {
        return {
          kind: "resolved",
          found: file === undefined ? [] : [unusableRecord(file, cause)],
        };
      }
      if (verdict.kind === "closed") return { kind: "resolved" };
      const { cause } = verdict;
      if (!(cause instanceof TreeStopFailure))
        return { kind: "unconfirmed", cause };
      if (cause.programs)
        return {
          kind: "still-left",
          subject: endedRunSubject(run, cause.programs, file),
        };
      // 우리 것인지 모르는 프로그램만 남았다. 알린 프로그램이 모두 없어졌으면 사람이 할 일은 끝났다.
      return onlyOutsideLeft(cause) && programs && allGone(programs)
        ? { kind: "resolved" }
        : { kind: "unconfirmed", cause };
    },
  };
}
const allGone = ({ group, outside, listed }: ProgramsLeft) =>
  listed.length === group + outside && listed.every(({ pid }) => unused(pid));
/** 그 번호의 프로세스가 없다. 다시 주어졌으면 없다고 하지 않는다. */
function unused(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return hasErrorCode("ESRCH")(error);
  }
}
