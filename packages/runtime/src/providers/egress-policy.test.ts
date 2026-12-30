import { present, TestEvidenceFailure } from "@babojubot/contracts/testing";
import { describe, expect, it } from "vitest";
import { watchDiagnostics } from "@babojubot/process/test-support";
import {
  destinationSchema,
  parseIp,
  type Destination,
  type IpAddress,
} from "@babojubot/contracts";
import { testFolders } from "@babojubot/process/testing";
import {
  allowsConnection,
  decideDestination,
  type EgressRules,
} from "./egress-policy.ts";

const owner = testFolders({ tier: "quick" });
const destination = (value: unknown): Destination =>
  destinationSchema.parse(value);
const ip = (text: string): IpAddress =>
  present(parseIp(text), `the IP ${text}`);
const rules = (
  destinations: unknown[],
  extra: Partial<EgressRules> = {}
): EgressRules => ({
  destinations: destinations.map(destination),
  protectedPorts: [3100, 54329],
  hostAddresses: [ip("93.184.216.40")],
  ...extra,
});
const notFound = () => new Error("not found");
const resolver =
  (answers: Record<string, string[]>, asked: string[] = []) =>
  async (host: string): Promise<string[]> => {
    asked.push(host);
    const found = answers[host];
    if (!found) throw notFound();
    return found;
  };

describe("egress destination decision", () => {
  it("opens an allowed name and port and connects to the address it checked", async () => {
    const asked: string[] = [];
    const decision = await decideDestination(
      rules([{ host: "api.example.com", port: 443 }]),
      "API.Example.com.",
      443,
      resolver({ "api.example.com": ["93.184.216.34"] }, asked)
    );
    expect(decision).toEqual({ allowed: true, addresses: ["93.184.216.34"] });
    expect(asked).toEqual(["api.example.com"]);
  });

  it("refuses a name or port that is not on the list, and an empty list", async () => {
    const asked: string[] = [];
    const resolve = resolver({ "api.example.com": ["93.184.216.34"] }, asked);
    const allowed = rules([{ host: "api.example.com", port: 443 }]);
    for (const [policy, host, port] of [
      [allowed, "api.example.com", 80],
      [allowed, "other.example.com", 443],
      [allowed, "example.com", 443],
      [rules([]), "api.example.com", 443],
    ] as const)
      expect(await decideDestination(policy, host, port, resolve)).toEqual({
        allowed: false,
        reason: "destination_not_allowed",
      });
    expect(asked).toEqual([]);
  });

  it("matches a wildcard against sub-names only", async () => {
    const policy = rules([{ host: "*.example.com", port: 443 }]);
    const resolve = resolver({
      "a.example.com": ["93.184.216.34"],
      "a.b.example.com": ["93.184.216.34"],
      "example.com": ["93.184.216.34"],
      "badexample.com": ["93.184.216.34"],
    });
    const allowed = async (host: string) =>
      (await decideDestination(policy, host, 443, resolve)).allowed;
    expect(await allowed("a.example.com")).toBe(true);
    expect(await allowed("a.b.example.com")).toBe(true);
    expect(await allowed("example.com")).toBe(false);
    expect(await allowed("badexample.com")).toBe(false);
  });

  it("refuses an allowed name that resolves to this computer, the LAN, metadata or other reserved addresses", async () => {
    const policy = rules([{ host: "api.example.com", port: 443 }]);
    for (const address of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.10",
      "100.64.0.1",
      "169.254.169.254",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
      "203.0.113.7", // 문서용 대역(TEST-NET-3). 이 컴퓨터의 공인 주소는 아래 시험이 본다
      "::1",
      "::",
      "fe80::1",
      "fd00::1",
      "fd00:ec2::254",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "64:ff9b::a00:1",
      "2002:a00:1::",
    ])
      expect(
        await decideDestination(
          policy,
          "api.example.com",
          443,
          resolver({ "api.example.com": [address] })
        ),
        address
      ).toEqual({ allowed: false, reason: "address_not_allowed" });
  });

  // 이 컴퓨터의 공인 주소(금지 대역 밖)를 막는 것은 이 컴퓨터의 주소 목록뿐이다.
  // 그 주소는 목적지 예외에 적었을 때만 열리고, 적어도 보호 포트는 열리지 않는다.
  it("closes this computer's public address only because it is on this computer's address list", async () => {
    const resolve = resolver({ "self.example.com": ["93.184.216.40"] });
    const listed = [{ host: "self.example.com", port: 443 }];
    expect(
      await decideDestination(rules(listed), "self.example.com", 443, resolve)
    ).toEqual({ allowed: false, reason: "address_not_allowed" });
    expect(
      await decideDestination(
        rules(listed, { hostAddresses: [] }),
        "self.example.com",
        443,
        resolve
      )
    ).toEqual({ allowed: true, addresses: ["93.184.216.40"] });
    const excepted = (port: number) =>
      rules([{ host: "self.example.com", port, addresses: ["93.184.216.40"] }]);
    expect(
      await decideDestination(excepted(443), "self.example.com", 443, resolve)
    ).toEqual({ allowed: true, addresses: ["93.184.216.40"] });
    expect(
      await decideDestination(excepted(3100), "self.example.com", 3100, resolve)
    ).toEqual({ allowed: false, reason: "address_not_allowed" });
  });

  it("refuses the whole name when any of its addresses is forbidden (mixed A/AAAA)", async () => {
    expect(
      await decideDestination(
        rules([{ host: "api.example.com", port: 443 }]),
        "api.example.com",
        443,
        resolver({ "api.example.com": ["93.184.216.34", "::1"] })
      )
    ).toEqual({ allowed: false, reason: "address_not_allowed" });
  });

  it("opens a literal IP only when that exact IP is listed, without resolving it", async () => {
    const asked: string[] = [];
    const noResolve = async (host: string) => {
      asked.push(host);
      throw new TestEvidenceFailure({
        code: "UNEXPECTED_CALL",
        what: `the lookup of ${host}`,
      });
    };
    expect(
      await decideDestination(
        rules([{ host: "93.184.216.34", port: 443 }]),
        "93.184.216.34",
        443,
        noResolve
      )
    ).toEqual({ allowed: true, addresses: ["93.184.216.34"] });
    expect(
      await decideDestination(
        rules([{ host: "api.example.com", port: 443 }]),
        "93.184.216.34",
        443,
        noResolve
      )
    ).toEqual({ allowed: false, reason: "destination_not_allowed" });
    // 대괄호 IPv6와 IPv4를 담은 IPv6 표기도 같은 주소로 본다.
    expect(
      await decideDestination(
        rules([{ host: "2606:2800:220:1::1", port: 443 }]),
        "[2606:2800:0220:0001:0:0:0:1]",
        443,
        noResolve
      )
    ).toEqual({ allowed: true, addresses: ["2606:2800:220:1:0:0:0:1"] });
    expect(asked).toEqual([]);
  });

  it("opens a user-listed internal endpoint only at its listed addresses, never the user API or DB port", async () => {
    const policy = rules([
      { host: "models.lan", port: 8000, addresses: ["10.0.0.5"] },
      { host: "localhost", port: 11434, addresses: ["127.0.0.1"] },
      { host: "sneaky.lan", port: 3100, addresses: ["127.0.0.1"] },
    ]);
    const resolve = resolver({
      "models.lan": ["10.0.0.5"],
      localhost: ["127.0.0.1"],
      "sneaky.lan": ["127.0.0.1"],
    });
    expect(
      await decideDestination(policy, "models.lan", 8000, resolve)
    ).toEqual({ allowed: true, addresses: ["10.0.0.5"] });
    expect(
      await decideDestination(policy, "localhost", 11434, resolve)
    ).toEqual({ allowed: true, addresses: ["127.0.0.1"] });
    // 같은 이름이 다른 내부 주소로 바뀌면 거부한다.
    expect(
      await decideDestination(
        policy,
        "models.lan",
        8000,
        resolver({ "models.lan": ["10.0.0.6"] })
      )
    ).toEqual({ allowed: false, reason: "address_not_allowed" });
    expect(
      await decideDestination(policy, "sneaky.lan", 3100, resolve)
    ).toEqual({ allowed: false, reason: "address_not_allowed" });
  });

  // 보호 포트를 읽지 못하면 모름을 허용으로 바꾸지 않고 이 컴퓨터의 모든 포트를 보호한다.
  // 이 컴퓨터가 아닌 주소(사용자가 적은 내부 주소 포함)는 보호 포트와 상관이 없다.
  it("protects every port of this computer when the protected ports are unknown", async () => {
    const policy = rules(
      [
        { host: "localhost", port: 11434, addresses: ["127.0.0.1"] },
        { host: "models.lan", port: 8000, addresses: ["10.0.0.5"] },
        { host: "api.example.com", port: 443 },
      ],
      { protectedPorts: "all" }
    );
    const resolve = resolver({
      localhost: ["127.0.0.1"],
      "models.lan": ["10.0.0.5"],
      "api.example.com": ["93.184.216.34"],
    });
    expect(
      await decideDestination(policy, "localhost", 11434, resolve)
    ).toEqual({ allowed: false, reason: "address_not_allowed" });
    expect(
      await decideDestination(policy, "models.lan", 8000, resolve)
    ).toEqual({ allowed: true, addresses: ["10.0.0.5"] });
    expect(
      await decideDestination(policy, "api.example.com", 443, resolve)
    ).toEqual({ allowed: true, addresses: ["93.184.216.34"] });
  });

  // 이 컴퓨터의 주소를 읽지 못하면 빈 목록으로 접지 않고 모든 주소를 이 컴퓨터의 주소로 본다.
  // 목적지에 적은 주소만 열리고, 보호 포트는 적은 주소로도 열리지 않는다. 다시 보기(`allowsConnection`)도 같은 규칙이다.
  it("treats every address as this computer's when its addresses are unknown", async () => {
    const policy = rules(
      [
        { host: "api.example.com", port: 443 },
        { host: "pinned.example.com", port: 443, addresses: ["93.184.216.35"] },
        {
          host: "pinned.example.com",
          port: 3100,
          addresses: ["93.184.216.35"],
        },
      ],
      { hostAddresses: "unreadable" }
    );
    const resolve = resolver({
      "api.example.com": ["93.184.216.34"],
      "pinned.example.com": ["93.184.216.35"],
    });
    // 대조: 같은 목록에서 이 컴퓨터의 주소가 없다고 읽었으면 적지 않은 공인 주소도 열린다.
    expect(
      await decideDestination(
        { ...policy, hostAddresses: [] },
        "api.example.com",
        443,
        resolve
      )
    ).toEqual({ allowed: true, addresses: ["93.184.216.34"] });
    expect(
      await decideDestination(policy, "api.example.com", 443, resolve)
    ).toEqual({ allowed: false, reason: "address_not_allowed" });
    expect(
      allowsConnection(policy, "api.example.com", 443, "93.184.216.34")
    ).toBe(false);
    expect(
      await decideDestination(policy, "pinned.example.com", 443, resolve)
    ).toEqual({ allowed: true, addresses: ["93.184.216.35"] });
    expect(
      allowsConnection(policy, "pinned.example.com", 443, "93.184.216.35")
    ).toBe(true);
    expect(
      await decideDestination(policy, "pinned.example.com", 3100, resolve)
    ).toEqual({ allowed: false, reason: "address_not_allowed" });
    expect(
      allowsConnection(policy, "pinned.example.com", 3100, "93.184.216.35")
    ).toBe(false);
  });

  it("reports a name it cannot resolve", async () => {
    const asked: string[] = [];
    expect(
      await decideDestination(
        rules([{ host: "api.example.com", port: 443 }]),
        "api.example.com",
        443,
        resolver({}, asked)
      )
    ).toEqual({ allowed: false, reason: "not_resolved" });
    expect(asked).toEqual(["api.example.com"]);
  });

  it("leaves why a name could not be resolved when it refuses the connection", async () => {
    const warned = watchDiagnostics(owner, "warn");
    const busy = Object.assign(new Error("lookup failed"), {
      code: "EAI_AGAIN",
    });
    const asked: string[] = [];
    expect(
      await decideDestination(
        rules([{ host: "api.example.com", port: 443 }]),
        "api.example.com",
        443,
        async (host) => {
          asked.push(host);
          throw busy;
        }
      )
    ).toEqual({ allowed: false, reason: "not_resolved" });
    expect(warned.seen()).toEqual([
      { event: "relay.name-unresolved", cause: "EAI_AGAIN" },
    ]);
    expect(asked).toEqual(["api.example.com"]);
  });

  it("rejects ambiguous names in the policy itself", () => {
    for (const host of ["*.com", "a.*.com", "010.0.0.1", "0x7f.1", "1.2.3", ""])
      expect(
        destinationSchema.safeParse({ host, port: 443 }).success,
        host
      ).toBe(false);
    expect(
      destinationSchema.safeParse({
        host: "a.com",
        port: 443,
        addresses: ["10.0.0.0/33"],
      }).success
    ).toBe(false);
  });

  it("takes an internal address exception only as single addresses, never a range such as the whole address space or the whole LAN", () => {
    for (const address of [
      "0.0.0.0/0",
      "::/0",
      "10.0.0.0/8",
      "127.0.0.0/8",
      "192.168.0.0/24",
      "fd00::/8",
      "10.0.0.5/32",
    ])
      expect(
        destinationSchema.safeParse({
          host: "models.lan",
          port: 8000,
          addresses: [address],
        }).success,
        address
      ).toBe(false);
    for (const address of ["10.0.0.5", "127.0.0.1", "::1", "fd00::5"])
      expect(
        destinationSchema.safeParse({
          host: "models.lan",
          port: 8000,
          addresses: [address],
        }).success,
        address
      ).toBe(true);
  });

  it("ignores a range exception that bypassed the schema, so it never opens internal addresses", async () => {
    // 운영자 설정·옛 저장값처럼 입력 검사를 거치지 않은 목록도 같은 규칙으로 판정한다.
    const policy: EgressRules = {
      destinations: [
        { host: "models.example", port: 8000, addresses: ["0.0.0.0/0"] },
        { host: "lan.example", port: 8000, addresses: ["10.0.0.0/8"] },
      ],
      protectedPorts: [],
      hostAddresses: [],
    };
    const resolve = resolver({
      "models.example": ["127.0.0.1"],
      "lan.example": ["10.0.0.7"],
    });
    expect(
      await decideDestination(policy, "models.example", 8000, resolve)
    ).toEqual({ allowed: false, reason: "address_not_allowed" });
    expect(
      await decideDestination(policy, "lan.example", 8000, resolve)
    ).toEqual({ allowed: false, reason: "address_not_allowed" });
  });
});
