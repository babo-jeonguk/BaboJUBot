import { spawnSync } from "node:child_process";
import { failureCode } from "@babojubot/contracts";

type PsQueryDetail = { pid: number; field: string; reported: string } & (
  | { code: "NOT_STARTED"; error: string }
  | { code: "EXIT"; status: number | null; signal: NodeJS.Signals | null }
  | { code: "NO_OUTPUT" }
);

function psEnding(detail: PsQueryDetail) {
  switch (detail.code) {
    case "NOT_STARTED":
      return detail.error;
    case "NO_OUTPUT":
      return "no output";
    case "EXIT":
      return `exit ${detail.status ?? detail.signal}`;
  }
}

function psQueryMessage(detail: PsQueryDetail) {
  const ending = psEnding(detail);
  return `ps could not read ${detail.field} of process ${detail.pid} (${ending})${detail.reported ? `: ${detail.reported}` : ""}`;
}

/** ps로 프로세스 한 칸을 읽지 못했다. `reported`는 ps가 오류 출력에 쓴 것이다. 띄우지 못했으면 원인(`cause`)이 그 오류다. */
export class PsQueryFailure extends Error {
  override readonly name = "PsQueryFailure";
  readonly code: PsQueryDetail["code"];
  readonly detail: PsQueryDetail;
  constructor(detail: PsQueryDetail, options?: ErrorOptions) {
    super(psQueryMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 대상이 없으면 ps(macOS·procps)는 아무것도 쓰지 않고 1로 끝난다. 그때만 `undefined`이고 그 밖의 끝은 원인과 함께 던진다. */
export function psField(
  pid: number,
  field: string,
  timeoutMs: number
): string | undefined {
  const result = spawnSync("ps", ["-o", `${field}=`, "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const out = result.stdout?.trim() ?? "";
  const reported = result.stderr?.trim() ?? "";
  if (!result.error && result.status === 0 && out) return out;
  if (!result.error && result.status === 1 && !out && !reported)
    return undefined;
  const asked = { pid, field, reported };
  throw new PsQueryFailure(
    result.error
      ? { code: "NOT_STARTED", ...asked, error: failureCode(result.error) }
      : result.status === 0
        ? { code: "NO_OUTPUT", ...asked }
        : {
            code: "EXIT",
            ...asked,
            status: result.status,
            signal: result.signal,
          },
    { cause: result.error }
  );
}
