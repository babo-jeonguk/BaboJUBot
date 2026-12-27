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
