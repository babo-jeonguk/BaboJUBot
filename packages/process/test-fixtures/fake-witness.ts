// 가짜 프로그램보다 먼저 불려(`node --import <이 파일의 URL>?to=<폴더>`) 그 가짜의 고장을 폴더에 적는다: 처리하지 않은 예외가 있었거나,
// 0이 아닌 코드로 끝났는데 연기한 끝(fake-end.ts)이 아니다. 신호로 죽은 프로그램은 `exit`을 내지 않아 적히지 않는다.
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { FakeFault } from "./fake-fault.ts";
import {
  actedCode,
  type FakeBreakage,
  type ThrownError,
} from "./fake-record.ts";

function described(error: unknown): ThrownError {
  if (!(error instanceof Error))
    return { name: "Error", message: String(error) };
  const { name, message, stack, cause } = error;
  return {
    name,
    message,
    ...("code" in error && { code: String(error.code) }),
    ...(stack !== undefined && { stack }),
    ...(cause !== undefined && { cause: described(cause) }),
  };
}

const folder = new URL(import.meta.url).searchParams.get("to");
if (folder === null)
  throw new FakeFault({ code: "SETTING_MISSING", setting: "?to=<folder>" });
let thrown: FakeBreakage["thrown"];
process.on("uncaughtExceptionMonitor", (error, origin) => {
  thrown ??= { origin, error: described(error) };
});
process.on("exit", (exitCode) => {
  if (thrown === undefined && (exitCode === 0 || exitCode === actedCode()))
    return;
  const [, program = "", ...args] = process.argv;
  const breakage: FakeBreakage = {
    program: path.basename(program),
    args,
    exitCode,
    ...(thrown && { thrown }),
  };
  // 죽는 순간이라 동기로만 쓸 수 있다.
  writeFileSync(
    path.join(folder, `${process.pid}-${randomUUID()}.json`),
    JSON.stringify(breakage),
    { flag: "wx" }
  );
});
