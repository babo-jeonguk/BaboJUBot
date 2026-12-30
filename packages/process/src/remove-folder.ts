// node:net·node:http는 값으로 불러오지 않는다(runtime `connect-failure-support.ts` 머리의 대역 경로 제약).
import { rm as fsRm } from "node:fs/promises";
import { hasErrorCode } from "@babojubot/contracts/failure";
import { pauseOn, type Timers } from "./within.ts";

/** Node `fs.rm`의 `maxRetries`가 다시 시도하는 코드와 같다(Windows에서 핸들이 늦게 닫히거나 검사 프로그램이 잠시 붙잡을 때). */
export const isTransientFileFailure = hasErrorCode(
  "EBUSY",
  "EPERM",
  "ENOTEMPTY",
  "EMFILE",
  "ENFILE"
);
const isMissing = hasErrorCode("ENOENT");
/** Node 자체 시험 도구(`test/common/tmpdir.js`)와 같은 값이다. */
const defaultRetries = 3;
const defaultRetryDelayMs = 100;

type Remove = (
  folder: string,
  options: { recursive: true; force: true }
) => Promise<void>;

/** `fs.rm`의 `maxRetries`는 Node 안에서 다시 시도해 오류를 끼워 시험할 수 없어 직접 다시 시도한다. 쉬는 시간은 `clock`으로 잰다. */
export async function removeFolder(
  folder: string,
  {
    clock,
    retries = defaultRetries,
    retryDelayMs = defaultRetryDelayMs,
    rm = fsRm,
  }: {
    clock: Timers;
    retries?: number;
    retryDelayMs?: number;
    rm?: Remove;
  }
) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(folder, { recursive: true, force: true });
      return;
    } catch (error) {
      if (isMissing(error)) return;
      if (!isTransientFileFailure(error) || attempt >= retries) throw error;
      await pauseOn(clock, retryDelayMs * (attempt + 1));
    }
  }
}
