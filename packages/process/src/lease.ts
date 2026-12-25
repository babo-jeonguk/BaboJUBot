import { readFileSync } from "node:fs";
import {
  hasErrorCode,
  orIfMissing,
  orIfProbeFailed,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { statFields } from "./proc-stat.ts";

export const leaseVariable = "BABOJUBOT_PROCESS_LEASE";
const leaseName = (index: number) =>
  index === 0 ? leaseVariable : `${leaseVariable}_${index}`;
const leaseNamePattern = new RegExp(`^${leaseVariable}(?:_\\d+)?$`);
const leasesIn = (env: NodeJS.ProcessEnv) =>
  Object.entries(env).flatMap(([name, value]) =>
    leaseNamePattern.test(name) && value ? [value] : []
  );
export function withLease(
  env: NodeJS.ProcessEnv,
  lease: string,
  own: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const outer = [...new Set([...leasesIn(own), ...leasesIn(env)])].filter(
    (value) => value !== lease
  );
  return {
    ...Object.fromEntries(
      Object.entries(env).filter(([name]) => !leaseNamePattern.test(name))
    ),
    ...Object.fromEntries(
      [...outer, lease].map((value, index) => [leaseName(index), value])
    ),
  };
}

const markerForm =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class ForeignMarker extends Error {
  override readonly name = "ForeignMarker";
  readonly variable: string;
  constructor(variable: string) {
    super(
      `the inherited run marker ${variable} is not in the form this product writes`
    );
    this.variable = variable;
  }
}

export function leaseEnvironment(
  env: NodeJS.ProcessEnv,
  lease: string,
  own: NodeJS.ProcessEnv = process.env
) {
  const full = withLease(env, lease, own);
  const leases = Object.entries(full).flatMap(([name, value]) =>
    leaseNamePattern.test(name) && value !== undefined
      ? [[name, value] as const]
      : []
  );
  for (const [name] of leases.filter(([, value]) => !markerForm.test(value)))
    throw new ForeignMarker(name);
  const rest = Object.fromEntries(
    Object.entries(full).filter(([name]) => !leaseNamePattern.test(name))
  );
  return { env: rest, leases };
}

export function processStartTicks(pid: number): number | undefined {
  if (process.platform !== "linux") return undefined;
  const stat = orIfProbeFailed(
    () =>
      orIfMissing(
        () => readFileSync(`/proc/${pid}/stat`, "utf8"),
        hasErrorCode("ENOENT", "ESRCH"),
        undefined
      ),
    undefined,
    (error) =>
      diagnostic(
        "warn",
        "process.start-time-unread",
        "could not read the start time of a process",
        { fields: { pid }, cause: error }
      )
  );
  if (stat === undefined) return undefined;
  const start = Number(statFields(stat)[19]);
  return Number.isFinite(start) ? start : undefined;
}
