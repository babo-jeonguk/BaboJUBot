import { attemptAll, attemptEach } from "@babojubot/contracts";
import { BootCheckFailure } from "./boot-check-output.ts";

/** 유예 뒤 부르기는 받은 시계(`setTimeout`만 씀)에 맡긴다: 실제 실행은 프로세스를 붙잡지 않는 타이머를, 시험은 주입 시계를 준다. */
export function createStop({ graceMs, onGraceExpired, clock }) {
  let reason;
  return {
    get reason() {
      return reason;
    },
    request(why) {
      if (reason) return;
      reason = why;
      clock.setTimeout(onGraceExpired, graceMs);
    },
    throwIfStopped(step) {
      if (reason)
        throw new BootCheckFailure({
          code: "STEP_STOPPED",
          step,
          stop: reason,
        });
    },
  };
}

export async function runBootCheckFlow({
  stop,
  report,
  note,
  folder,
  serve,
  expectLeftover,
  expectCleanStart,
  open,
  close,
  expectClosed,
  stops,
  removeFolder,
}) {
  let handle;
  const closeOpened = async () => {
    if (!handle) return;
    const opened = handle;
    handle = undefined;
    await close(opened);
  };
  const reportFailure = (error, step) => {
    for (const leaf of leaves(error))
      if (leaf instanceof BootCheckFailure) {
        report(leaf.result);
        if (leaf.detail !== undefined) note(leaf.detail);
      } else {
        report({ code: "STEP_FAILED", step });
        note(
          leaf instanceof Error ? (leaf.stack ?? leaf.message) : String(leaf)
        );
      }
  };
  let step;
  const failures = await attemptEach([
    // 멈춤은 단계 바로 뒤에 보고, 그 단계의 확인은 멈추지 않았을 때만 한다.
    async () => {
      try {
        step = "first start";
        await serve(step);
        stop.throwIfStopped(step);
        expectLeftover();
        step = "start after a killed server";
        await serve(step);
        stop.throwIfStopped(step);
        expectCleanStart(step);
        step = "open after another killed server";
        handle = await open();
        stop.throwIfStopped(step);
        expectCleanStart(step);
        step = "close";
        await closeOpened();
        stop.throwIfStopped(step);
        expectClosed();
      } catch (error) {
        reportFailure(error, step);
        throw error;
      }
    },
    // 끄기가 모두 성공해야 폴더를 지운다: 끄지 못한 프로세스가 쓰는 폴더는 남긴다.
    async () => {
      try {
        await attemptAll(
          [closeOpened, ...stops()],
          "the boot check could not stop everything it started"
        );
        await removeFolder();
      } catch (error) {
        reportFailure(error, "cleanup");
        report({ code: "FOLDER_LEFT", folder });
        throw error;
      }
    },
  ]);
  const stepStopped = failures
    .flatMap(leaves)
    .some(
      (leaf) =>
        leaf instanceof BootCheckFailure && leaf.result.code === "STEP_STOPPED"
    );
  if (stop.reason && !stepStopped)
    report({ code: "STOPPED", stop: stop.reason });
  return { code: failures.length > 0 || stop.reason ? 1 : 0, failures };
}

const leaves = (error) =>
  error instanceof AggregateError ? error.errors.flatMap(leaves) : [error];
