import { z } from "zod";
import path from "node:path";
import { expect } from "vitest";
import type * as processModule from "@babojubot/process";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { StageTimeout } from "@babojubot/process/test-support";
import type { startProcess } from "./start-process.ts";

// `vi.mock("@babojubot/process")` factory가 이 파일을 불러올 수 있으므로 그 뿌리와 `node:fs/promises`를 값으로 불러오지 않는다.
// 시험이 받은 실제 `prepareSupervisor`·`preparingProcessMs`는 부르는 쪽이 넘긴다.

/** 방금 감독 실행기 준비를 확인하지 못한 뒤의 준비 시도: 앞선 준비가 끝났음을 확인할 수 없어 띄우지 않는다. */
export class SupervisorLockMisuse extends Error {
  override readonly name = "SupervisorLockMisuse";
  readonly code = "SUPERVISOR_LOCK_HELD";
  constructor() {
    super(
      "the previous supervisor preparation could not be confirmed settled; refusing to prepare or launch in this worker"
    );
  }
}

export type PreparedSupervisor = Awaited<
  ReturnType<typeof processModule.prepareSupervisor>
>;

const frameFields = z.record(z.string(), z.unknown());

type WindowsFolderStage =
  "PROCESS_WINDOWS_FOLDER" | "PROCESS_WINDOWS_START_FOLDER";

export function windowsSupervisorHelpers(
  owner: TieredOwner,
  options: {
    folderStage: WindowsFolderStage;
    prepareSupervisor: typeof processModule.prepareSupervisor;
    preparingProcessMs: number;
  }
) {
  let supervisorRestoreUnconfirmed = false;
  /** 복원 호출이 끝났는지 확인하지 못한 기한 실패만 다음 준비를 막는다. */
  const restoreFailure = (error: unknown): never => {
    if (error instanceof StageTimeout) supervisorRestoreUnconfirmed = true;
    throw error;
  };

  const temp = (name: string) =>
    owner.within(owner.make(name), options.folderStage);
  const record = (frame: unknown) => frameFields.parse(frame);

  const prepareSupervisorForTest = async () => {
    if (supervisorRestoreUnconfirmed) throw new SupervisorLockMisuse();
    const prepared = await owner.step(
      "SUPERVISOR_PREPARE",
      () => options.prepareSupervisor(),
      { cap: options.preparingProcessMs }
    );
    if (!prepared.ok) throw prepared;
    expect(prepared).toMatchObject({ ok: true });
    return prepared.file;
  };

  const expectExactSupervisor = (
    prepared: PreparedSupervisor,
    file: string
  ) => {
    if (!prepared.ok) throw prepared;
    expect(prepared).toMatchObject({ ok: true, file });
  };

  /** 감독 실행기 준비를 바꾸기 전에 정상 file로의 복원을 먼저 맡긴다. */
  const restoreSupervisor = (
    baselineFile: string,
    changed: { prepare?: Promise<PreparedSupervisor> }
  ) => {
    owner.acquire(
      () => baselineFile,
      async (file, deadline) => {
        if (changed.prepare !== undefined) {
          try {
            await deadline.within(changed.prepare, "SUPERVISOR_RESTORE", {
              what: "the changed supervisor preparation to settle",
            });
          } catch (error) {
            restoreFailure(error);
          }
        }
        try {
          await deadline.within(
            options.prepareSupervisor({ file }).then((prepared) => {
              expectExactSupervisor(prepared, file);
              return prepared;
            }),
            "SUPERVISOR_RESTORE"
          );
        } catch (error) {
          restoreFailure(error);
        }
      },
      "restoring the prepared supervisor",
      { releaseCap: options.preparingProcessMs }
    );
  };

  const ended = (attempt: ReturnType<typeof startProcess>) =>
    owner.wait(
      owner.observe(attempt.done, "the run did not end"),
      "PROVIDER_RUN_DONE"
    );

  const marker = async () => {
    const file = path.join(await temp("babojubot-job-refused-"), "ran");
    return {
      file,
      script: `require("node:fs").writeFileSync(${JSON.stringify(file)}, "")`,
    };
  };

  return {
    temp,
    record,
    prepareSupervisorForTest,
    expectExactSupervisor,
    restoreSupervisor,
    ended,
    marker,
  };
}
