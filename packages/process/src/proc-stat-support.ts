import { readFileSync } from "node:fs";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts";

/** 명령 이름 뒤의 칸들: 0 상태, 1 부모, 2 프로세스 그룹, …, 17 스레드 수, 19 시작 시각(부팅 뒤 clock tick). 명령 이름에 `) `가 들어 있어도 마지막 것 뒤를 읽는다. */
export function statFields(stat: string): string[] {
  return stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
}

/** 그 프로세스가 시작한 시각(부팅 뒤 clock tick). Linux가 아니거나 그 프로세스가 없으면 없다. */
export function processStartTicks(pid: number): number | undefined {
  if (process.platform !== "linux") return undefined;
  const stat = orIfMissing(
    () => readFileSync(`/proc/${pid}/stat`, "utf8"),
    hasErrorCode("ENOENT", "ESRCH"),
    undefined
  );
  if (stat === undefined) return undefined;
  const start = Number(statFields(stat)[19]);
  return Number.isFinite(start) ? start : undefined;
}
