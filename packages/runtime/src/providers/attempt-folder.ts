import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  attemptEach,
  failureCode,
  settled,
  invariantBroken,
} from "@babojubot/contracts/failure";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { inFolder } from "@babojubot/files";
import {
  makeFolder,
  type OwnedFolder,
  type RecordedFolder,
} from "./owned-folder.ts";
import { RuntimeFailure } from "./runtime-failure.ts";

type Program = {
  end(): void;
  done: Promise<{ ended: boolean; causes: readonly string[] }>;
};
type About = {
  kind: "attempt folder" | "log folder";
  connection: string;
  runId?: string;
};
type Place = Parameters<typeof makeFolder>[0];

/** 이 컴퓨터의 같은 사용자 프로그램은 폴더 안을 바꿀 수 있어, 자격 증명 사본은 확인한 폴더를 거쳐 기록한 이름으로 지운다(`inFolder`). */
export function attemptFolder(place: Place, about: About) {
  const owned = makeFolder(place);
  const { path: folder } = owned;
  const recorded: RecordedFolder = owned;
  const credentials: string[] = [];
  const programs: Program[] = [];
  const writes: Promise<void>[] = [];
  let removal: Promise<void> | undefined;
  let removing = false;
  const refused = () =>
    new RuntimeFailure(
      "attempt_folder_removing",
      `the ${about.kind} of run ${about.runId ?? "(none)"} is being removed; nothing new is started or written in it`
    );
  const removeCredentials = async () =>
    (
      await attemptEach(
        credentials.map((name) => async () => {
          const removed = await inFolder(folder, [], (inside) =>
            rm(inside.at(name), { force: true })
          );
          // 우리가 만든 폴더가 그 자리에 없으면(옮겨짐) 사본을 지웠다는 확인이 아니다. 확인할 수 없는 칸과 함께 실패로 센다.
          switch (removed.state) {
            case "reached":
              return;
            case "absent":
              throw new RuntimeFailure(
                "folder_absent",
                "the attempt folder is gone"
              );
            case "unverifiable":
              throw new RuntimeFailure(
                `folder_${removed.found}`,
                `the attempt folder could not be checked`
              );
          }
        })
      )
    ).map(failureCode);
  function usedBy<T extends Program>(start: () => T): T;
  function usedBy<T>(start: () => T, program: (started: T) => Program): T;
  function usedBy<T>(
    start: () => T,
    program: (started: T) => Program = (started) => started as Program
  ): T {
    if (removing) throw refused();
    const started = start();
    programs.push(program(started));
    return started;
  }
  return {
    path: folder,
    /** 이 폴더를 쓰는 프로그램의 실행 기록이 싣는다. */
    recorded,
    /** 이름을 먼저 기록해, 쓰기가 실패해도 지우기가 그 이름을 지운다. */
    async credential(name: string, contents: string): Promise<string> {
      if (removing) throw refused();
      if (path.basename(name) !== name)
        invariantBroken(`a credential copy is one name in the folder: ${name}`);
      credentials.push(name);
      const at = path.join(folder, name);
      const writing = writeFile(at, contents, { mode: 0o600, flag: "wx" });
      // 쓰기의 실패는 아래 await가 부른 쪽에 넘긴다.
      writes.push(settled(writing));
      await writing;
      if (removing) throw refused();
      return at;
    },
    usedBy,
    remove(): Promise<void> {
      if (!removal) {
        removing = true;
        removal = removeAll();
      }
      return removal;
    },
  };
  async function removeAll(): Promise<void> {
    for (const program of programs) program.end();
    const ended = await Promise.all(programs.map((program) => program.done));
    // 진행 중인 사본 쓰기가 끝난 뒤에 지운다(그 전에 지우면 쓰기가 끝나 사본이 남는다).
    await Promise.all(writes);
    const causes = ended.flatMap((end) => (end.ended ? [] : end.causes));
    if (ended.every((end) => end.ended)) {
      await removeWhole(owned, about);
      return;
    }
    const failed = await removeCredentials();
    owned.abandon();
    diagnostic(
      "warn",
      "provider.attempt-folder-retained",
      "the programs of a run were not confirmed ended; its folder is kept",
      {
        fields: {
          ...about,
          folder,
          causes,
          credentialCopies: credentials.length,
          credentialRemovalFailures: failed,
        },
      }
    );
  }
}
export function startIn<T>(
  folder: AttemptFolder | undefined,
  start: () => T,
  program: (started: T) => Program
): T {
  return folder ? folder.usedBy(start, program) : start();
}
export type AttemptFolder = ReturnType<typeof attemptFolder>;

async function removeWhole(folder: OwnedFolder, about: About): Promise<void> {
  try {
    await folder.remove();
  } catch (error) {
    diagnostic(
      "warn",
      "provider.attempt-folder-kept",
      "the folder of a run could not be removed",
      { fields: { ...about, folder: folder.path }, cause: error }
    );
  }
}
