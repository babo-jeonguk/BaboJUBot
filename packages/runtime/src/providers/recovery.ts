import { readFileSync, rmSync, readdirSync } from "node:fs";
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
  stopProblemOf,
  TreeStopFailure,
  type Clock,
  type LeftRun,
  type ProgramsLeft,
  type TreeRecord,
} from "@babojubot/process";
import {
  bootIdPattern,
  cleanThroughSupervisor,
  recordFile,
  supervisorBoot,
} from "@babojubot/process/recovery";
import {
  cleanupList,
  type CleanupSubject,
  type Finding,
} from "./cleanup-list.ts";
import {
  collectUnheld,
  folderRecordNames,
  recordsOf,
  type ContainersCleared,
  type RecordedFolder,
} from "./owned-folder.ts";
import { placeRecord, recordFolder } from "./place-record.ts";
import { RuntimeFailure } from "./runtime-failure.ts";
/** 이 서버가 적었고 끝을 확인하지 못한 실행의 표식. 그 기록은 도는 실행의 것일 수 있어 지난 실행의 것으로 읽지 않는다. */
const recordedHere = new Set<string>();
/** 실행 하나의 기록. `folders`는 그 실행이 쓰는 폴더이고, `forget`은 실행의 끝을 확인한 뒤 부른다. */
export function runRecord(
  home: string,
  folders: readonly RecordedFolder[],
  clock: Clock
): TreeRecord & { forget: () => void } {
  const folder = recordFolder(home);
  const uses = recordsOf(home, folders);
  let forget = () => {};
  return {
    folder,
    save(identity) {
      const file = recordFile(folder, identity.lease);
      placeRecord(file, { ...identity, folders: uses });
      recordedHere.add(identity.lease);
      forget = () => {
        for (const subject of closeOwnRecord(identity.lease, file, clock))
          cleanupList.accept(subject);
      };
    },
    forget: () => forget(),
  };
}
/** 이 서버가 적은 실행의 끝을 확인한 뒤의 `closeRecord`다. */
function closeOwnRecord(lease: string, file: string, clock: Clock) {
  recordedHere.delete(lease);
  return closeRecord(file, clock);
}
/** 끝을 확인한 실행의 기록을 지운다. 지우지 못하면 그 기록이 남은 것이고, 다시 확인은 지우기만 한다. */
function closeRecord(file: string, clock: Clock): CleanupSubject[] {
  try {
    rmSync(file, { force: true });
    return [];
  } catch (cause) {
    return [
      keptRecord(file, cause, async () => closeRecord(file, clock), clock),
    ];
  }
}
const connectionFolders = (dataDir: string) => path.join(dataDir, "providers");
/** `providers`가 없으면 빈 목록이고, 그 밖의 읽기 실패는 던진다. */
function recordFolders(dataDir: string) {
  const providers = connectionFolders(dataDir);
  return orIfMissing(
    () => readdirSync(providers),
    hasErrorCode("ENOENT"),
    []
  ).map((provider) => {
    const home = path.join(providers, provider);
    return { provider, home, directory: recordFolder(home) };
  });
}
/** 쓰다 만 임시 파일(`.json.tmp`)은 기록이 아니다. */
function recordNames(directory: string) {
  return orIfMissing(
    () => readdirSync(directory),
    hasErrorCode("ENOENT"),
    []
  ).filter((name) => name.endsWith(".json"));
}
/** 이 연결에 남은 실행 기록이 적은 폴더들. 읽지 못한 기록이 하나라도 있으면 던진다. */
const heldFolders = (home: string) =>
  new Set(
    recordNames(recordFolder(home)).flatMap(
      (name) => readRecord(path.join(recordFolder(home), name))?.folders ?? []
    )
  );
/** 실행 기록을 판정한 뒤 부른다. */
async function collectFolders(
  home: string,
  containers: ContainersCleared,
  clock: Clock
) {
  await continueAfterFailure(
    () => collectUnheld(home, containers, () => heldFolders(home), clock),
    (cause) =>
      diagnostic(
        "warn",
        "recovery.folders-kept",
        "which folders a run still uses could not be read; all of them stay",
        { fields: { provider: path.basename(home) }, cause }
      )
  );
}
/** 풀린 실행만 적던 폴더도 그때 거둔다. 그 사이의 컨테이너는 묻지 않아, 컨테이너에 연결한 폴더는 다음 시작이 거둔다. */
const thenCollect =
  (recheck: () => Promise<Finding>, collect: () => Promise<void>) =>
  async () => {
    const finding = await recheck();
    if (finding.kind === "resolved") await collect();
    return finding;
  };
const homeOf = (file: string) => path.dirname(path.dirname(file));
/** 지난 실행이 남긴 폴더를 거둔다. 실행 기록의 복구와 남은 컨테이너의 정리 뒤, 새 실행을 시작하기 전에 부른다. */
export async function collectRunFolders(
  dataDir: string,
  containers: ContainersCleared,
  clock: Clock
) {
  await continueAfterFailure(
    () =>
      Promise.all(
        recordFolders(dataDir).map(({ home }) =>
          collectFolders(home, containers, clock)
        )
      ),
    (cause) =>
      diagnostic(
        "warn",
        "recovery.folders-unlisted",
        "the folders of earlier runs could not be listed; they stay",
        { cause }
      )
  );
}
/** 이 제품 폴더에 실행들이 남긴 것. 다 읽지 못했으면 `unconfirmed`다: "남은 것 없음"으로 읽지 않는다. */
export type RunsLeft =
  | { state: "clear" }
  | {
      state: "left";
      /** 끝을 확인하지 못한 실행 기록에 적힌 실행기의 번호들. */
      pids: readonly number[];
      /** 남은 폴더 기록의 수. */
      folders: number;
    }
  | { state: "unconfirmed"; cause: unknown };
export function runsLeft(dataDir: string): RunsLeft {
  try {
    const homes = recordFolders(dataDir);
    const pids = homes
      .flatMap(({ directory }) =>
        recordNames(directory).flatMap((name) => {
          const record = readRecord(path.join(directory, name));
          return record ? [record.pid] : [];
        })
      )
      .toSorted((a, b) => a - b);
    const folders = homes.flatMap(({ home }) => folderRecordNames(home)).length;
    return pids.length === 0 && folders === 0
      ? { state: "clear" }
      : { state: "left", pids, folders };
  } catch (cause) {
    return { state: "unconfirmed", cause };
  }
}
/** 폴더나 기록 하나 때문에 서버가 뜨지 못하면 안 된다. 끝났음을 확인하지 못한 기록은 남기고, 사람이 할 일이 있으면 안내한다. */
export async function recoverProviderProcesses(dataDir: string, clock: Clock) {
  for (const subject of await leftIn(dataDir, clock))
    cleanupList.accept(subject);
}
/** 풀리지 않은 것만 돌려준다. */
async function leftIn(
  dataDir: string,
  clock: Clock
): Promise<CleanupSubject[]> {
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
      recordNotice(
        connectionFolders(dataDir),
        "inaccessible",
        () => leftIn(dataDir, clock),
        () => collectRunFolders(dataDir, "unchecked", clock)
      ),
    ];
  }
  return (
    await Promise.all(folders.map((folder) => leftInFolder(folder, clock)))
  ).flat();
}
type RecordFolder = ReturnType<typeof recordFolders>[number];
async function leftInFolder(
  folder: RecordFolder,
  clock: Clock
): Promise<CleanupSubject[]> {
  const { provider, home, directory } = folder;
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
      recordNotice(
        directory,
        "inaccessible",
        () => leftInFolder(folder, clock),
        () => collectFolders(home, "unchecked", clock)
      ),
    ];
  }
  const left = await Promise.all(
    names.map((name) => leftOfRecord(path.join(directory, name), clock))
  );
  return left.flat();
}
const leftOfRecord = async (file: string, clock: Clock) =>
  leftBy(file, await judgeRecord(file, clock), clock);
function leftBy(
  file: string,
  verdict: RecordVerdict,
  clock: Clock
): CleanupSubject[] {
  switch (verdict.kind) {
    case "ended":
    case "supervisor-gone":
      return closeRecord(file, clock);
    case "of-this-server":
      return [];
    case "unconfirmed": {
      const { lease, cause } = verdict;
      const stopped = cause instanceof TreeStopFailure;
      diagnostic(
        "warn",
        "recovery.record-unconfirmed",
        "what a run left could not be confirmed to have ended; its record stays",
        {
          fields: {
            ...recordFields(file),
            ...(stopped && { problem: stopProblemOf(cause) }),
          },
          cause,
        }
      );
      return [
        recordedRunSubject(
          file,
          lease,
          stopped ? cause.programs : undefined,
          clock
        ),
      ];
    }
    case "unusable":
      return [
        keptRecord(file, verdict.cause, () => leftOfRecord(file, clock), clock),
      ];
  }
}
const recordFields = (file: string) => ({
  provider: path.basename(path.dirname(path.dirname(file))),
  record: path.basename(file),
});
function keptRecord(
  file: string,
  cause: unknown,
  look: () => Promise<CleanupSubject[]>,
  clock: Clock
) {
  diagnostic(
    "warn",
    "recovery.record-kept",
    "a process record could not be read or removed; it stays",
    { fields: recordFields(file), cause }
  );
  return recordNotice(
    file,
    cause instanceof RuntimeFailure ? "invalid" : "inaccessible",
    look,
    () => collectFolders(homeOf(file), "unchecked", clock)
  );
}
/** 그 자리를 다시 보아 같은 까닭이 없으면 풀렸다. 그때 새로 알게 된 것은 따로 알린다. */
function recordNotice(
  place: string,
  problem: Extract<CleanupNotice, { kind: "record" }>["problem"],
  look: () => Promise<CleanupSubject[]>,
  collect: () => Promise<void>
): CleanupSubject {
  const key = `record:${place}`;
  return {
    key,
    target: { kind: "record", path: place, problem },
    recheck: thenCollect(async () => {
      const found = await look();
      const same = found.find((subject) => subject.key === key);
      return same
        ? { kind: "still-left", subject: same }
        : { kind: "resolved", found };
    }, collect),
  };
}
const processRecordSchema = z.object({
  pid: z.number(),
  /** 실행기가 읽는 정수 그대로다. 실행기가 읽지 못했거나 예전 판의 기록이면 없다. */
  start: z.string().regex(/^\d+$/).optional(),
  /** Windows에는 없고, 실행기가 읽지 못했으면 없다. */
  boot: z.string().regex(bootIdPattern).optional(),
  lease: z.string().min(1).optional(),
  /** 이 실행이 쓰는 폴더의 기록 이름. 폴더를 기록하지 않던 앞 판의 기록에는 없다. */
  folders: z.array(z.string()).optional(),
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
  // 앞 판은 실행기의 번호로 이름 지었다.
  if (![record.lease, record.pid].some((own) => `${own}.json` === name))
    throw refused("is named after neither its marker nor its process");
  return record;
}
type RunVerdict =
  | { kind: "ended" }
  /**
   * Windows에서 실행기가 사라졌다. 트리는 끝나는 중이고 그 끝은 볼 수 없다. 다시 물어도 같은 답이라 기록을 지우고 폴더를 거두어 본다:
   * 아직 쥔 것이 있어 지우지 못한 폴더는 그 기록이 남아 다음 시작이 다시 거둔다.
   */
  | { kind: "supervisor-gone" }
  /** 정리를 청했지만 끝을 확인하지 못했다. 까닭과 남은 프로그램은 `TreeStopFailure`가 갖는다. */
  | { kind: "unconfirmed"; lease: string; cause: unknown };
type RecordVerdict =
  /** 기록이 없는 것도 끝난 것이다. */
  | RunVerdict
  /** 이 서버가 적은 기록이라 아무것도 판정하지 않았다. 도는 실행의 것일 수 있고, 그 끝은 실행 쪽이 다룬다. */
  | { kind: "of-this-server" }
  /** 기록으로 아무것도 확인할 수 없다. */
  | { kind: "unusable"; cause: unknown };
async function judgeRecord(file: string, clock: Clock): Promise<RecordVerdict> {
  let run: EarlierRun | undefined;
  try {
    const record = readRecord(file);
    if (record === undefined || ofAnotherBoot(record)) return { kind: "ended" };
    run = EarlierRun.of(record);
  } catch (cause) {
    return { kind: "unusable", cause };
  }
  return run ? judgeRun(run, clock) : { kind: "of-this-server" };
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
async function judgeRun(
  { lease, supervisor: recorded }: EndedRun,
  clock: Clock
): Promise<RunVerdict> {
  try {
    if (recorded === undefined)
      throw withoutIdentity("the run's supervisor did not tell its start");
    return {
      kind: await cleanThroughSupervisor({ lease, recorded, clock }),
    };
  } catch (cause) {
    return { kind: "unconfirmed", lease, cause };
  }
}
/** 이 서버가 `home`(연결 폴더)에 기록한 실행. `restEnded`는 트리 말고도 실행이 기록을 지우기 전에 볼 것을 지금까지 모두 보았는지 답한다. */
export type RecordedRun = { home: string; restEnded: () => boolean };
/** 이 서버의 실행이 남긴 것. 트리가 끝났어도 나머지를 다 보지 못한 실행의 기록과 폴더는 다음 시작에 맡긴다. */
export const leftRunSubject = (
  run: LeftRun,
  programs: ProgramsLeft | undefined,
  clock: Clock,
  recorded?: RecordedRun
): CleanupSubject => ({
  ...programsSubject(run.lease, programs),
  recheck: async () => {
    const verdict = await judgeRun(run, clock);
    switch (verdict.kind) {
      case "unconfirmed":
        return stillLeft(verdict.cause, (now) =>
          leftRunSubject(run, now, clock, recorded)
        );
      case "ended":
      case "supervisor-gone":
        break;
    }
    if (!recorded?.restEnded()) return { kind: "resolved" };
    const { home } = recorded;
    const found = closeOwnRecord(
      run.lease,
      recordFile(recordFolder(home), run.lease),
      clock
    );
    await collectFolders(home, "unchecked", clock);
    return { kind: "resolved", found };
  },
});
/** 지난 실행의 기록이 가리키는 것. 다시 확인은 그 기록을 처음부터 판정한다. */
const recordedRunSubject = (
  file: string,
  lease: string,
  programs: ProgramsLeft | undefined,
  clock: Clock
): CleanupSubject => ({
  ...programsSubject(lease, programs),
  recheck: thenCollect(
    async () => {
      const verdict = await judgeRecord(file, clock);
      switch (verdict.kind) {
        case "unconfirmed":
          return stillLeft(verdict.cause, (now) =>
            recordedRunSubject(file, lease, now, clock)
          );
        case "ended":
        case "supervisor-gone":
        case "of-this-server":
        case "unusable":
          return { kind: "resolved", found: leftBy(file, verdict, clock) };
      }
    },
    () => collectFolders(homeOf(file), "unchecked", clock)
  ),
});
/** 우리 것으로 확인된 프로그램이 없으면 사람이 할 일이 없어 안내하지 않는다. */
const programsSubject = (
  lease: string,
  programs: ProgramsLeft | undefined
): Pick<CleanupSubject, "key" | "target"> => ({
  key: `run:${lease}`,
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
});
/** 남은 것을 세었으면 그 답으로 바꾸고, 세지 못했으면 앞서 알린 것을 둔다. 우리 것인지 모르는 것만 남았으면 로그에만 남긴다. */
function stillLeft(
  cause: unknown,
  subjectOf: (programs: ProgramsLeft | undefined) => CleanupSubject
): Finding {
  if (!(cause instanceof TreeStopFailure))
    return { kind: "unconfirmed", cause };
  if (cause.programs)
    return { kind: "still-left", subject: subjectOf(cause.programs) };
  switch (cause.leftReason) {
    case "UNCHECKED":
      diagnostic(
        "warn",
        "recovery.only-unknown-left",
        "programs that may be an ended run's could not be checked; none is known to be its own",
        { fields: { problem: stopProblemOf(cause) }, cause }
      );
      return { kind: "still-left", subject: subjectOf(undefined) };
    case undefined:
    case "TREE_NOT_ENDED":
    case "UNCOUNTED":
    case "PROGRAM_NOT_ENDED":
    case "PROGRAM_END_UNREAD":
    case "JOB_NOT_EMPTIED":
      return { kind: "unconfirmed", cause };
  }
}
