import { readFileSync } from "node:fs";
import { statFields } from "./proc-stat.ts";

/** Linux에서 번호와 정확한 시작 시각. 그 번호의 프로세스가 없으면 던진다. */
export function identity(pid: number) {
  const fields = statFields(readFileSync(`/proc/${pid}/stat`, "utf8"));
  return { pid, start: fields[19] };
}
