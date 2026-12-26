import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  type PathLike,
} from "node:fs";
import { hasErrorCode } from "@babojubot/contracts/failure";

/** `held`는 쓰는 쪽을 연 프로세스가 있고 `released`는 하나도 없다. */
export type PipeWriters =
  | { state: "held" | "released" | "missing" | "not-a-pipe" }
  | { state: "unreadable"; cause: unknown };

/** 이름 있는 통로(FIFO)의 쓰는 쪽을 쥔 프로세스가 있는지 한 번 본다. 기다리지 않고, 링크를 따라가지 않는다. Windows에는 이런 통로가 없다. */
export function pipeWriters(pipe: PathLike): PipeWriters {
  let opened: number;
  try {
    opened = openSync(
      pipe,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
    );
  } catch (cause) {
    return hasErrorCode("ENOENT")(cause)
      ? { state: "missing" }
      : { state: "unreadable", cause };
  }
  try {
    if (!fstatSync(opened).isFIFO()) return { state: "not-a-pipe" };
    // 쓰는 쪽이 없으면 0을 읽고, 있는데 온 것이 없으면 EAGAIN이다.
    return {
      state: readSync(opened, Buffer.alloc(1)) === 0 ? "released" : "held",
    };
  } catch (cause) {
    return hasErrorCode("EAGAIN")(cause)
      ? { state: "held" }
      : { state: "unreadable", cause };
  } finally {
    closeSync(opened);
  }
}
