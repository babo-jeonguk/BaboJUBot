import { failureCode, unreachable } from "@babojubot/contracts";
import { ChaosServerFailure } from "./chaos-server.mjs";
import { LiveCheckFailure } from "./live-check-failure.ts";

export type FailurePart = {
  code: string;
  cause?: string;
  detail?: Record<string, string | number | boolean | null>;
};

type StartFailure = import("../server-output.ts").FailedStart["failure"];

function startDetail(
  failure: StartFailure
): Record<string, string | number | boolean | null> {
  const base = { startFailure: failure.code };
  switch (failure.code) {
    case "NOT_STARTED":
      return { ...base, errno: failure.errno };
    case "SUPERVISOR_SPAWN_FAILED":
      return { ...base, spawnFailure: failure.failure };
    case "RECORD_UNSAVED":
      return { ...base, recordFailure: failure.failure };
    case "PROTOCOL_BROKEN":
      return { ...base, protocol: failure.protocol.code };
    case "STREAM_NOT_HELD":
      return { ...base, refused: failure.refused };
    case "SUPERVISOR_FAILED":
    case "SUPERVISOR_ENDED":
    case "STOPPED_BEFORE_START":
      return base;
    default:
      return unreachable(failure, "unknown start failure");
  }
}

function detailFields(
  detail: import("./chaos-server.mjs").ChaosServerFailureDetail
): Record<string, string | number | boolean | null> {
  switch (detail.code) {
    case "NOT_STARTED":
      return startDetail(detail.failure);
    case "EXITED_BEFORE_READY":
      return {
        exitCode: detail.exitCode,
        signal: detail.signal,
        output: detail.output,
        afterReadyLine: detail.afterReadyLine,
      };
    case "NOT_READY_IN_TIME":
      return { ms: detail.ms };
    case "START_UNREPORTED":
      return { ms: detail.ms };
    case "NOT_KILLED":
      return detail.pid === undefined
        ? { ms: detail.ms }
        : { pid: detail.pid, ms: detail.ms };
    case "ENDED_BEFORE_WRITE":
    case "ENDED_BEFORE_KILL":
      return detail.pid === undefined ? {} : { pid: detail.pid };
    case "POSTGRES_UNCONFIRMED":
      return { state: detail.state };
    case "TEMPORARY_POSTGRES_KEPT":
      return { kept: detail.dataDirs.length };
    default:
      return unreachable(detail, "unknown chaos server failure");
  }
}

export function failurePart(part: unknown): FailurePart {
  const result: FailurePart = { code: failureCode(part) };
  if (part instanceof Error && part.cause !== undefined)
    result.cause = failureCode(part.cause);
  if (part instanceof ChaosServerFailure)
    result.detail = detailFields(part.detail);
  if (part instanceof LiveCheckFailure) {
    const { code: _code, ...fields } = part.detail;
    result.detail = fields;
  }
  return result;
}
