import { readFileSync } from "node:fs";
import { processAlive } from "./test-cleanup.ts";
import { hasErrorCode } from "@babojubot/contracts";
import { psField } from "./ps.ts";
import { statFields, statRuns } from "./proc-stat.ts";
import { ProcessCheckFailure } from "./test-cleanup-failure.ts";

// 준비 줄 기다림은 vitest 없이도 쓰도록(Playwright 시험 지원) 러너 중립 파일에 둔다. 이 파일의 호출자는 여기서 그대로 가져온다.
export { lineMatching, OutputLines, readyLine } from "./ready-line-support.ts";

/** 거두어지기 전의 좀비도 끝난 것으로 본다(Linux는 마지막 스레드까지 끝난 좀비만). Windows에는 좀비가 없어 신호 0의 답만 본다. */
export function exited(pid: number, system = process.platform) {
  if (!processAlive(pid)) return true;
  if (system === "win32") return false;
  if (system === "linux") {
    const fields = procFields(pid);
    return fields === undefined || !statRuns(fields);
  }
  const state = psState(pid);
  return state === undefined || state === "Z" || state === "X";
}

/** 묻는 사이에 끝나 항목이 없으면(ENOENT, 읽는 중 사라지면 ESRCH) undefined. */
function procFields(pid: number) {
  const file = `/proc/${pid}/stat`;
  let stat: string;
  try {
    stat = readFileSync(file, "utf8");
  } catch (error) {
    if (hasErrorCode("ENOENT", "ESRCH")(error)) return undefined;
    throw new ProcessCheckFailure(
      { code: "STAT_UNREADABLE", pid, file },
      { cause: error }
    );
  }
  return statFields(stat);
}

function psState(pid: number) {
  return psField(pid, "stat", 10_000)?.[0];
}
