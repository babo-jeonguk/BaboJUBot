import { attemptAll, attemptEach } from "@babojubot/contracts";

export function createStop({ graceMs, onGraceExpired, log }) {
  let reason;
  return {
    get reason() {
      return reason;
    },
    request(why) {
      if (reason) return;
      reason = why;
      log(why);
      setTimeout(onGraceExpired, graceMs).unref();
    },
    throwIfStopped(where) {
      if (reason) throw new Error(`${where}: ${reason}`);
    },
  };
}

export async function runBootCheckFlow({
  stop,
  log,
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
  const failures = await attemptEach([
    async () => {
      try {
        await serve("first start");
        stop.throwIfStopped("first start");
        expectLeftover();
        await serve("start after a killed server");
        stop.throwIfStopped("start after a killed server");
        expectCleanStart("start after a killed server");
        stop.throwIfStopped("open after another killed server");
        handle = await open();
        expectCleanStart("open after another killed server");
        stop.throwIfStopped("close");
        await closeOpened();
        expectClosed();
        stop.throwIfStopped("after close");
      } catch (error) {
        log(text(error));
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
        log(`cleanup failed: ${text(error)}`);
        throw error;
      }
    },
  ]);
  return { code: failures.length > 0 || stop.reason ? 1 : 0, failures };
}

const text = (error) =>
  error instanceof Error ? error.message : String(error);
