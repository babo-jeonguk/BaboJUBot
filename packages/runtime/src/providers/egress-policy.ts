import {
  cidrContains,
  formatIp,
  normalizeHost,
  orIfProbeFailed,
  parseCidr,
  parseIp,
  type Destination,
  type EgressRefusal,
  type IpAddress,
  invariantBroken,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";

export type EgressRules = {
  destinations: readonly Destination[];
  /** 규칙 값 `"all"`은 이 컴퓨터의 모든 포트를 막는다(읽지 못했을 때 중계가 둔다). */
  protectedPorts: readonly number[] | "all";
  /** 0.0.0.0에 열린 서비스는 이 주소로도 닿으므로 loopback처럼 막는다. `"unreadable"`의 뜻은 `addressAllowed` 한 곳에 있다. */
  hostAddresses: readonly IpAddress[] | "unreadable";
};

export type EgressDecision =
  | { allowed: true; addresses: string[] }
  | { allowed: false; reason: EgressRefusal };

const ranges = (values: string[]) =>
  values.map((value) => {
    const parsed = parseCidr(value);
    if (!parsed) invariantBroken(`invalid built-in range ${value}`);
    return parsed;
  });

const selfRangeTexts = ["127.0.0.0/8", "0.0.0.0/8", "::1/128", "::/128"];
const selfRanges = ranges(selfRangeTexts);

/** sandbox-runtime(resolved-address-guard.ts)·Codex(network-proxy connect_policy.rs)와 달리 사설망·CGNAT·ULA도 기본으로 막는다. */
const forbiddenRanges = ranges([
  ...selfRangeTexts,
  // 사설망·공유 주소(CGNAT)·IETF·벤치마크·문서용·예약
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "240.0.0.0/4",
  // link-local(대부분의 클라우드 metadata 포함)·멀티캐스트·broadcast
  "169.254.0.0/16",
  "224.0.0.0/4",
  "fe80::/10",
  "fec0::/10",
  "ff00::/8",
  // ULA(IPv6 metadata fd00:ec2::254 등 포함)·문서용·Teredo
  "fc00::/7",
  "2001:db8::/32",
  "2001::/32",
]);

function embeddedIpv4(address: IpAddress): IpAddress | undefined {
  if (address.family !== 6) return undefined;
  const b = address.bytes;
  const zero = (from: number, to: number) =>
    b.slice(from, to).every((x) => x === 0);
  // ::ffff:a.b.c.d, ::a.b.c.d
  if (zero(0, 10) && ((b[10] === 0xff && b[11] === 0xff) || zero(10, 12)))
    return zero(0, 16) || (zero(0, 15) && b[15] === 1)
      ? undefined
      : { family: 4, bytes: b.slice(12, 16) };
  // 64:ff9b::/96
  if (
    b[0] === 0 &&
    b[1] === 0x64 &&
    b[2] === 0xff &&
    b[3] === 0x9b &&
    zero(4, 12)
  )
    return { family: 4, bytes: b.slice(12, 16) };
  // 2002:aabb:ccdd::/48
  if (b[0] === 0x20 && b[1] === 0x02)
    return { family: 4, bytes: b.slice(2, 6) };
  return undefined;
}

const sameAddress = (a: IpAddress, b: IpAddress) =>
  a.family === b.family && a.bytes.every((x, i) => x === b.bytes[i]);

/** 이름이 정규화되지 않거나 와일드카드이거나 포트가 범위 밖이면 빈 목록이다. */
function listedEntries(
  destinations: readonly Destination[],
  requestedHost: string,
  port: number
): Destination[] {
  const host = normalizeHost(requestedHost);
  if (
    !host ||
    host.startsWith("*.") ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    return [];
  return destinations.filter((entry) => matches(entry, host, port));
}

function matches(entry: Destination, host: string, port: number) {
  if (entry.port !== port) return false;
  if (entry.host.startsWith("*."))
    return (
      host.endsWith(entry.host.slice(1)) && host.length > entry.host.length - 1
    );
  return entry.host === host;
}

/** 예외는 주소 하나이며 대역이 아니다. */
function addressAllowed(
  rules: EgressRules,
  entries: readonly Destination[],
  address: IpAddress,
  port: number
): boolean {
  const exceptions = entries.flatMap((entry) =>
    (entry.addresses ?? []).flatMap((text) => {
      const parsed = parseIp(text);
      return parsed ? [parsed] : [];
    })
  );
  const forms = [address, embeddedIpv4(address)].filter(
    (form): form is IpAddress => form !== undefined
  );
  const hostAddresses = rules.hostAddresses;
  const self =
    hostAddresses === "unreadable" ||
    forms.some(
      (form) =>
        selfRanges.some((range) => cidrContains(range, form)) ||
        hostAddresses.some((value) => sameAddress(value, form))
    );
  if (
    self &&
    (rules.protectedPorts === "all" || rules.protectedPorts.includes(port))
  )
    return false;
  const forbidden =
    self ||
    forms.some((form) =>
      forbiddenRanges.some((range) => cidrContains(range, form))
    );
  if (
    forbidden &&
    !exceptions.some((exception) =>
      forms.some((form) => sameAddress(exception, form))
    )
  )
    return false;
  return true;
}

/** 연결은 돌려준 주소로만 하며 다시 풀지 않는다. */
export async function decideDestination(
  rules: EgressRules,
  requestedHost: string,
  port: number,
  resolve: (host: string) => Promise<string[]>
): Promise<EgressDecision> {
  const host = normalizeHost(requestedHost);
  if (
    !host ||
    host.startsWith("*.") ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    return { allowed: false, reason: "destination_not_allowed" };
  const entries = listedEntries(rules.destinations, requestedHost, port);
  if (entries.length === 0)
    return { allowed: false, reason: "destination_not_allowed" };
  const literal = parseIp(host);
  const resolved = literal
    ? [host]
    : await orIfProbeFailed(
        () => resolve(host),
        undefined,
        (error) =>
          diagnostic(
            "warn",
            "relay.name-unresolved",
            "a destination name could not be resolved; the connection is refused",
            { cause: error }
          )
      );
  if (!resolved) return { allowed: false, reason: "not_resolved" };
  const texts: string[] = resolved;
  const addresses = texts.map((text) => parseIp(text));
  if (addresses.length === 0 || addresses.some((address) => !address))
    return { allowed: false, reason: "not_resolved" };
  for (const address of addresses as IpAddress[]) {
    if (!addressAllowed(rules, entries, address, port))
      return { allowed: false, reason: "address_not_allowed" };
  }
  return {
    allowed: true,
    addresses: (addresses as IpAddress[]).map((address) => formatIp(address)),
  };
}

export function allowsConnection(
  rules: EgressRules,
  requestedHost: string,
  port: number,
  address: string
): boolean {
  const entries = listedEntries(rules.destinations, requestedHost, port);
  if (entries.length === 0) return false;
  const parsed = parseIp(address);
  if (!parsed) return false;
  return addressAllowed(rules, entries, parsed, port);
}
