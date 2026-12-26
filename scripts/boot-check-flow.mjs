import { inspect } from "node:util";
import { attemptAll, attemptEach, combinedParts } from "@babojubot/contracts";
import { BootCheckFailure, noteOf } from "./boot-check-output.ts";

/** 유예 뒤 부르기는 받은 시계(`setTimeout`만 씀)에 맡긴다: 실제 실행은 프로세스를 붙잡지 않는 타이머를, 시험은 주입 시계를 준다. */
export function createStop({ graceMs, onGraceExpired, clock }) {
  let reason;
  const controller = new AbortController();
  return {
    get reason() {
      return reason;
    },
    get signal() {
      return controller.signal;
    },
    request(why) {
      if (reason) return;
      reason = why;
      controller.abort(why);
      clock.setTimeout(() => onGraceExpired(reason), graceMs);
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

export const serveSteps = [
  {
    name: "first start",
    after: ({ expectLeftover }) => expectLeftover(),
  },
  {
    name: "start after a killed server",
    after: ({ expectCleanStart }, name) => expectCleanStart(name),
  },
];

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
  stopServers,
  stopPostgres,
  removeFolder,
}) {
  let handle;
  const closeOpened = async () => {
    if (!handle) return;
    const opened = handle;
    handle = undefined;
    await close(opened);
  };
  // 모르는 실패는 단계마다 한 줄로 알린다: 라이브러리가 묶은 오류의 수가 결과 줄 수를 정하지 않게.
  const reportFailure = (error, step) => {
    const all = combinedParts(error);
    const unknown = all.filter((leaf) => !(leaf instanceof BootCheckFailure));
    for (const leaf of all)
      if (leaf instanceof BootCheckFailure) {
        report(leaf.result);
        const text = noteOf(leaf);
        if (text !== undefined) note(text);
      }
    if (unknown.length === 0) return;
    report({ code: "STEP_FAILED", step });
    for (const leaf of unknown) note(inspect(leaf));
  };
  let step;
  const failures = await attemptEach([
    // 멈춤은 다음 일에 들어가기 전에 본다: 열기·닫기 도중 멈춰도 그 결과는 확인한다.
    async () => {
      try {
        for (const serveStep of serveSteps) {
          step = serveStep.name;
          await serve(step);
          stop.throwIfStopped(step);
          await serveStep.after({ expectLeftover, expectCleanStart }, step);
        }
        step = "open after another killed server";
        stop.throwIfStopped(step);
        handle = await open();
        expectCleanStart(step);
        step = "close";
        stop.throwIfStopped(step);
        await closeOpened();
        await expectClosed();
        stop.throwIfStopped("after close");
      } catch (error) {
        reportFailure(error, step);
        throw error;
      }
    },
    // 끄기가 모두 성공해야 폴더를 지운다: 끄지 못한 프로세스가 쓰는 폴더는 남긴다.
    // Postgres는 서버 트리의 그룹 밖에 있어 트리 끄기에 맡기지 않고 먼저 멈춘다.
    async () => {
      try {
        await attemptAll(
          [closeOpened, stopPostgres, ...stopServers()],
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
    .flatMap(combinedParts)
    .some(
      (leaf) =>
        leaf instanceof BootCheckFailure && leaf.result.code === "STEP_STOPPED"
    );
  if (stop.reason && !stepStopped)
    report({ code: "STOPPED", stop: stop.reason });
  return { code: failures.length > 0 || stop.reason ? 1 : 0, failures };
}
