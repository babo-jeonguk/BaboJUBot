import { randomBytes, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  continueAfterFailure,
  hasErrorCode,
  invariantBroken,
  orIfMissing,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import type { Clock } from "@babojubot/process";
import { removeFolder } from "@babojubot/process/remove-folder";
import { placeRecord, recordFolder } from "./place-record.ts";
import { RuntimeFailure } from "./runtime-failure.ts";

const folderNames = [
  "babojubot-attempt",
  "babojubot-agy-log",
  "babojubot-relay",
  "babojubot-opencode-residue",
] as const;
type FolderName = (typeof folderNames)[number];
/** 소켓이 드는 폴더도 있어 짧다: macOS의 소켓 경로 한도는 103바이트다. */
const madeName = new RegExp(`^(?:${folderNames.join("|")})-[0-9a-f]{12}$`);
/** 실행 기록(`.json`)과 갈라, 실행 기록만 아는 앞 판의 복구가 읽지 않는다. */
const extension = ".folder";

const folderRecordSchema = z.object({
  path: z.string(),
  /** 컨테이너에 연결했는지. 그런 폴더는 남은 컨테이너가 없음을 확인한 뒤에만 지운다. */
  container: z.boolean(),
});
type FolderRecord = z.infer<typeof folderRecordSchema>;

/** 이 서버가 지금 쓰는 폴더의 기록 이름. */
const usedHere = new Set<string>();

export type OwnedFolder = {
  readonly path: string;
  /** 폴더 기록이 있는 연결 폴더. */
  readonly home: string;
  /** 이 폴더를 쓰는 실행의 기록이 싣는 이름. */
  readonly record: string;
  /** 폴더를 지운 뒤 그 기록을 지운다. 지우지 못하면 `abandon`한 것과 같고 그 원인으로 거절한다. */
  remove(): Promise<void>;
  /** 이 서버는 더 쓰지 않는다. 지우는 일은 다음 거두기(`collectFolders`)가 맡는다. */
  abandon(): void;
};

/** 그 이름으로 만든 폴더의 모양인지. 기록이 있는지는 보지 않는다. */
export const isNamed = (name: FolderName, folder: string) =>
  path.basename(folder).startsWith(`${name}-`);

/** 폴더보다 그 기록을 먼저 적는다: 어느 순간 서버가 죽어도 다음 시작이 그 폴더를 안다. */
export function makeFolder(options: {
  home: string;
  parent: string;
  name: FolderName;
  container: boolean;
  clock: Clock;
}): OwnedFolder {
  const { home, container, clock } = options;
  const folder = path.resolve(
    options.parent,
    `${options.name}-${randomBytes(6).toString("hex")}`
  );
  const record = randomUUID();
  const file = path.join(recordFolder(home), `${record}${extension}`);
  const abandon = () => void usedHere.delete(record);
  usedHere.add(record);
  try {
    placeRecord(file, { path: folder, container } satisfies FolderRecord);
    makeNew(folder, file);
  } catch (cause) {
    abandon();
    throw cause;
  }
  return {
    path: folder,
    home,
    record,
    abandon,
    async remove() {
      try {
        await removeRecorded(folder, file, clock);
      } finally {
        abandon();
      }
    },
  };
}

/** 이미 있는 폴더는 우리 것이 아니므로, 만들지 못했으면 그것을 가리키는 기록부터 지운다. */
function makeNew(folder: string, file: string) {
  try {
    mkdirSync(folder, { mode: 0o700 });
  } catch (cause) {
    continueAfterFailure(
      () => rmSync(file, { force: true }),
      (error) =>
        diagnostic(
          "warn",
          "recovery.folder-record-kept",
          "the record of a folder that was not made could not be removed",
          { cause: error }
        )
    );
    throw new RuntimeFailure(
      hasErrorCode("EEXIST")(cause) ? "FOLDER_NAME_TAKEN" : "FOLDER_NOT_MADE",
      `the folder ${folder} could not be made`,
      { cause }
    );
  }
}

async function removeRecorded(folder: string, file: string, clock: Clock) {
  await removeFolder(folder, { clock });
  rmSync(file, { force: true });
}

/** 실행 기록이 싣는 것. */
export type RecordedFolder = Pick<OwnedFolder, "home" | "record">;

/** 실행이 쓰는 폴더의 기록 이름들. 실행 기록과 폴더 기록은 한 자리에 있어야 거두기가 둘을 견준다. */
export const recordsOf = (home: string, folders: readonly RecordedFolder[]) =>
  folders.map((folder) =>
    folder.home === home
      ? folder.record
      : invariantBroken(
          "a run uses a folder that is recorded for another connection"
        )
  );

/** 남은 컨테이너의 정리. `unchecked`는 볼 Docker 환경이 없어 묻지 않았다. */
export type ContainersCleared = "confirmed" | "unchecked" | "failed";

function clearOfContainers(containers: ContainersCleared): boolean {
  switch (containers) {
    case "confirmed":
      return true;
    case "unchecked":
    case "failed":
      return false;
  }
}

/**
 * 어느 실행 기록도 적지 않은 폴더를 지운다. 실행 기록은 끝을 확인한 뒤에만 없어지므로, 그런 폴더를 쓰는 프로그램은 띄우지 않았거나
 * 끝났다. `held`는 남은 실행 기록이 적은 이름이고, 다 읽지 못하면 던진다: 누가 쓰는지 몰라 모두 둔다.
 */
export async function collectUnheld(
  home: string,
  containers: ContainersCleared,
  held: () => ReadonlySet<string>,
  clock: Clock
) {
  // 두 목록은 한 동기 구간에서 읽는다: 그 사이에 실행이 폴더를 놓으며 제 기록을 남길 수 없다.
  const unused = folderRecordNames(home).filter(
    (record) => !usedHere.has(record)
  );
  if (unused.length === 0) return;
  const holding = held();
  await Promise.all(
    unused
      .filter((record) => !holding.has(record))
      .map((record) => removeUnused(home, record, containers, clock))
  );
}

/** 이 연결에 남은 폴더 기록의 이름들. */
export const folderRecordNames = (home: string) =>
  orIfMissing(() => readdirSync(recordFolder(home)), hasErrorCode("ENOENT"), [])
    .filter((name) => name.endsWith(extension))
    .map((name) => name.slice(0, -extension.length));

async function removeUnused(
  home: string,
  record: string,
  containers: ContainersCleared,
  clock: Clock
) {
  const file = path.join(recordFolder(home), `${record}${extension}`);
  const kept = (why: "containers" | "failed", options?: { cause: unknown }) =>
    diagnostic(
      "warn",
      "recovery.folder-kept",
      "a folder that no run uses stays; the next server start tries again",
      {
        fields: { provider: path.basename(home), record, why, containers },
        ...options,
      }
    );
  await continueAfterFailure(
    async () => {
      const found = readFolderRecord(file);
      if (found === undefined) return;
      if (found.container && !clearOfContainers(containers))
        return kept("containers");
      await removeRecorded(found.path, file, clock);
    },
    (cause) => kept("failed", { cause })
  );
}

/** 우리가 만드는 모양의 폴더만 돌려준다. 기록이 없으면 `undefined`이고, 그 폴더가 이미 없는 것은 지우기가 받는다. */
function readFolderRecord(file: string): FolderRecord | undefined {
  const text = orIfMissing(
    () => readFileSync(file, "utf8"),
    hasErrorCode("ENOENT"),
    undefined
  );
  if (text === undefined) return undefined;
  const refused = (why: string, options?: ErrorOptions) =>
    new RuntimeFailure(
      "RECORD_UNREADABLE",
      `the folder record ${path.basename(file)} ${why}`,
      options
    );
  let record: FolderRecord;
  try {
    record = folderRecordSchema.parse(JSON.parse(text));
  } catch (cause) {
    throw refused("is not in the form this product writes", { cause });
  }
  if (
    !path.isAbsolute(record.path) ||
    !madeName.test(path.basename(record.path))
  )
    throw refused("does not name a folder this product makes");
  const found = orIfMissing(
    () => lstatSync(record.path),
    hasErrorCode("ENOENT", "ENOTDIR"),
    undefined
  );
  if (found && !found.isDirectory())
    throw refused("names something that is not a folder");
  return record;
}
