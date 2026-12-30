import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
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
  let opened: number | undefined;
  try {
    opened = openPipeReader(pipe);
  } catch (cause) {
    return hasErrorCode("ENOENT")(cause)
      ? { state: "missing" }
      : { state: "unreadable", cause };
  }
  if (opened === undefined) return { state: "not-a-pipe" };
  try {
    return openedPipeWriters(opened);
  } finally {
    closeSync(opened);
  }
}

/** 통로를 연다. 그 자리에 있는 것이 통로가 아니면 `undefined`이며 그대로 둔다. 링크와 폴더처럼 열리지 않는 것도 같다. */
function openPipe(pipe: PathLike, access: number): number | undefined {
  let opened: number;
  try {
    opened = openSync(pipe, access | constants.O_NOFOLLOW);
  } catch (error) {
    const place = lstatSync(pipe, { throwIfNoEntry: false });
    if (place && !place.isFIFO()) return undefined;
    throw error;
  }
  if (fstatSync(opened).isFIFO()) return opened;
  closeSync(opened);
  return undefined;
}

/** 통로의 읽는 쪽을 연다. 쥐고 있으면 통로가 지워진 뒤에도 `openedPipeWriters`로 볼 수 있다. 여는 것은 쓰는 쪽을 쥐는 것이 아니다. */
export const openPipeReader = (pipe: PathLike): number | undefined =>
  openPipe(pipe, constants.O_RDONLY | constants.O_NONBLOCK);

/** 통로의 쓰는 쪽을 연다. 읽는 쪽이 없어도 기다리지 않는다. */
export const openPipeWriter = (pipe: PathLike): number | undefined =>
  openPipe(pipe, constants.O_RDWR);

/** `openPipeReader`로 연 통로를 한 번 본다. 닫지 않는다. */
export function openedPipeWriters(opened: number): PipeWriters {
  try {
    // 쓰는 쪽이 없으면 0을 읽고, 있는데 온 것이 없으면 EAGAIN이다.
    return {
      state: readSync(opened, Buffer.alloc(1)) === 0 ? "released" : "held",
    };
  } catch (cause) {
    return hasErrorCode("EAGAIN")(cause)
      ? { state: "held" }
      : { state: "unreadable", cause };
  }
}
