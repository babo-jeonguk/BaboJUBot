// 이 파일은 `node:net`·`node:http`·`node:dns/promises` 대역의 factory가 불러오므로, 이 파일과 이것이 불러오는 모듈 전체는 그 builtin을 형으로만 불러온다.
// 값으로 불러오면 대역이 만들어지기 전에 자기 자신을 기다려 시험이 불러오는 단계에서 멈춘다.
// `node:os` 대역의 factory는 `os-failure-support.ts`만 불러온다: 이 파일이 불러오는 `test-support.ts`가 `node:os`를 값으로 불러온다.
import type * as dnsModule from "node:dns/promises";
import type * as httpModule from "node:http";
import type * as netModule from "node:net";
import path from "node:path";
import { test, vi } from "vitest";
import type { ArmingOwner } from "@babojubot/process/call-arming";
import { combinedFailure, parseIp } from "@babojubot/contracts";
import type { Deadline } from "@babojubot/process/test-support";
import {
  acquireRun,
  neverAborted,
  type ResourceOwner,
} from "@babojubot/process/test-cleanup";
import { callArming } from "@babojubot/process/call-arming";

// 닫은 포트에 다시 붙는 실제 연결은 그 사이 다른 프로그램이 그 번호를 잡으면 제품 결함 없이 실패하므로, 연결·서버 경계를 모듈 대역으로 감싼다.
// 아무도 열지 않은 포트는 그 시험만의 자원이 아니므로 결함은 그 시험이 부른 제품 호출의 문맥에 묶는다.
// 결함을 건 동안에도 그 밖의 연결(시험이 띄운 listener, 파일 소켓)은 진짜로 간다.

/** 단계는 소유자가 준 기한 하나를 받아 안의 차례 대기가 그것을 나눠 쓴다. */
export type Owner = ArmingOwner &
  Pick<ResourceOwner, "within"> & {
    own(step: (deadline: Deadline) => Promise<unknown>, what?: string): void;
  };

const gateBrand: unique symbol = Symbol("gate");
export type Gate = {
  readonly until: Promise<"opened" | "reset">;
  open(): void;
  readonly [gateBrand]: true;
};

type HoldsDetail =
  | { code: "GIVEN_UP_AT_RESET"; what: string }
  | { code: "LEFT_AT_END"; unended: string[]; late: string[] };

function holdsMessage(detail: HoldsDetail) {
  switch (detail.code) {
    case "GIVEN_UP_AT_RESET":
      return `${detail.what} was given up at the double's reset`;
    case "LEFT_AT_END":
      return [
        ...(detail.unended.length > 0
          ? [
              `the test ended while hook waits had not ended: ${detail.unended.join(", ")}`,
            ]
          : []),
        ...(detail.late.length > 0
          ? [`holds began after the double's reset: ${detail.late.join(", ")}`]
          : []),
      ].join("; ");
  }
}

/** 붙잡기 도움(`holdsOwner`)의 실패: reset이 푼 기다림, 끝에 남은 기다림과 늦은 등록. */
export class HoldsFailure extends Error {
  override readonly name = "HoldsFailure";
  readonly code: HoldsDetail["code"];
  readonly detail: HoldsDetail;
  constructor(detail: HoldsDetail) {
    super(holdsMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 기다림을 포기하는 자리는 이 실패로 거절한다. 붙잡힌 소켓을 끊을 때만 제품이 보는 code(`ECONNABORTED`)를 단 오류에 같은 문구를 쓴다. */
export function givenUpAtReset(what: string) {
  return new HoldsFailure({ code: "GIVEN_UP_AT_RESET", what });
}

/** 얻는 자리에서 그 소유자에 등록한다. */
export type Holds = {
  gate(): Gate;
  until<T>(event: Promise<T>, what: string): Promise<T>;
  /** 시험이 자기 정리가 소유자의 끝보다 먼저 도는지 확인할 때만 본다. 콜백은 이것으로 등록 여부를 가르지 않는다(reset 뒤의 시도도 늦은 시도로 남아야 한다). */
  readonly state: "open" | "givenUp" | "ended";
};

/**
 * 상태는 `"open"` → `"givenUp"`(시험 자원 소유자 정리의 reset) → `"ended"`(시험 수명의 끝)로만 가고, 등록은 `"open"`일 때만 한다.
 * 그 뒤의 시도는 등록하지 않고 곧바로 답하며 늦은 등록 목록에 남는다. `end()`는 사건이 오지 않은 기다림과 늦은 등록이 있으면 그 목록으로 던진다.
 */
export function holdsOwner(owner: Pick<ResourceOwner, "gate">) {
  let state: "open" | "givenUp" | "ended" = "open";
  const gates = new Set<() => void>();
  const waiting = new Set<{ what: string }>();
  /** 만드는 때 그 소유자에 맡겨져, 본문이 실패해도 그 소유자 정리의 첫 동기 단계에서 열린다. */
  const reset = owner.gate();
  const unended: string[] = [];
  const late: string[] = [];
  const release = () => {
    for (const { what } of waiting) unended.push(what);
    waiting.clear();
    reset.open();
    for (const open of gates) open();
    gates.clear();
  };
  const admits = (what: string) => {
    switch (state) {
      case "open":
        return true;
      case "givenUp":
      case "ended":
        late.push(what);
        return false;
      default:
        return state satisfies never;
    }
  };
  const holds: Holds = {
    get state() {
      return state;
    },
    /**
     * 만드는 순간 해제를 소유자에 맡겨, 본문이 열지 못한 채 끝나도 소유자 정리의 첫 동기 단계에서 `"reset"`으로 열린다(hub·중계를 놓는 단계보다 먼저).
     * 본문의 `open()`과 reset 가운데 먼저 부른 것 하나만 효과가 있다. 등록이 닫힌 뒤에 만들면 이미 풀린 gate다.
     */
    gate() {
      if (!admits("a gate"))
        return {
          until: Promise.resolve("reset" as const),
          open: () => {},
          [gateBrand]: true,
        };
      // 소유자 gate가 그 소유자의 정리로 열려도(본문이 열지 못한 채 끝남) 결과는 reset이다.
      const held = owner.gate();
      let outcome: "opened" | "reset" = "reset";
      const atReset = () => held.open();
      gates.add(atReset);
      return {
        until: held.wait(neverAborted).then(() => outcome),
        open: () => {
          if (!gates.delete(atReset)) return;
          outcome = "opened";
          held.open();
        },
        [gateBrand]: true,
      };
    },
    /**
     * reset은 그 시험의 hub·중계를 놓는 단계보다 먼저 돌므로, 본문이 실패해 사건이 오지 않아도 콜백의 기다림은 시험 뒤에 남지 않는다.
     * 콜백 안에 상한(`within`)을 두지 않는다: 그 거절이 제품의 정책 읽기 실패(`policy_unavailable`)로 접혀 까닭이 사라진다.
     * 콜백은 이것을 시험이 소유한 칸에 `awaitedLater`로 담고, 본문은 답을 단언하기 전에 그 칸을 상한 안에서 받는다.
     */
    until<T>(event: Promise<T>, what: string) {
      if (!admits(what))
        return Promise.race([Promise.reject(givenUpAtReset(what)), event]);
      const entry = { what };
      waiting.add(entry);
      return Promise.race([
        event.finally(() => waiting.delete(entry)),
        reset.wait(neverAborted).then(() => {
          throw givenUpAtReset(what);
        }),
      ]);
    },
  };
  return {
    holds,
    giveUp() {
      switch (state) {
        case "open":
          state = "givenUp";
          release();
          return;
        case "givenUp":
        case "ended":
          return;
        default:
          state satisfies never;
      }
    },
    end() {
      switch (state) {
        case "open":
        case "givenUp":
          state = "ended";
          release();
          break;
        case "ended":
          return;
        default:
          state satisfies never;
      }
      if (unended.length > 0 || late.length > 0)
        throw new HoldsFailure({
          code: "LEFT_AT_END",
          unended: [...unended],
          late: [...late],
        });
    },
  };
}

/**
 * 쓰는 법: `const holdsTest = holdingTest(owner)` 뒤 `holdsTest("…", async ({ holds }) => …)`, 표 시험은 `holdsTest.for(표)(…)`.
 * fixture는 본문 전에 reset과 끝을 소유자의 정리 사슬에 맡겨, 다른 hook(afterEach·onTestFinished)의 순서에 기대지 않는다.
 */
export function holdingTest(owner: Owner & Pick<ResourceOwner, "gate">) {
  return test.extend<{ holds: Holds }>({
    holds: async ({}, use) => {
      const holding = holdsOwner(owner);
      owner.own(async () => holding.end(), "the test's holds");
      owner.atClose(() => holding.giveUp());
      await use(holding.holds);
    },
  });
}

/** 정한 것이 없으면 대역이 만든 서버도 진짜와 같다. */
export const serverFaults = {
  /**
   * `at`에 맞는 파일 소켓 서버의 닫기가 실제로 닫은 뒤 이 코드로 실패를 알린다(닫기 콜백의 오류).
   * 포트로 들은 서버는 대상이 아니고, 닫을 것이 없던 서버의 원래 오류(ERR_SERVER_NOT_RUNNING)는 그대로 넘긴다.
   * 기록은 닫기를 부를 때 잡은 결함에 남으므로, 닫기가 reset 뒤에 끝나도 다음 시험의 기록에 섞이지 않는다.
   */
  close: undefined as
    | {
        code: string;
        at: (address: string) => boolean;
        failedAt: string[];
        /** 대역이 실패를 알린 닫기도 서버가 실제로 닫혔는지 여기서 본다. 정리는 이것이 모두 끝난 뒤 `failedAt`을 읽는다. */
        closing: Promise<RealClose>[];
      }
    | undefined,
  /**
   * `at`에 맞는 서버의 닫기를 `held`가 풀릴 때까지 미루고(그 뒤에는 위 `close` 결함까지 그대로), 미룬 닫기마다 `heldClose`를 그 주소로 부른다.
   * 시험이 닫기가 시작된 뒤의 순간을 상태로 붙잡을 때 쓴다.
   */
  holdClose: undefined as
    { at: (address: string) => boolean; held: Gate } | undefined,
  heldClose: vi.fn<(address: string) => void>(),
};

/** 시험마다 맨 먼저 맡겨 맨 나중에 놓으므로, 버려진 호출과 hub·중계를 놓은 뒤에 되돌린다. */
export function resetServerFaults() {
  serverFaults.close = undefined;
  serverFaults.holdClose = undefined;
  serverFaults.heldClose.mockReset();
}

function codeError(message: string, code: string) {
  return Object.assign(new Error(message), { code });
}

function socketPath(address: unknown): string | undefined {
  if (typeof address === "string") return address;
  if (typeof address === "object" && address !== null && "path" in address)
    return typeof address.path === "string" ? address.path : undefined;
  return undefined;
}

function faultyServer(Base: typeof netModule.Server) {
  return class extends Base {
    listenedAt: string | undefined;
    override listen(...args: unknown[]) {
      // 결함은 그 시험이 부른 제품 호출의 문맥에서 불린 순간 잡는다(`failingListensDuring`).
      const fault = listenCalls.current();
      const [address] = args;
      const socket = socketPath(address);
      if (fault && socket !== undefined && fault.at(socket)) {
        fault.refused.push(socket);
        process.nextTick(() =>
          this.emit("error", codeError("listen failed", fault.code))
        );
        return this;
      }
      this.listenedAt = socket;
      const watching = listenWatchCalls.current();
      const listening = (super.listen as (...args: unknown[]) => this)(...args);
      watching?.watch(address, this);
      return listening;
    }
    override close(callback?: (error?: Error) => void) {
      // 결함은 닫기를 부른 순간 잡는다. 붙잡힌 닫기는 gate가 풀린 뒤에 닫으므로, 그때 칸을 다시 찾으면 그 사이 reset이 바꾼 칸을 본다.
      const { holdClose: hold, heldClose } = serverFaults;
      const fault = serverFaults.close ?? closeCalls.current();
      const held = this.listenedAt;
      // 이 결함이 잡은 닫기는 부른 순간 센다(붙잡힌 닫기도). 정리가 그 끝을 기다린 뒤 기록을 읽는다. 그 끝은 닫기가 알리는 사건이다.
      if (fault && held !== undefined && fault.at(held))
        fault.closing.push(
          new Promise<RealClose>((ended) =>
            this.closeOrHold({ hold, heldClose }, fault, callback, ended)
          )
        );
      else this.closeOrHold({ hold, heldClose }, fault, callback);
      return this;
    }
    closeOrHold(
      {
        hold,
        heldClose,
      }: Pick<typeof serverFaults, "heldClose"> & {
        hold: (typeof serverFaults)["holdClose"];
      },
      fault: (typeof serverFaults)["close"],
      callback?: (error?: Error) => void,
      ended?: (close: RealClose) => void
    ) {
      const held = this.listenedAt;
      if (hold && held !== undefined && hold.at(held)) {
        heldClose(held);
        // gate는 풀리기만 한다(거절하지 않음). 거절이 오면 그 원인을 닫기의 실패로 넘긴다.
        hold.held.until.then(
          () => void this.closeNow(fault, callback, ended),
          (error: unknown) => {
            const failure = new Error("the held close failed", {
              cause: error,
            });
            ended?.({ address: held, failure });
            callback?.(failure);
          }
        );
        return;
      }
      this.closeNow(fault, callback, ended);
    }
    closeNow(
      fault: (typeof serverFaults)["close"],
      callback?: (error?: Error) => void,
      ended?: (close: RealClose) => void
    ) {
      const at = this.listenedAt;
      if (!fault || at === undefined || !fault.at(at))
        return super.close(callback);
      return super.close((error?: Error) => {
        if (!error) fault.failedAt.push(at);
        ended?.(
          error
            ? { address: at, failure: error }
            : { address: at, closed: true }
        );
        callback?.(error ?? codeError("close failed", fault.code));
      });
    }
  };
}

function creating(Server: typeof netModule.Server) {
  return (...args: ConstructorParameters<typeof netModule.Server>) =>
    new Server(...args);
}

function connectTarget(
  options: unknown
): { host: unknown; port: number } | undefined {
  if (typeof options !== "object" || options === null || !("port" in options))
    return undefined;
  const host =
    "host" in options
      ? options.host
      : "hostname" in options
        ? options.hostname
        : undefined;
  return { host, port: Number(options.port) };
}

/** 실패는 실제 연결에서 나오는 오류와 같은 모양(`code`·`syscall`)이다. */
function refusal(
  refuse: ConnectFault | undefined,
  options: unknown
): { target: { host: unknown; port: number }; error: Error } | undefined {
  const target = connectTarget(options);
  if (!refuse || target?.port !== refuse.port) return undefined;
  return {
    target,
    error: Object.assign(
      new Error(`connect ${refuse.code} ${String(target.host)}:${refuse.port}`),
      { code: refuse.code, syscall: "connect" }
    ),
  };
}

/** 실제 연결 실패처럼 다음 차례에 `error`와 `close`를 낸다. */
function failedSocket(real: typeof netModule, failure: Error) {
  const socket = new real.Socket();
  process.nextTick(() => socket.destroy(failure));
  return socket;
}

/** 만든 순간부터 닫힘을 듣는다(`closed`). 끊기면 실제 연결 중 소켓처럼 `close`를 낸다. */
function heldSocket(real: typeof netModule, fault: HoldConnectFault) {
  const socket = new real.Socket();
  const closed = new Promise<void>((resolve) =>
    socket.once("close", () => resolve())
  );
  fault.held.push(socket);
  fault.onHeld(socket);
  return { socket, closed };
}

async function releaseHeld({ socket, closed }: ReturnType<typeof heldSocket>) {
  if (!socket.destroyed)
    socket.destroy(
      codeError(
        holdsMessage({ code: "GIVEN_UP_AT_RESET", what: "a held connect" }),
        "ECONNABORTED"
      )
    );
  await closed;
}

// 시험 파일에서: `vi.mock("node:net", async (importOriginal) => (await import("./connect-failure-support.ts")).failingNet(await importOriginal()))`.
// `http.request`로 붙는 코드면 `node:http`와 `failingHttp`를 건다.
export function failingNet(real: typeof netModule) {
  const passThrough = real.connect as (...args: unknown[]) => netModule.Socket;
  const connect = ((...args: unknown[]) => {
    // 설정과 기록 칸은 불린 순간 잡는다(tests/hoisted-state-at-call).
    const hold = holdConnectCalls.current();
    const refuse = connectCalls.current();
    // 붙잡은 연결은 그 무장을 맡은 소유자가 얻는다: 등록한 뒤 만들고(끝난 무장·닫힌 소유자면 만들지 않고 던진다), 그 정리가 끊고
    // 닫힘을 확인한다.
    const held =
      hold && connectTarget(args[0])?.port === hold.port
        ? holdConnectCalls.acquire(
            (fault) => heldSocket(real, fault),
            releaseHeld,
            "a held connect"
          )
        : undefined;
    if (held) return held.socket;
    const refused = refusal(refuse, args[0]);
    if (!refused) return passThrough(...args);
    refuse?.dialed.push(refused.target);
    return failedSocket(real, refused.error);
  }) as typeof real.connect;
  const Server = faultyServer(real.Server);
  const createServer = creating(Server) as typeof real.createServer;
  const replaced = {
    connect,
    createConnection: connect,
    Server,
    createServer,
  };
  return { ...real, ...replaced, default: { ...real, ...replaced } };
}

/** 요청은 진짜 ClientRequest가 소켓 오류를 알린다. */
export function failingHttp(real: typeof httpModule, net: typeof netModule) {
  const passThrough = real.request as (
    ...args: unknown[]
  ) => httpModule.ClientRequest;
  const request = ((...args: unknown[]) => {
    // 설정과 기록 칸은 불린 순간 잡는다(tests/hoisted-state-at-call).
    const refuse = connectCalls.current();
    const [options, ...rest] = args;
    const refused = refusal(refuse, options);
    if (!refused) return passThrough(...args);
    refuse?.dialed.push(refused.target);
    return passThrough(
      {
        ...(options as httpModule.RequestOptions),
        createConnection: () => failedSocket(net, refused.error),
      },
      ...rest
    );
  }) as typeof real.request;
  const Server = faultyServer(real.Server);
  const createServer = creating(Server) as typeof real.createServer;
  const replaced = { request, Server, createServer };
  return { ...real, ...replaced, default: { ...real, ...replaced } };
}

/** 답의 모양은 진짜 `lookup`과 같다(`all`이면 `{ address, family }` 배열, 아니면 첫 것 하나). 그 밖의 이름은 진짜로 푼다. */
export function failingDns(real: typeof dnsModule) {
  const passThrough = real.lookup as (...args: unknown[]) => Promise<unknown>;
  const lookup = ((host: string, options?: unknown) => {
    // 결함은 불린 순간 잡는다(tests/hoisted-state-at-call).
    const fault = nameCalls.current();
    if (!fault || host !== fault.host) return passThrough(host, options);
    fault.looked.push([host, options]);
    fault.onLooked();
    const answers = fault.addresses.map((address) => {
      const parsed = parseIp(address);
      if (!parsed)
        throw new Error(`the double's address is not an IP: ${address}`);
      return { address, family: parsed.family };
    });
    const all =
      typeof options === "object" &&
      options !== null &&
      "all" in options &&
      options.all === true;
    return Promise.resolve(all ? answers : answers[0]);
  }) as typeof real.lookup;
  return { ...real, lookup, default: { ...real, lookup } };
}

type RealClose =
  { address: string; closed: true } | { address: string; failure: unknown };

type CloseFault = NonNullable<(typeof serverFaults)["close"]>;
type ConnectFault = {
  port: number;
  code: string;
  dialed: { host: unknown; port: number }[];
};
const connectCalls = callArming<ConnectFault>();
/** 연결 실패보다 먼저 본다. 이름(host)을 보지 않으므로 그 시험이 부른 제품 호출에 묶는다. */
type HoldConnectFault = {
  port: number;
  held: netModule.Socket[];
  onHeld: (socket: netModule.Socket) => void;
};
const holdConnectCalls = callArming<HoldConnectFault>();
/** 이름은 시험마다 다르게 두지만 그 다름에 기대지 않도록 그 시험이 부른 제품 호출에 묶는다. */
type NameFault = {
  host: string;
  addresses: string[];
  looked: [host: string, options: unknown][];
  onLooked: () => void;
};
const nameCalls = callArming<NameFault>();
const listenWatchCalls = callArming<{
  watch: (address: unknown, server: netModule.Server) => void;
}>();
type ListenFault = {
  code: string;
  at: (address: string) => boolean;
  refused: string[];
};
/** 공유 임시 폴더에 무작위 이름으로 생기는 중계 폴더의 소켓은 그 시험만의 경로로 고를 수 없어 제품 호출에 묶는다. */
const listenCalls = callArming<ListenFault>();
/** 닫기 대역은 불린 순간 `serverFaults.close`(경로로 고른 결함)가 없으면 이 문맥의 결함을 잡는다. */
const closeCalls = callArming<CloseFault>();

/**
 * `call`(그 시험이 부른 것, 그것이 만든 중계의 처리기 포함)이 `port`로 붙는 연결(`net.connect`·`createConnection`·`http.request`)을 실패시킨다.
 * 실패는 실제 연결 오류와 같은 모양(`code`·`syscall`)이고, 실패시킨 대상(`dialed`)과 호출의 결과를 돌려준다.
 */
export function failingConnectsDuring<T>(
  owner: Owner,
  { port, code }: { port: number; code: string },
  call: () => T
) {
  const fault: ConnectFault = { port, code, dialed: [] };
  const result = connectCalls.run(fault, call, owner);
  return {
    dialed: fault.dialed as ReadonlyArray<ConnectFault["dialed"][number]>,
    result,
  };
}

/**
 * 붙잡은 소켓은 부른 쪽이 끊거나 무장을 맡은 소유자의 정리가 ECONNABORTED로 끊고 닫힘을 확인할 때까지 연결 중으로 남는다.
 * 무장이 끝난 뒤에는 붙잡지 않는다.
 */
export function holdingConnectsDuring<T>(
  owner: Owner,
  port: number,
  call: () => T,
  onHeld: (socket: netModule.Socket) => void = () => {}
) {
  const fault: HoldConnectFault = { port, held: [], onHeld };
  const result = holdConnectCalls.run(fault, call, owner);
  return { held: fault.held as readonly netModule.Socket[], result };
}

export function answeringNamesDuring<T>(
  owner: Owner,
  { host, addresses }: { host: string; addresses: string[] },
  call: () => T,
  onLooked: () => void = () => {}
) {
  const fault: NameFault = { host, addresses, looked: [], onLooked };
  const result = nameCalls.run(fault, call, owner);
  return {
    looked: fault.looked as ReadonlyArray<NameFault["looked"][number]>,
    result,
  };
}

/** 제품의 `listen` 호출 안에서 불리므로 `watch`는 던지지 않는다. */
export function watchingListensDuring<T>(
  owner: Owner,
  watch: (address: unknown, server: netModule.Server) => void,
  call: () => T
): T {
  return listenWatchCalls.run({ watch }, call, owner);
}

export function failingListensDuring<T>(
  owner: Owner,
  at: (address: string) => boolean,
  call: () => T,
  code = "EACCES"
) {
  const fault: ListenFault = { code, at, refused: [] };
  const result = listenCalls.run(fault, call, owner);
  return { refused: fault.refused as readonly string[], result };
}

/** 끝은 중계 닫기의 거절 모양이 아니라 대역이 잡은 진짜 닫기의 결과로 확인한다. 기다리는 사이 새로 잡힌 닫기도 기다린다. */
async function confirmRealCloses(fault: CloseFault, deadline: Deadline) {
  const closes: RealClose[] = [];
  for (let waited = 0; waited < fault.closing.length;) {
    const pending = fault.closing.slice(waited);
    waited = fault.closing.length;
    closes.push(
      ...(await deadline.within(
        Promise.all(pending),
        "a relay close the double failed did not end"
      ))
    );
  }
  const unclosed = closes.flatMap((close) =>
    "failure" in close ? [close] : []
  );
  if (unclosed.length > 0)
    throw new Error(
      `the relay servers at ${unclosed.map(({ address }) => address).join(", ")} did not close`,
      {
        cause: combinedFailure(
          unclosed.map(({ failure }) => failure),
          "the relay servers did not close"
        ),
      }
    );
}

/**
 * 지우기는 소유자의 마지막 단계가 모든 놓기·판정이 실패 없이 끝났을 때만 한다. 거절의 모양은 읽지 않는다.
 * 대역이 아무것도 실패시키지 않았는데 거절했거나 실패를 알렸는데 닫기가 이행했으면 맞지 않으므로 던진다(목록은 비고 폴더는 남는다).
 */
function keptRelaysJudgement(
  owner: Owner,
  fault: CloseFault,
  ending: () => Promise<unknown>
) {
  const kept: string[] = [];
  owner.acquire(
    () => kept,
    { removeFolders: (folders) => folders },
    "the relay folders a close fault kept"
  );
  return async (deadline: Deadline) => {
    const ended = await deadline
      .within(ending(), "the relays did not close")
      .then(
        () => ({ failure: undefined }),
        (failure: unknown) => ({ failure })
      );
    await confirmRealCloses(fault, deadline);
    if (ended.failure === undefined) {
      if (fault.failedAt.length > 0)
        throw new Error(
          `the relay close succeeded although the double failed ${fault.failedAt.join(", ")}`
        );
      return;
    }
    if (fault.failedAt.length === 0) throw ended.failure;
    kept.push(...fault.failedAt.map((address) => path.dirname(address)));
  };
}

/**
 * `at`에 맞는 중계 서버의 닫기가 실패를 알리게 한다(서버는 실제로 닫힌다). `at`은 그 시험만의 경로(그 시험이 연 중계의 소켓)를 골라야 한다.
 * `closing`은 그 중계들의 닫기 전부가 끝나는 promise를 돌려준다. 시험이 이미 시작한 닫기면 그 promise를 그대로 준다: hub의 `close`는 남은 중계만 닫는다.
 */
export function failingRelayCloses(
  owner: Owner,
  at: (address: string) => boolean,
  closing: () => Promise<unknown>,
  code = "EBUSY"
) {
  const fault: CloseFault = { code, at, failedAt: [], closing: [] };
  serverFaults.close = fault;
  owner.own(
    keptRelaysJudgement(owner, fault, closing),
    "the relays a close fault kept"
  );
  return { failedAt: fault.failedAt as readonly string[] };
}

/**
 * 앞 시험의 늦은 닫기는 이 호출의 문맥이 아니라 걸리지 않는다. 시험은 `failedAt`이 비지 않았음을 단언해 문맥이 끊긴 채 통과하지 않게 한다.
 * `callEndMs`는 정리가 그 호출의 끝을 확인하는 시한이고, 시험은 결과를 같은 이름 값으로 기다린다.
 */
export function failingRelayClosesDuring<T>(
  owner: Owner,
  at: (address: string) => boolean,
  call: () => Promise<T>,
  callEndMs: number,
  code = "EBUSY"
) {
  const fault: CloseFault = { code, at, failedAt: [], closing: [] };
  // 제품 호출은 소유자의 획득이다: 등록한 뒤 무장의 문맥에서 시작하고, 호출이 결과 전에 던져도 그 실패를 거절된 결과로 받는다.
  // 무장의 끝은 정리의 첫 동기 단계라 그 뒤에 시작한 닫기는 결함에 걸리지 않는다. 무장 함수는 불린 순간 잡는다.
  const { run } = closeCalls;
  // 호출의 거절은 "중계의 끝을 확인하지 못함"일 수 있어 거절만으로는 끝을 모른다: 남긴 중계의 판정이 진짜 닫기가 모두 닫혔는지로 끝을 확인한다.
  const judged = keptRelaysJudgement(owner, fault, () => result);
  const result = acquireRun(
    owner,
    () =>
      run(
        fault,
        () => {
          try {
            return call();
          } catch (error) {
            return Promise.reject(error);
          }
        },
        owner
      ),
    "the call a relay close fault arms",
    {
      startMs: callEndMs,
      endConfirmedBy: judged,
    }
  );
  return { failedAt: fault.failedAt as readonly string[], result };
}
