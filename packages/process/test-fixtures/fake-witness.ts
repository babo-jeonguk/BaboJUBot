// 가짜 프로그램보다 먼저 불려(`node --import <이 파일의 URL>?to=<폴더>`) 그 가짜의 고장을 폴더에 적는다: 처리하지 않은 예외가 있었거나,
// 스스로 고장을 알렸거나(`breakFake`), 0이 아닌 코드로 끝났는데 연기한 끝(fake-end.ts)이 아니다. 신호로 죽은 프로그램은 `exit`을 내지 않아 적히지 않는다.
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { FakeFault } from "./fake-fault.ts";
import {
  actedCode,
  firstFault,
  markBroken,
  type FakeBreakage,
  type ThrownError,
} from "./fake-record.ts";

/** 적을 수 없는 오류 하나의 자리에 남기는 값. */
const undescribed = (failure: unknown): ThrownError => ({
  name: "Error",
  message: "this value cannot be described",
  ...(failure instanceof Error && {
    cause: { name: failure.name, message: failure.message },
  }),
});

/** 원인은 따로 읽는다: 읽을 수 없거나 이미 지나온 원인은 그 자리만 대신 적고, 그것을 품은 고장은 그대로 남긴다. */
function described(
  error: unknown,
  passed: ReadonlySet<unknown> = new Set()
): ThrownError {
  if (passed.has(error))
    return { name: "Error", message: "this cause leads back to itself" };
  try {
    if (!(error instanceof Error))
      return { name: "Error", message: String(error) };
    const { name, message, stack } = error;
    return {
      name,
      message,
      ...("code" in error && { code: String(error.code) }),
      ...(error instanceof FakeFault && { detail: error.detail }),
      ...(stack !== undefined && { stack }),
      ...causeOf(error, new Set([...passed, error])),
    };
  } catch (failure) {
    return undescribed(failure);
  }
}

function causeOf(
  error: Error,
  passed: ReadonlySet<unknown>
): Pick<ThrownError, "cause"> {
  try {
    const { cause } = error;
    return cause === undefined ? {} : { cause: described(cause, passed) };
  } catch (failure) {
    return { cause: undescribed(failure) };
  }
}

const folder = new URL(import.meta.url).searchParams.get("to");
if (folder === null)
  throw new FakeFault({ code: "SETTING_MISSING", setting: "?to=<folder>" });
process.on("uncaughtExceptionMonitor", (error, origin) => {
  markBroken(origin, error);
});
process.on("exit", (exitCode) => {
  const fault = firstFault();
  if (fault === undefined && (exitCode === 0 || exitCode === actedCode()))
    return;
  const [, program = "", ...args] = process.argv;
  const breakage: FakeBreakage = {
    program: path.basename(program),
    args,
    exitCode,
    ...(fault && {
      thrown: { origin: fault.origin, error: described(fault.error) },
    }),
  };
  // 죽는 순간이라 동기로만 쓸 수 있다.
  writeFileSync(
    path.join(folder, `${process.pid}-${randomUUID()}.json`),
    JSON.stringify(breakage),
    { flag: "wx" }
  );
});
