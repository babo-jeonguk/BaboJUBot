import type { prepareSupervisor } from "@babojubot/process";
import { awaitedLater, neverAborted } from "@babojubot/process/test-cleanup";
import {
  StageTimeout,
  manualClock,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { expect, it, vi } from "vitest";
import {
  SupervisorLockMisuse,
  windowsSupervisorHelpers,
} from "./process-windows-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 바뀐 준비를 되돌리는 감독 실행기 복원 호출이 시작되기까지. */
    PROCESS_WINDOWS_RESTORE_CALL: Record<string, never>;
    /** 감독 실행기 복원 정리가 단계 상한을 걸기까지. */
    PROCESS_WINDOWS_RESTORE_LIMIT: Record<string, never>;
  }
}

// 복원이 상한 안에 끝났는지 확인하지 못하면 다음 시험의 준비를 거절해야 한다.
const folders = testFolders({ tier: "quick" });

it("refuses the next preparation when restoring the supervisor times out", async () => {
  const clock = manualClock();
  const rounds = testedRoundsOn(folders, clock, "quick");
  const restoreCalled = folders.signal();
  const held = folders.gate();
  const baseline = "the baseline supervisor";
  const prepareSupervisorMock = vi.fn<typeof prepareSupervisor>((options) => {
    if (options?.file !== baseline)
      return Promise.resolve({ ok: true, file: "the current supervisor" });
    restoreCalled.fire();
    return held
      .wait(neverAborted)
      .then(() => ({ ok: true as const, file: baseline }));
  });
  const helpers = windowsSupervisorHelpers(rounds.owner, {
    folderStage: "PROCESS_WINDOWS_FOLDER",
    prepareSupervisor: prepareSupervisorMock,
    preparingProcessMs: 1_000,
  });
  helpers.restoreSupervisor(baseline, {});
  const settling = awaitedLater(rounds.settle());
  await folders.wait(restoreCalled.arrived, "PROCESS_WINDOWS_RESTORE_CALL");
  await folders.step("PROCESS_WINDOWS_RESTORE_LIMIT", () =>
    clock.whenOnlyScheduled(1_000)
  );
  clock.advance(1_000);
  expect(await settling).toEqual([
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "RELEASE",
      subject: {},
      ms: 1_000,
    }),
  ]);
  rounds.open();
  await expect(helpers.prepareSupervisorForTest()).rejects.toEqual(
    failureOf(SupervisorLockMisuse, { code: "SUPERVISOR_LOCK_HELD" })
  );
  expect(await rounds.settle()).toEqual([]);
});
