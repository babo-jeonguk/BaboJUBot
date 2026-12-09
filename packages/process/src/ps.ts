import { spawnSync } from "node:child_process";
import { failureCode } from "@babojubot/contracts";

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
  const ending = result.error
    ? failureCode(result.error)
    : result.status === 0
      ? "no output"
      : `exit ${result.status ?? result.signal}`;
  throw new Error(
    `ps could not read ${field} of process ${pid} (${ending})${reported ? `: ${reported}` : ""}`,
    { cause: result.error }
  );
}
