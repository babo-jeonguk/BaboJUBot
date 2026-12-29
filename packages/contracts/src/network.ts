import { z } from "zod";

export const destinationSchema = z.strictObject({
  host: z
    .string()
    .trim()
    .toLowerCase()
    .transform((value, context) => {
      const host = normalizeHost(value);
      if (host !== null) return host;
      context.addIssue({
        code: "custom",
        message: "이름(example.com, *.example.com) 또는 IP 주소를 적는다",
      });
      return z.NEVER;
    }),
  port: z.number().int().min(1).max(65535),
  addresses: z
    .array(
      z
        .string()
        .trim()
        .refine((value) => parseIp(value) !== null, {
          message: "IP 주소를 하나씩 적는다(대역은 받지 않는다)",
        })
    )
    .max(16)
    .optional(),
});
export type Destination = z.infer<typeof destinationSchema>;

export const networkPolicySchema = z.strictObject({
  destinations: z.array(destinationSchema).max(200),
});
export type NetworkPolicy = z.infer<typeof networkPolicySchema>;

export const updateNetworkPolicyInputSchema = networkPolicySchema;
export type UpdateNetworkPolicyInput = z.infer<
  typeof updateNetworkPolicyInputSchema
>;

export const egressRefusals = [
  "destination_not_allowed",
  "address_not_allowed",
  "not_resolved",
  "protocol_not_supported",
  "policy_unavailable",
  "policy_changed",
] as const;
export type EgressRefusal = (typeof egressRefusals)[number];

export const egressRefusalMessages: Record<EgressRefusal, string> = {
  destination_not_allowed:
    "조직의 네트워크 허용 목록에 없는 목적지라 연결하지 않았습니다. 조직 설정의 네트워크 허용 목록에 이름과 포트를 추가한 뒤 다시 시도할 수 있습니다.",
  address_not_allowed:
    "허용한 이름이지만 이 컴퓨터나 내부망 주소로 이어져 연결하지 않았습니다. 꼭 필요하면 조직 설정에서 그 목적지에 허용할 내부 주소를 적은 뒤 다시 시도할 수 있습니다.",
  not_resolved: "목적지 이름을 주소로 풀지 못해 연결하지 않았습니다.",
  protocol_not_supported:
    "격리 실행은 HTTP 프록시를 거친 연결만 엽니다. 다른 방식의 연결은 하지 않았습니다.",
  policy_unavailable:
    "네트워크 정책을 확인하지 못해 연결하지 않았거나 열린 연결을 닫았습니다. 잠시 뒤 다시 시도해 주세요.",
  policy_changed:
    "조직의 네트워크 허용 목록이 바뀌어 더 이상 허용되지 않는 연결을 닫았습니다.",
};

/** 주소는 정수 하나다: IPv4는 32비트, IPv6는 128비트. */
export type IpAddress = { family: 4 | 6; value: bigint };
const addressBits = { 4: 32, 6: 128 } as const;

/** IPv6의 zone(`%eth0`)·대괄호는 받지 않는다. */
export function parseIp(text: string): IpAddress | null {
  const v4 = parseIpv4(text);
  if (v4 !== null) return { family: 4, value: BigInt(v4) };
  const v6 = parseIpv6(text);
  return v6 === null ? null : { family: 6, value: v6 };
}

function parseIpv4(text: string): number | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    // 앞의 0(010)·16진수는 해석이 엇갈리므로 받지 않는다.
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const byte = Number(part);
    if (byte > 255) return null;
    value = value * 256 + byte;
  }
  return value;
}

/** `:`로 나눈 16비트 낱말들. IPv4 표기는 맨 끝에만 올 수 있다. */
function ipv6Words(text: string): number[] | null {
  if (text === "") return [];
  const words: number[] = [];
  const pieces = text.split(":");
  for (const [i, piece] of pieces.entries()) {
    if (i === pieces.length - 1 && piece.includes(".")) {
      const v4 = parseIpv4(piece);
      if (v4 === null) return null;
      words.push(v4 >>> 16, v4 & 0xffff);
      continue;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
    words.push(parseInt(piece, 16));
  }
  return words;
}

function parseIpv6(text: string): bigint | null {
  if (!/^[0-9a-fA-F:.]+$/.test(text) || !text.includes(":")) return null;
  const gap = text.indexOf("::");
  const head = ipv6Words(gap < 0 ? text : text.slice(0, gap));
  if (!head) return null;
  if (gap < 0) return head.length === 8 ? ipv6Value(head) : null;
  // 끝의 IPv4는 앞 쪽(head)에만 올 수 없다.
  if (text.slice(0, gap).includes(".")) return null;
  // 두 번째 `::`는 뒤쪽의 빈 낱말로 걸린다.
  const tail = ipv6Words(text.slice(gap + 2));
  if (!tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return ipv6Value([...head, ...new Array<number>(missing).fill(0), ...tail]);
}
const ipv6Value = (words: readonly number[]) =>
  words.reduce((value, word) => (value << 16n) | BigInt(word), 0n);

export function parseCidr(
  text: string
): { address: IpAddress; prefix: number } | null {
  const [base, length, ...rest] = text.split("/");
  if (rest.length > 0 || base === undefined) return null;
  const address = parseIp(base);
  if (!address) return null;
  const max = addressBits[address.family];
  if (length === undefined) return { address, prefix: max };
  if (!/^(0|[1-9][0-9]{0,2})$/.test(length)) return null;
  const prefix = Number(length);
  if (prefix > max) return null;
  return { address, prefix };
}

export function cidrContains(
  cidr: { address: IpAddress; prefix: number },
  address: IpAddress
): boolean {
  if (cidr.address.family !== address.family) return false;
  const hostBits = BigInt(addressBits[address.family] - cidr.prefix);
  return cidr.address.value >> hostBits === address.value >> hostBits;
}

/** 같은 주소가 같은 글자가 되게 IPv6는 소문자·0 줄임 없이 쓴다. */
export function formatIp({ family, value }: IpAddress): string {
  switch (family) {
    case 4:
      return [24n, 16n, 8n, 0n]
        .map((shift) => ((value >> shift) & 0xffn).toString())
        .join(".");
    case 6:
      return [112n, 96n, 80n, 64n, 48n, 32n, 16n, 0n]
        .map((shift) => ((value >> shift) & 0xffffn).toString(16))
        .join(":");
  }
}

/** `*.`은 맨 앞에만 오며 그 뒤에 이름이 둘 이상이어야 한다(`*.com` 거부). */
export function normalizeHost(text: string): string | null {
  let value = text.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  const ip = parseIp(value);
  if (ip) return formatIp(ip);
  if (value.endsWith(".")) value = value.slice(0, -1);
  if (value.length === 0 || value.length > 253) return null;
  const wildcard = value.startsWith("*.");
  const name = wildcard ? value.slice(2) : value;
  if (wildcard && !name.includes(".")) return null;
  for (const label of name.split("."))
    if (!/^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label)) return null;
  // 숫자만 있는 마지막 이름은 IP 표기 변형(10.1, 0x7f.1)과 헷갈리므로 받지 않는다.
  if (/(?:^|\.)[0-9]+$/.test(name)) return null;
  return value;
}
