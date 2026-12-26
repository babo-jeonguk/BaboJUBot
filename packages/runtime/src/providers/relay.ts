import { lookup } from "node:dns/promises";
import { setMaxListeners } from "node:events";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  attemptAll,
  attemptEach,
  combinedFailure,
  continueAfterFailure,
  egressRefusalMessages,
  failureCode,
  isDisconnect,
  orIfProbeFailed,
  orIfUnreadable,
  parseIp,
  settled,
  type Destination,
  type EgressRefusal,
  type IpAddress,
  invariantBroken,
  unreachable,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { listenAttempt } from "@babojubot/process";
import { recordRelayDrained, type RelayEnd } from "./users-ended.ts";
import {
  allowsConnection,
  decideDestination,
  type EgressDecision,
  type EgressRules,
} from "./egress-policy.ts";
import { passAnswer } from "./answer-flow.ts";
import { makeFolder, type RecordedFolder } from "./owned-folder.ts";
import { reverseConnectionLimitMs } from "./run-limits.ts";
import { RuntimeFailure } from "./runtime-failure.ts";

/**
 * 역방향 연결 기다림(`take`)은 중계의 수명 신호를 받지 않는다: 기다리는 손님 연결은 닫기가 끊지만 그 기다림은 15초 타이머나 다음 역방향 연결로 끝나고,
 * 닫기 뒤 받은 손님 연결도 기다림을 시작한다(닫기 뒤 남을 수 있다).
 */

/** 세션 정비(미리 압축)는 실행 시도가 없다. */
export type RelayIdentity = {
  organizationId: string;
  agentId?: string;
  runId?: string;
};

/** 붙이기 전에는 중계를 열지 않는다(실행 시작 거부). */
export type RelayHooks = {
  /** 초기 연구 승인 전이면 빈 목록이다. 읽지 못했으면 원인을 남기고 `unreadable`로 답한다(거부). 연결마다 부른다. */
  research(
    identity: RelayIdentity
  ): Promise<readonly Destination[] | "unreadable">;
  /** 돌려준 Promise가 끝나야 그 요청의 일이 끝난 것으로 본다. 돌려주지 않으면 그 중계의 끝을 알 수 없다. */
  tools: (
    req: http.IncomingMessage,
    res: http.ServerResponse
  ) => void | Promise<void>;
  protectedPorts(): number[];
  /** 비밀값은 없다. */
  refused?(
    identity: RelayIdentity,
    detail: { host: string; port: number; reason: EgressRefusal }
  ): void;
};

export type OpenRelay = {
  /** 소켓이 드는 폴더의 경로. */
  directory: string;
  /** 그 폴더의 기록 이름. 이 중계를 쓰는 실행의 기록이 싣는다. */
  recorded: RecordedFolder;
  /** 실패하면(듣기 오류, 듣는 사이 닫기가 시작되면 `relay_closed`) 거부된다. */
  ready: Promise<void>;
  /**
   * 그 서버를 얻기 전(또는 듣는 사이)에 닫기가 시작됐으면 `relay_closed`로 거절한다.
   * 이미 낸 주소는 닫기 뒤에도 그대로 돌려준다(그 서버는 닫기가 닫는다).
   */
  inboundOrigin(): Promise<string>;
  /** 여러 번 불러도 된다. */
  close(): Promise<void>;
};

export type RelayHub = {
  attach(hooks: RelayHooks): void;
  open(input: {
    identity: RelayIdentity;
    required: readonly Destination[];
    inbound?: boolean;
    /** 실행이면 그 실행을 기록하는 연결 폴더다. 없으면 hub의 자리(`recordHome`)에 적는다. */
    recordHome?: string;
  }): OpenRelay;
  revalidate(organizationId?: string): Promise<void>;
  /** 다시 붙이기 전에는 열지 않는다(서버 재시작 때 정책이 준비되기 전 실행 시작 거부). */
  close(): Promise<void>;
};

/** 서버가 토큰의 실행 시도·조직과 대조한다. */
export const relayIdentityHeaders = {
  run: "x-babojubot-relay-run",
  organization: "x-babojubot-relay-organization",
} as const;

/** docker/runner/relay.mjs와 같아야 한다. */
export const relaySockets = {
  egress: "egress.sock",
  tools: "tools.sock",
  inbound: "inbound.sock",
} as const;

/** 떼어졌거나 읽지 못한 칸은 `"unreadable"`이고, 판정은 읽은 쪽이 아니라 쓰는 쪽이 한다. */
type Policy = {
  research: readonly Destination[] | "unreadable";
  protectedPorts: readonly number[] | "unreadable";
  hostAddresses: EgressRules["hostAddresses"];
};

type Tunnel = {
  host: string;
  port: number;
  address: string;
  sockets: net.Socket[];
  /** 중계가 스스로 이 연결을 끊을 때(정책 변경·중계 닫기) 소켓보다 먼저 부른다. */
  cancel?: () => void;
};

type Relay = {
  identity: RelayIdentity;
  required: readonly Destination[];
  /** 소켓의 소유는 `hold`가 맡는다. */
  tunnels: Set<Tunnel>;
  /** 판정 중에 바뀌었는지 연결이 확인한다. */
  revision: number;
  close(): Promise<void>;
  /** `start`가 이행했을 때 닫기가 시작됐으면 거절한다(얻은 것은 이미 중계가 맡아 닫기가 닫는다). */
  acquire<T>(start: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /** 그 일은 멈출 수 없어(서버의 조회, `getaddrinfo`) 결과를 버리고, 그 뒤 실패하면 원인을 경고로 남긴다. */
  whileOpen<T>(start: () => Promise<T>): Promise<T>;
  hold(socket: net.Socket): net.Socket;
  /** `acquire`·`whileOpen`·`dial`이 닫기 뒤 내는 거절은 모두 같은 이유 객체다. */
  closedBy(error: unknown): boolean;
  /** 도구 요청의 일. Promise가 없으면 그 일의 끝을 알 수 없다. */
  served(work: void | Promise<void>): void;
};

/** 조회가 실패하거나 해석하지 못한 주소가 하나라도 있으면 던진다. */
function ownAddresses(): IpAddress[] {
  return Object.values(os.networkInterfaces())
    .flatMap((list) => list ?? [])
    .map((entry) => {
      const text = entry.address.split("%")[0]!;
      const parsed = parseIp(text);
      if (!parsed)
        throw new RuntimeFailure(
          "interface_address_unreadable",
          `a network interface address is not an IP: ${text}`
        );
      return parsed;
    });
}

async function resolveAll(host: string) {
  const answers = await lookup(host, { all: true, verbatim: true });
  return answers.map((answer) => answer.address);
}

function respondRefusal(
  res: http.ServerResponse,
  reason: EgressRefusal,
  status = 403
) {
  res.writeHead(status, {
    "x-babojubot-refusal": reason,
    "content-type": "text/plain; charset=utf-8",
    connection: "close",
  });
  res.end(egressRefusalMessages[reason]);
}

function refusalHead(reason: EgressRefusal, status = 403) {
  const body = `${egressRefusalMessages[reason]}\n`;
  return (
    `HTTP/1.1 ${status} ${status === 400 ? "Bad Request" : "Forbidden"}\r\n` +
    `X-BaboJUBot-Refusal: ${reason}\r\n` +
    "Content-Type: text/plain; charset=utf-8\r\n" +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    "Connection: close\r\n\r\n" +
    body
  );
}

/** `host:port`, `[v6]:port`. */
function splitAuthority(value: string): { host: string; port: number } | null {
  const match = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(value);
  if (!match) return null;
  return { host: (match[1] ?? match[2])!, port: Number(match[3]) };
}

/** 목적지 주소 하나에 붙기까지. 넘기면 다음 주소로 간다. */
const connectLimitMs = 15_000;

/** 주소마다 붙기 전에 중계의 수명 신호를 보고, 닫기가 시작됐으면 붙지 않는다. 그 시도의 오류는 다음 시도에 원인으로 넘긴다. */
function dial(
  addresses: string[],
  port: number,
  signal: AbortSignal,
  open: (address: string) => net.Socket
): Promise<{ socket: net.Socket; address: string; release: () => void }> {
  return new Promise((resolve, reject) => {
    const next = (index: number, last?: Error) => {
      if (signal.aborted) return reject(signal.reason as Error);
      if (index >= addresses.length)
        return reject(
          last ?? new RuntimeFailure("RELAY_NO_ADDRESS", "no address")
        );
      const address = addresses[index]!;
      const socket = open(address);
      socket.setTimeout(connectLimitMs, () =>
        socket.destroy(new RuntimeFailure("RELAY_CONNECT_TIMEOUT", "timeout"))
      );
      let failure: Error | undefined;
      const onError = (error: Error) => {
        failure = error;
      };
      const onClose = () => next(index + 1, failure ?? last);
      socket.once("error", onError);
      socket.once("close", onClose);
      socket.once("connect", () => {
        socket.setTimeout(0);
        // 이 시도의 두 처리기만 뗀다(중계가 맡은 `close` 처리기는 남긴다).
        socket.off("error", onError);
        socket.off("close", onClose);
        // 돌려주는 소켓에는 늘 오류 리스너가 있다. 부르는 쪽이 기다리는 사이 난 오류는 이 연결만 닫는다.
        // 부르는 쪽은 자기 처리를 따로 붙이고, 소켓의 오류를 모두 맡게 되면 `release`로 이 처리를 뗀다.
        const release = closeOnError(socket, "destination");
        resolve({ socket, address, release });
      });
    };
    next(0);
  });
}

/** 상대가 끊어 난 오류는 답이고, 그 밖의 오류는 무엇이 실패했는지 남긴다. */
function closeOnError(
  socket: net.Socket,
  connection: "relay-client" | "destination" | "inbound" | "container-local"
): () => void {
  const onError = (error: Error) => {
    if (!isDisconnect(error))
      diagnostic(
        "warn",
        "relay.connection-failed",
        "a relay connection failed; it is closed",
        { fields: { connection }, cause: error }
      );
    socket.destroy();
  };
  socket.on("error", onError);
  return () => socket.off("error", onError);
}

const hopByHop = new Set([
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-authenticate",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

class RelayServerCloseFailure extends Error {
  override readonly name = "RelayServerCloseFailure";
  readonly code: string;
  constructor(error: unknown) {
    const code = failureCode(error);
    super(`a relay server did not close (${code})`, { cause: error });
    this.code = code;
  }
}

/**
 * `recordHome`은 실행이 아닌 중계(격리 안전 확인)의 폴더를 적는 자리다. 서버의 제품 폴더 안이어야 다음 시작이 거둔다.
 * `folderBase`는 중계마다 소켓 폴더를 만들 곳이다.
 */
export function createRelayHub({
  recordHome: ownHome,
  folderBase = os.tmpdir(),
}: {
  recordHome: string;
  folderBase?: string;
}): RelayHub {
  let hooks: RelayHooks | undefined;
  const relays = new Set<Relay>();

  const refuse = (
    relay: Relay,
    host: string,
    port: number,
    reason: EgressRefusal
  ) => {
    /* 알리기 실패는 거부를 바꾸지 않는다. */
    continueAfterFailure(
      () => hooks?.refused?.(relay.identity, { host, port, reason }),
      (error) =>
        diagnostic(
          "warn",
          "relay.refusal-unreported",
          "a relay refusal could not be reported; the refusal stands",
          { cause: error }
        )
    );
  };

  /** 이 컴퓨터의 주소는 정책과 무관해 정책이 떼어져도 읽는다. */
  const policyOf = async (relay: Relay): Promise<Policy> => {
    const hostAddresses =
      continueAfterFailure(
        () => ownAddresses(),
        (error) =>
          diagnostic(
            "warn",
            "relay.host-addresses-unread",
            "this computer's addresses could not be read",
            { cause: error }
          )
      ) ?? "unreadable";
    const current = hooks;
    if (!current) {
      diagnostic(
        "warn",
        "relay.policy-detached",
        "the relay's policy is detached"
      );
      return {
        research: "unreadable",
        protectedPorts: "unreadable",
        hostAddresses,
      };
    }
    const protectedPorts =
      continueAfterFailure(
        () => current.protectedPorts(),
        (error) =>
          diagnostic(
            "warn",
            "relay.protected-ports-unread",
            "the protected ports could not be read",
            { cause: error }
          )
      ) ?? "unreadable";
    const research =
      (await continueAfterFailure(
        () => current.research(relay.identity),
        (error) =>
          diagnostic(
            "warn",
            "relay.destinations-unread",
            "the research destinations could not be read",
            { cause: error }
          )
      )) ?? "unreadable";
    return { research, protectedPorts, hostAddresses };
  };

  const readable = (
    policy: Policy
  ): policy is {
    research: readonly Destination[];
    protectedPorts: readonly number[];
    hostAddresses: Exclude<EgressRules["hostAddresses"], "unreadable">;
  } =>
    policy.research !== "unreadable" &&
    policy.protectedPorts !== "unreadable" &&
    policy.hostAddresses !== "unreadable";

  const rulesFor = (
    relay: Relay,
    research: readonly Destination[],
    protectedPorts: EgressRules["protectedPorts"],
    hostAddresses: EgressRules["hostAddresses"]
  ): EgressRules => ({
    destinations: [...relay.required, ...research],
    protectedPorts,
    hostAddresses,
  });

  /** 모름을 허용으로 바꾸지 않는다: 읽지 못한 칸은 좁히는 규칙으로 바꾸고, 그때 닫는 이유는 `policy_unavailable`이다. */
  const currentRules = async (
    relay: Relay
  ): Promise<{ rules: EgressRules; closing: EgressRefusal }> => {
    const policy = await policyOf(relay);
    return {
      rules: rulesFor(
        relay,
        policy.research === "unreadable" ? [] : policy.research,
        policy.protectedPorts === "unreadable" ? "all" : policy.protectedPorts,
        policy.hostAddresses
      ),
      closing: readable(policy) ? "policy_changed" : "policy_unavailable",
    };
  };

  const revoke = (relay: Relay, tunnel: Tunnel, reason: EgressRefusal) => {
    relay.tunnels.delete(tunnel);
    tunnel.cancel?.();
    for (const socket of tunnel.sockets) socket.destroy();
    refuse(relay, tunnel.host, tunnel.port, reason);
  };

  /** 조회와 판정은 따로 `whileOpen`으로 기다려, 닫기 뒤에 끝난 조회는 이름 풀이를 시작하지 않는다. 닫기 때문인 거절은 접지 않고 넘긴다. */
  const destination = (relay: Relay, host: string, port: number) =>
    relay.acquire(async (signal) => {
      // 판정 재료(정책·이 컴퓨터의 주소)의 한 칸이라도 읽지 못하면 열지 않는다(모름을 허용으로 바꾸지 않음).
      const policy = await relay.whileOpen(() => policyOf(relay));
      const decision: EgressDecision = readable(policy)
        ? await relay.whileOpen(() =>
            decideDestination(
              rulesFor(
                relay,
                policy.research,
                policy.protectedPorts,
                policy.hostAddresses
              ),
              host,
              port,
              resolveAll
            )
          )
        : { allowed: false, reason: "policy_unavailable" };
      if (!decision.allowed) {
        refuse(relay, host, port, decision.reason);
        return { refused: decision.reason };
      }
      const dialed = await orIfProbeFailed(
        () =>
          dial(decision.addresses, port, signal, (address) =>
            relay.hold(net.connect({ host: address, port }))
          ),
        undefined,
        // 닫기 때문인 실패는 경고하지 않는다(그 획득은 `acquire`가 닫기의 이유로 거절한다).
        (error) => {
          if (!relay.closedBy(error))
            diagnostic(
              "warn",
              "relay.destination-unreachable",
              "the relay could not connect to an allowed destination; it answered 502",
              { cause: error }
            );
        }
      );
      return { dialed };
    });

  const ifOpen = (relay: Relay, work: () => Promise<void>) =>
    work().catch((error: unknown) => {
      if (!relay.closedBy(error)) throw error;
    });

  const egressServer = (relay: Relay) => {
    const server = http.createServer();
    server.on("connect", (req, client: net.Socket, head: Buffer) => {
      closeOnError(client, "relay-client");
      const target = splitAuthority(req.url ?? "");
      if (!target) {
        client.end(refusalHead("protocol_not_supported", 400));
        return;
      }
      const revision = relay.revision;
      void ifOpen(relay, async () => {
        const got = await destination(relay, target.host, target.port);
        if (got.refused !== undefined) {
          client.end(refusalHead(got.refused));
          return;
        }
        if (!got.dialed) {
          client.end(
            "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
          );
          return;
        }
        const { socket: upstream, address } = got.dialed;
        if (client.destroyed) return void upstream.destroy();
        const tunnel: Tunnel = {
          host: target.host,
          port: target.port,
          address,
          sockets: [client, upstream],
        };
        relay.tunnels.add(tunnel);
        const end = () => {
          relay.tunnels.delete(tunnel);
          client.destroy();
          upstream.destroy();
        };
        upstream.on("error", end).on("close", end);
        client.on("close", end);
        // 판정 뒤 정책이 바뀌었으면 이미 등록한 연결도 새 규칙으로 다시 본다.
        if (relay.revision !== revision) {
          const { rules, closing } = await relay.whileOpen(() =>
            currentRules(relay)
          );
          const ok = allowsConnection(
            rules,
            tunnel.host,
            tunnel.port,
            tunnel.address
          );
          if (!relay.tunnels.has(tunnel)) return;
          if (!ok) {
            relay.tunnels.delete(tunnel);
            refuse(relay, tunnel.host, tunnel.port, closing);
            upstream.destroy();
            client.end(refusalHead(closing));
            return;
          }
        }
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
    });
    server.on("request", (req, res) => {
      const url = orIfUnreadable(() => new URL(req.url ?? ""), undefined);
      if (!url || url.protocol !== "http:") {
        respondRefusal(res, "protocol_not_supported", 400);
        return;
      }
      const host = url.hostname.replace(/^\[|\]$/g, "");
      const port = Number(url.port || 80);
      const revision = relay.revision;
      void ifOpen(relay, async () => {
        const got = await destination(relay, host, port);
        if (got.refused !== undefined) {
          respondRefusal(res, got.refused);
          return;
        }
        const headers: http.OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(req.headers))
          if (!hopByHop.has(name) && value !== undefined) headers[name] = value;
        const badGateway = () => {
          if (!res.headersSent) res.writeHead(502, { connection: "close" });
          res.end();
        };
        const dialed = got.dialed;
        if (!dialed) return void badGateway();
        const socket = dialed.socket;
        const tunnel: Tunnel = {
          host,
          port,
          address: dialed.address,
          sockets: [req.socket, socket],
        };
        relay.tunnels.add(tunnel);
        const done = () => relay.tunnels.delete(tunnel);
        // 목적지 소켓이 닫히면 기록에서도 뺀다(CONNECT의 `end`와 같이). 답 흐름의 끝도 같은 지우기를 부른다.
        socket.once("close", done);
        // 판정 뒤 정책이 바뀌었으면 이미 등록한 연결도 새 규칙으로 다시 본다.
        if (relay.revision !== revision) {
          const { rules, closing } = await relay.whileOpen(() =>
            currentRules(relay)
          );
          const ok = allowsConnection(
            rules,
            tunnel.host,
            tunnel.port,
            tunnel.address
          );
          if (!relay.tunnels.has(tunnel)) {
            socket.destroy();
            return void badGateway();
          }
          if (!ok) {
            relay.tunnels.delete(tunnel);
            refuse(relay, host, port, closing);
            socket.destroy();
            if (!res.headersSent) {
              respondRefusal(res, closing);
            }
            return;
          }
        }
        // 기다리는 사이 목적지가 끊었으면 이 요청만 502로 끝낸다.
        if (socket.destroyed) {
          done();
          return void badGateway();
        }
        const outgoing = http.request(
          {
            method: req.method,
            path: `${url.pathname}${url.search}`,
            headers,
            setHost: false,
            createConnection: () => socket,
          },
          (response) => {
            res.writeHead(response.statusCode ?? 502, response.headers);
            answer.pass([{ stream: response, by: "upstream" }]);
          }
        );
        const answer = passAnswer<never>(outgoing, res, (end) => {
          done();
          switch (end.by) {
            // 이 중계는 목적지의 답을 거부하지 않는다(`refused` 없음).
            case "complete":
            case "requester":
            case "refused":
            case "cancelled":
              return;
            case "upstream":
              if (res.headersSent) {
                diagnostic(
                  "warn",
                  "relay.answer-broke-off",
                  "an allowed destination's answer broke off in the relay",
                  { cause: end.error }
                );
                return;
              }
              diagnostic(
                "warn",
                "relay.request-not-forwarded",
                "the relay could not forward a request to an allowed destination; it answered 502",
                { cause: end.error }
              );
              badGateway();
              return;
            default: {
              unreachable(end, "an unhandled answer end");
            }
          }
        });
        // 중계가 이 연결을 끊을 때(정책 변경·중계 닫기) 소켓을 닫기 전에 답 흐름을 취소로 끝낸다.
        tunnel.cancel = answer.cancel;
        // 요청이 소켓을 받으면(Node 문서 `'socket'`) 그 소켓의 오류는 요청의 오류로 답 흐름 한 곳이 알린다. 연결 단계의 처리를 뗀다.
        outgoing.once("socket", dialed.release);
        req.pipe(outgoing);
      });
    });
    server.on("upgrade", (_req, socket: net.Socket) =>
      socket.end(refusalHead("protocol_not_supported", 400))
    );
    server.on("clientError", (_error, socket) => socket.destroy());
    return server;
  };

  const toolsServer = (relay: Relay) =>
    http.createServer((req, res) => {
      req.headers[relayIdentityHeaders.organization] =
        relay.identity.organizationId;
      if (relay.identity.runId)
        req.headers[relayIdentityHeaders.run] = relay.identity.runId;
      else delete req.headers[relayIdentityHeaders.run];
      // 정책이 떼어졌으면(hub 닫기) 도구 경로로 넘기지 않고 거부한다.
      const current = hooks;
      if (!current) {
        respondRefusal(res, "policy_unavailable", 503);
        return;
      }
      relay.served(current.tools(req, res));
    });

  return {
    attach(value) {
      hooks = value;
    },
    open({ identity, required, inbound, recordHome = ownHome }) {
      if (!hooks)
        throw new RuntimeFailure(
          "relay_not_ready",
          "isolated run relay is not ready"
        );
      const folder = makeFolder({
        home: recordHome,
        parent: folderBase,
        name: "babojubot-relay",
        container: true,
      });
      const directory = folder.path;
      /** 이 중계의 수명. 닫기의 첫 동기 구간에서 끝나고, 그 뒤 획득은 시작하지 않으며 진행 중인 기다림은 끝난다. */
      const life = new AbortController();
      // 연결마다 기다림 하나가 이 신호를 듣는다(조회·판정). 동시 연결 수가 EventTarget 경고 기본값(10)을 넘을 수
      // 있어 그 경고를 끈다. 기다림은 끝날 때 늘 듣기를 뗀다.
      setMaxListeners(0, life.signal);
      /** 서버는 `own` 하나로만 얻고, 닫기가 시작된 뒤로는 늘지 않는다. */
      const owned: { server: net.Server; listened: boolean }[] = [];
      /** 닫히면 빠진다. */
      const held = new Set<net.Socket>();
      /** 풀리기만 한다(거절하지 않음). */
      const pending = new Set<Promise<void>>();
      const idle: net.Socket[] = [];
      const waiting: ((socket: net.Socket) => void)[] = [];
      let local: Promise<string> | undefined;
      let ended: Promise<void> | undefined;
      /** 닫기가 기다리지 않는 일(멈출 수 없는 조회, 도구 요청)의 끝. 끝나면 빠진다. */
      const working = new Set<Promise<void>>();
      let endUnknown = false;
      const track = (work: Promise<unknown>) => {
        const end = settled(work);
        working.add(end);
        void end.then(() => working.delete(end));
      };
      const closedAll = Promise.withResolvers<boolean>();
      // 닫기가 끝까지 해냈을 때만 참이 먼저 정해진다. 닫기의 실패는 닫는 쪽이 받는다.
      const outcomeOf = (closing: Promise<void>) => {
        void settled(closing).then(() => closedAll.resolve(false));
        return closing;
      };
      const reason = () => life.signal.reason as Error;
      const relay: Relay = {
        identity: { ...identity },
        required: [...required],
        tunnels: new Set(),
        revision: 0,
        hold(socket) {
          if (life.signal.aborted) {
            socket.destroy();
            return socket;
          }
          held.add(socket);
          socket.once("close", () => held.delete(socket));
          return socket;
        },
        async acquire(start) {
          if (life.signal.aborted) throw reason();
          const end = Promise.withResolvers<void>();
          pending.add(end.promise);
          try {
            const value = await start(life.signal);
            if (life.signal.aborted) throw reason();
            return value;
          } finally {
            end.resolve();
            pending.delete(end.promise);
          }
        },
        whileOpen(start) {
          if (life.signal.aborted) return Promise.reject(reason());
          let work: ReturnType<typeof start>;
          try {
            work = start();
          } catch (error) {
            return Promise.reject(error as Error);
          }
          track(work);
          return new Promise((resolve, reject) => {
            const stop = () => reject(reason());
            life.signal.addEventListener("abort", stop, { once: true });
            work.then(
              (value) => {
                life.signal.removeEventListener("abort", stop);
                resolve(value);
              },
              (error: unknown) => {
                life.signal.removeEventListener("abort", stop);
                // 닫기가 끝낸 기다림의 일이 그 뒤 실패하면 원인을 남긴다(거절은 이미 닫기의 것으로 났다).
                if (life.signal.aborted)
                  diagnostic(
                    "warn",
                    "relay.late-lookup-failed",
                    "a relay lookup failed after its relay closed",
                    { cause: error }
                  );
                reject(error);
              }
            );
          });
        },
        closedBy: (error) =>
          life.signal.aborted && error === life.signal.reason,
        served(work) {
          if (!(work instanceof Promise)) {
            endUnknown = true;
            return;
          }
          track(
            work.catch((error: unknown) => {
              diagnostic(
                "warn",
                "relay.tools-request-failed",
                "a tools request failed in the relay",
                { cause: error }
              );
            })
          );
        },
        close: () =>
          (ended ??= outcomeOf(
            (async () => {
              // 첫 동기 구간: 수명을 끝내 뒤의 획득을 막는다. 목적지 답 흐름을 소켓보다 먼저 취소로 끝내고 맡은 소켓을 모두 끊는다.
              life.abort(
                new RuntimeFailure(
                  "relay_closed",
                  "the relay is closing; nothing new is started"
                )
              );
              for (const tunnel of relay.tunnels) tunnel.cancel?.();
              relay.tunnels.clear();
              const sockets = [...held];
              for (const socket of sockets) socket.destroy();
              // 진행 중 획득의 끝과 끊은 소켓의 닫힘을 본다. 듣기 시도는 듣기 시작이나 듣기 오류로 끝난다(그 전에 닫으면 듣기 시도가 끝나지 않는다).
              await Promise.all([
                ...pending,
                ...sockets.map(
                  (socket) =>
                    new Promise<void>((resolve) =>
                      socket.once("close", () => resolve())
                    )
                ),
              ]);
              // 모든 서버가 닫혔음을 확인한 뒤에만 폴더를 지운다: 지우면 아직 듣는 서버가 남은 채로 닫힌 것처럼 보인다.
              // 듣지 못한 서버는 닫을 것이 없고, 들은 서버의 닫기 오류는 무엇이든 실패다.
              const failures = await attemptEach(
                owned
                  .filter(({ listened }) => listened)
                  .map(({ server }) => async () => {
                    await new Promise<void>((resolve, reject) => {
                      (server as http.Server).closeAllConnections?.();
                      server.close((error) => {
                        if (error) reject(new RelayServerCloseFailure(error));
                        else resolve();
                      });
                    });
                  })
              );
              relays.delete(relay);
              // 거절을 받는 쪽은 코드만 기록하므로(process.ts), 남긴 폴더의 위치는 여기서 경고로도 남긴다.
              if (failures.length > 0) {
                folder.abandon();
                diagnostic(
                  "warn",
                  "relay.folder-kept",
                  "the isolated run relay's servers did not all close; its folder is kept",
                  {
                    fields: {
                      folder: directory,
                      causes: failures.map(failureCode),
                    },
                  }
                );
                // 코드만 남기는 쪽(process.ts·실행 시도 폴더의 원인)도 무엇이 실패했는지 알도록 이름 붙은 코드를 둔다.
                throw new RuntimeFailure(
                  "relay_folder_kept",
                  `the relay could not be closed; its folder ${directory} is kept`,
                  {
                    cause: combinedFailure(
                      failures,
                      "the relay's servers did not close"
                    ),
                  }
                );
              }
              await folder.remove();
              closedAll.resolve(true);
            })()
          )),
      };
      relays.add(relay);
      /** 만든 서버는 듣기 전에(같은 동기 구간) 소유 목록에 넣어 닫기가 그 듣기 시도의 끝을 보고 닫게 한다. */
      const own = (
        make: () => net.Server,
        listen: (server: net.Server) => void
      ) =>
        relay.acquire(async () => {
          const server = make();
          // 받은 연결은 중계가 맡는다. 닫기가 시작된 뒤 받은 연결은 바로 끊는다(서버는 차례로 닫히므로 앞 서버를 닫는 동안 뒤 서버가
          // 연결을 받을 수 있고, net 서버의 닫기는 받은 연결이 모두 끝나야 끝난다).
          server.on(
            "connection",
            (socket: net.Socket) => void relay.hold(socket)
          );
          const entry = { server, listened: false };
          owned.push(entry);
          await listenAttempt(server, () => listen(server));
          entry.listened = true;
          return server;
        });
      const listen = (make: () => net.Server, name: string) =>
        own(make, (server) => server.listen(path.join(directory, name)));
      const ready = Promise.all([
        listen(() => egressServer(relay), relaySockets.egress),
        listen(() => toolsServer(relay), relaySockets.tools),
        ...(inbound
          ? [
              listen(
                () =>
                  net.createServer((socket) => {
                    closeOnError(socket, "inbound");
                    const give = waiting.shift();
                    if (give) return give(socket);
                    idle.push(socket);
                    socket.once("close", () => {
                      const at = idle.indexOf(socket);
                      if (at >= 0) idle.splice(at, 1);
                    });
                  }),
                relaySockets.inbound
              ),
            ]
          : []),
      ]).then(() => {});
      // 준비 실패는 ready를 기다리는 쪽(실행 시도·격리 확인)도 받는다. 그쪽이 붙기 전에 실패해도 중계는 스스로 닫는다.
      // 닫기 실패는 나중에 닫는 쪽(실행 시도·격리 확인의 정리)이 같은 닫기에서 받는다.
      void continueAfterFailure(
        () => ready,
        (error) => {
          // 닫기가 시작되어 거절한 준비는 그 닫기가 맡는다.
          if (relay.closedBy(error)) return;
          diagnostic(
            "warn",
            "relay.open-failed",
            "the isolated run relay could not open; closing it",
            { cause: error }
          );
          void settled(relay.close());
        }
      );
      const take = () =>
        new Promise<net.Socket>((resolve, reject) => {
          if (life.signal.aborted) return reject(reason());
          const socket = idle.shift();
          if (socket) return resolve(socket);
          const settle = () => {
            clearTimeout(timer);
            life.signal.removeEventListener("abort", stop);
            const at = waiting.indexOf(give);
            if (at >= 0) waiting.splice(at, 1);
          };
          const stop = () => {
            settle();
            reject(reason());
          };
          const give = (value: net.Socket) => {
            settle();
            resolve(value);
          };
          const timer = setTimeout(() => {
            settle();
            reject(
              new RuntimeFailure(
                "RELAY_REVERSE_CONNECTION_TIMEOUT",
                "container did not offer a connection"
              )
            );
          }, reverseConnectionLimitMs);
          life.signal.addEventListener("abort", stop, { once: true });
          waiting.push(give);
        });
      const opened: OpenRelay = {
        directory,
        recorded: folder,
        ready,
        async inboundOrigin() {
          if (!inbound) invariantBroken("no inbound relay");
          return (local ??= (async () => {
            await ready;
            const server = await own(
              () =>
                net.createServer((client) => {
                  closeOnError(client, "container-local");
                  client.pause();
                  take().then(
                    (reverse) => {
                      if (client.destroyed) return void reverse.destroy();
                      reverse.on("close", () => client.destroy());
                      client.on("close", () => reverse.destroy());
                      client.pipe(reverse).pipe(client);
                      client.resume();
                    },
                    (error: unknown) => {
                      client.destroy();
                      if (relay.closedBy(error)) return;
                      diagnostic(
                        "warn",
                        "relay.no-reverse-connection",
                        "no reverse relay connection was free; closing the inbound connection",
                        { cause: error }
                      );
                    }
                  );
                }),
              (server) => server.listen(0, "127.0.0.1")
            );
            return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
          })());
        },
        close: () => relay.close(),
      };
      // 닫기가 실패해도 시작된 일이 남을 수 있어, 닫힘 결과와 상관없이 그 일의 끝을 기다린다.
      recordRelayDrained(
        opened,
        closedAll.promise.then(async (closed): Promise<RelayEnd> => {
          await Promise.all(working);
          return closed && !endUnknown ? "drained" : "unknown";
        })
      );
      return opened;
    },
    async revalidate(organizationId) {
      await Promise.all(
        [...relays]
          .filter(
            (relay) =>
              organizationId === undefined ||
              relay.identity.organizationId === organizationId
          )
          .map((relay) =>
            // 닫는 중인 중계에는 정책 조회를 시작하지 않는다(그 연결은 닫기가 끊는다).
            ifOpen(relay, async () => {
              // 정책을 다시 보기 시작했음을 먼저 알린다. 판정 중이던 연결도 이 값을 보고 새 규칙으로 다시 본다.
              relay.revision++;
              const { rules, closing } = await relay.whileOpen(() =>
                currentRules(relay)
              );
              for (const tunnel of [...relay.tunnels]) {
                if (
                  !allowsConnection(
                    rules,
                    tunnel.host,
                    tunnel.port,
                    tunnel.address
                  )
                )
                  revoke(relay, tunnel, closing);
              }
            })
          )
      );
    },
    async close() {
      // 모든 중계의 닫기를 같은 동기 구간에서 먼저 시작한 뒤에 정책을 떼므로, 떼어진 정책을 만나는 중계 일은 시작되지 않는다.
      // 동시에 진행하는 닫기는 만든 즉시 처리기를 달고, 그 결과는 `attemptAll`이 원래 promise에서 받는다.
      const closing = [...relays].map((relay) => relay.close());
      for (const ended of closing) void settled(ended);
      hooks = undefined;
      await attemptAll(
        closing.map((ended) => () => ended),
        "the relays could not be closed"
      );
    },
  };
}
