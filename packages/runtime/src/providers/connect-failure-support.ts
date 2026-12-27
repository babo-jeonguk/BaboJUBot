// 이 파일은 `node:net`·`node:http`·`node:dns/promises` 대역의 factory가 불러오므로, 이 파일과 이것이 불러오는 모듈 전체는 그 builtin을 형으로만 불러온다.
// 값으로 불러오면 대역이 만들어지기 전에 자기 자신을 기다려 시험이 불러오는 단계에서 멈춘다.
// `node:os` 대역의 factory는 `os-failure-support.ts`만 불러온다: 이 파일이 불러오는 `test-support.ts`가 `node:os`를 값으로 불러온다.
import type * as dnsModule from "node:dns/promises";
import type * as httpModule from "node:http";
import type * as netModule from "node:net";
import path from "node:path";
import { test } from "vitest";
import type { TieredArmingOwner } from "@babojubot/process/call-arming";
import {
  combinedFailure,
  combinedParts,
  failureCode,
  parseIp,
} from "@babojubot/contracts";
import type {
  StageDeadline,
  TieredOwner,
} from "@babojubot/process/test-cleanup";
import { acquireRun, neverAborted } from "@babojubot/process/test-cleanup";
import { callArming } from "@babojubot/process/call-arming";
import { stageTierMs } from "@babojubot/process/test-tiers";

// 닫은 포트에 다시 붙는 실제 연결은 그 사이 다른 프로그램이 그 번호를 잡으면 제품 결함 없이 실패하므로, 연결·서버 경계를 모듈 대역으로 감싼다.
// 아무도 열지 않은 포트는 그 시험만의 자원이 아니므로 결함은 그 시험이 부른 제품 호출의 문맥에 묶는다.
// 결함을 건 동안에도 그 밖의 연결(시험이 띄운 listener, 파일 소켓)은 진짜로 간다.

/** 단계는 소유자가 준 기한 하나를 받아 안의 차례 대기가 그것을 나눠 쓴다. */
export type Owner = TieredArmingOwner & Pick<TieredOwner, "own" | "within">;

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
export function holdsOwner(owner: Pick<TieredOwner, "gate">) {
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
 * fixture는 본문 전에 reset과 끝을 소유자의 정리 사슬에 맡긴다.
 */
export function holdingTest(owner: Owner & Pick<TieredOwner, "gate">) {
  return test.extend<{ holds: Holds }>({
    holds: async ({}, use) => {
      const holding = holdsOwner(owner);
      owner.own(async () => holding.end(), "the test's holds");
      owner.atClose(() => holding.giveUp());
      await use(holding.holds);
    },
  });
}

type RelayCloseDetail =
  | { code: "TWO_CLOSE_PLANS" }
  | { code: "REAL_CLOSE_FAILED"; address: string }
  | { code: "CLOSED_DESPITE_FAULT"; failedAt: string[] };

function relayCloseMessage(detail: RelayCloseDetail) {
  switch (detail.code) {
    case "TWO_CLOSE_PLANS":
      return "a relay server was created while two close plans applied to it";
    case "REAL_CLOSE_FAILED":
      return `the relay server at ${detail.address} did not close`;
    case "CLOSED_DESPITE_FAULT":
      return `the relay close succeeded although the double failed ${detail.failedAt.join(", ")}`;
  }
}

/** 중계 닫기 대역(`failingRelayCloses`·`withRelayClosePlan`)의 판정 실패: 계획 둘, 실제로 닫히지 않은 서버, 실패를 넣었는데 이행한 닫기. */
export class RelayCloseFailure extends Error {
  override readonly name = "RelayCloseFailure";
  readonly code: RelayCloseDetail["code"];
  readonly detail: RelayCloseDetail;
  constructor(detail: RelayCloseDetail, options?: ErrorOptions) {
    super(relayCloseMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

type CloseFailure = { code: string };

export type RelayClosePlanOptions = {
  matches: (address: string) => boolean;
  hold?: Gate;
  onHeld?: (address: string) => void;
  failure?: CloseFailure;
};

type ClosePlan = {
  readonly matches: (address: string) => boolean;
  readonly hold: Gate | undefined;
  readonly onHeld: ((address: string) => void) | undefined;
  readonly failure: CloseFailure | undefined;
  readonly failedAt: string[];
  readonly heldAt: string[];
  readonly closing: Promise<RealClose>[];
};

type CloseTerms = {
  readonly address: string;
  readonly plan: ClosePlan;
  readonly hold: Gate | undefined;
  readonly onHeld: ((address: string) => void) | undefined;
  readonly failure: CloseFailure | undefined;
};

const creationPlans = callArming<ClosePlan>();
const closePlans = callArming<ClosePlan>();

/** 한 서버에 적용되는 계획은 하나다: 만든 호출의 계획이 우선이고, 서로 다른 계획이 둘 다 걸리면 거절한다. */
function resolveClosePlans(
  creation: ClosePlan | undefined,
  call: ClosePlan | undefined
) {
  if (creation && call && creation !== call)
    throw new RelayCloseFailure({ code: "TWO_CLOSE_PLANS" });
  return creation ?? call;
}

function closePlanOf(options: RelayClosePlanOptions): ClosePlan {
  return {
    matches: options.matches,
    hold: options.hold,
    onHeld: options.onHeld,
    failure: options.failure,
    failedAt: [],
    heldAt: [],
    closing: [],
  };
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
    planTargeted = false;
    readonly closePlan = resolveClosePlans(
      creationPlans.current(),
      closePlans.current()
    );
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
      this.planTargeted =
        this.closePlan !== undefined &&
        socket !== undefined &&
        this.closePlan.matches(socket);
      const watching = listenWatchCalls.current();
      const listening = (super.listen as (...args: unknown[]) => this)(...args);
      watching?.watch(address, this);
      return listening;
    }
    override close(callback?: (error?: Error) => void) {
      const plan = resolveClosePlans(this.closePlan, closePlans.current());
      const address = this.listenedAt;
      const matched =
        plan !== undefined &&
        address !== undefined &&
        (plan === this.closePlan ? this.planTargeted : plan.matches(address));
      if (!matched || plan === undefined || address === undefined) {
        this.closeOrHold(undefined, callback);
        return this;
      }
      const terms: CloseTerms = {
        address,
        plan,
        hold: plan.hold,
        onHeld: plan.onHeld,
        failure: plan.failure,
      };
      // 이 결함이 잡은 닫기는 부른 순간 센다(붙잡힌 닫기도). 정리가 그 끝을 기다린 뒤 기록을 읽는다.
      if (terms.failure)
        plan.closing.push(
          new Promise<RealClose>((ended) =>
            this.closeOrHold(terms, callback, ended)
          )
        );
      else this.closeOrHold(terms, callback);
      return this;
    }
    closeOrHold(
      terms: CloseTerms | undefined,
      callback?: (error?: Error) => void,
      ended?: (close: RealClose) => void
    ) {
      if (terms?.hold) {
        const { address, hold, onHeld, plan } = terms;
        plan.heldAt.push(address);
        onHeld?.(address);
        // gate는 풀리기만 한다(거절하지 않음). 거절이 오면 그 원인을 닫기의 실패로 넘긴다.
        hold.until.then(
          () => void this.closeNow(terms, callback, ended),
          (error: unknown) => {
            const failure = new Error("the held close failed", {
              cause: error,
            });
            ended?.({ address, failure });
            callback?.(failure);
          }
        );
        return;
      }
      this.closeNow(terms, callback, ended);
    }
    closeNow(
      terms: CloseTerms | undefined,
      callback?: (error?: Error) => void,
      ended?: (close: RealClose) => void
    ) {
      if (!terms?.failure) {
        super.close(callback);
        return;
      }
      const { address, plan, failure } = terms;
      super.close((error?: Error) => {
        if (!error) plan.failedAt.push(address);
        ended?.(
          error ? { address, failure: error } : { address, closed: true }
        );
        callback?.(error ?? codeError("close failed", failure.code));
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

async function releaseHeld(
  { socket, closed }: ReturnType<typeof heldSocket>,
  deadline: StageDeadline
) {
  if (!socket.destroyed)
    socket.destroy(
      codeError(
        holdsMessage({ code: "GIVEN_UP_AT_RESET", what: "a held connect" }),
        "ECONNABORTED"
      )
    );
  await deadline.within(closed, "HELD_SOCKET_CLOSED");
}

// 시험 파일에서: `vi.mock("node:net", async (importOriginal) => (await import("./connect-failure-support.ts")).failingNet(await importOriginal()))`.
// `http.request`로 붙는 코드면 `node:http`와 `failingHttp`를 건다.
export function failingNet(real: typeof netModule) {
  const passThrough = real.connect as (...args: unknown[]) => netModule.Socket;
  const connect = ((...args: unknown[]) => {
    // 설정과 기록 칸은 불린 순간 잡는다(tests/hoisted-state-at-call).
    const hold = holdConnectCalls.current();
    const refuse = connectCalls.current();
    const watching = dialWatchCalls.current();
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
    if (refused) {
      refuse?.dialed.push(refused.target);
      return failedSocket(real, refused.error);
    }
    const socket = passThrough(...args);
    if (watching && connectTarget(args[0])?.port === watching.port)
      watching.dialed.push(socket);
    return socket;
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
/** 진짜 연결을 바꾸지 않고 만든 소켓만 적는다. */
type DialWatch = { port: number; dialed: netModule.Socket[] };
const dialWatchCalls = callArming<DialWatch>();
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

/** `call`이 `port`로 붙으려 한 소켓들. `localhost`가 두 주소로 풀리면 거부된 시도도 들어 있다. */
export function watchingDialsDuring<T>(
  owner: Owner,
  port: number,
  call: () => T
) {
  const watch: DialWatch = { port, dialed: [] };
  const result = dialWatchCalls.run(watch, call, owner);
  return { dialed: watch.dialed as readonly netModule.Socket[], result };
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

const closeWrapperCode = "relay_folder_kept";

/** 실제 중계 닫기가 알려 준 거절이 이 계획이 넣은 errno를 제품 틀과 원인에 담았는지 본다. */
function isExpectedCloseRefusal(failure: unknown, code: string): boolean {
  const wrappers = combinedParts(failure);
  return (
    wrappers.length > 0 &&
    wrappers.every((wrapper) => {
      if (
        !(wrapper instanceof Error) ||
        failureCode(wrapper) !== closeWrapperCode
      )
        return false;
      const causes = combinedParts(wrapper.cause);
      return (
        causes.length > 0 &&
        causes.every(
          (cause) =>
            cause instanceof Error &&
            failureCode(cause) === code &&
            cause.cause instanceof Error &&
            failureCode(cause.cause) === code
        )
      );
    })
  );
}

function closedAddress(close: RealClose) {
  if ("failure" in close)
    throw new RelayCloseFailure(
      { code: "REAL_CLOSE_FAILED", address: close.address },
      { cause: close.failure }
    );
  return close.address;
}

/** 실제로 닫힌 주소들. 닫기마다 단계로 기다려, 끝나지 않는 닫기가 있어도 먼저 실패한 닫기는 그 단계의 실패로 남는다. */
async function drainRealCloses(plan: ClosePlan, deadline: StageDeadline) {
  const closed: string[] = [];
  const failures: unknown[] = [];
  for (let waited = 0; waited < plan.closing.length;) {
    const pending = plan.closing.slice(waited);
    waited = plan.closing.length;
    const settled = await Promise.allSettled(
      pending.map((closing) =>
        deadline.within(closing.then(closedAddress), "RELAY_REAL_CLOSE")
      )
    );
    for (const close of settled)
      if (close.status === "fulfilled") closed.push(close.value);
      else failures.push(close.reason);
  }
  if (failures.length > 0)
    throw combinedFailure(failures, "the relay servers did not close");
  return closed;
}

/**
 * 지우기는 소유자의 마지막 단계가 모든 놓기·판정이 실패 없이 끝났을 때만 한다. 거절의 모양은 읽지 않는다.
 * 대역이 아무것도 실패시키지 않았는데 거절했거나 실패를 알렸는데 닫기가 이행했으면 맞지 않으므로 던진다(목록은 비고 폴더는 남는다).
 */
function keptRelaysJudgement(
  owner: Owner,
  plan: ClosePlan,
  ending: () => Promise<unknown>
) {
  const kept: string[] = [];
  owner.acquire(
    () => kept,
    { removeFolders: (folders) => folders },
    "the relay folders a close fault kept"
  );
  return async (deadline: StageDeadline) => {
    // 끝의 결과는 이행·거절 그대로 받아 아래에서 판정한다. 기한에 닿았으면 다음 기다림이 그 기한의 실패를 던진다.
    const [settledEnding] = await Promise.allSettled([
      deadline.within(ending(), "RELAY_END_RESULT"),
    ]);
    const closed = await drainRealCloses(plan, deadline);
    if (settledEnding.status === "fulfilled") {
      if (plan.failedAt.length > 0)
        throw new RelayCloseFailure({
          code: "CLOSED_DESPITE_FAULT",
          failedAt: [...plan.failedAt],
        });
      return;
    }
    const endedFailure: unknown = settledEnding.reason;
    const code = plan.failure?.code;
    const addresses = plan.failedAt;
    const expected =
      code !== undefined &&
      addresses.length > 0 &&
      closed.length === addresses.length &&
      closed.every(
        (address) => plan.matches(address) && addresses.includes(address)
      ) &&
      addresses.every((address) => plan.matches(address)) &&
      isExpectedCloseRefusal(endedFailure, code);
    if (!expected) throw endedFailure;
    kept.push(...addresses.map((address) => path.dirname(address)));
  };
}

/** 만든 호출 안에서 만드는 서버들에만 이 close 계획을 묶는다. `matches`는 listen에서 주소를 보고 고른다. */
export function withRelayClosePlan<T>(
  owner: Owner,
  options: RelayClosePlanOptions,
  createOrOpen: () => T
) {
  const plan = closePlanOf(options);
  const result = creationPlans.run(plan, createOrOpen, owner);
  return {
    result,
    failedAt: plan.failedAt as readonly string[],
    heldAt: plan.heldAt as readonly string[],
  };
}

/**
 * `at`에 맞는 중계 서버의 닫기가 실패를 알리게 한다(서버는 실제로 닫힌다). `matches`는 그 시험만의 경로(그 시험이 연 중계의 소켓)를 골라야 한다.
 * `closing`은 그 중계들의 닫기 전부가 끝나는 promise를 돌려준다. 시험이 이미 시작한 닫기면 그 promise를 그대로 준다: hub의 `close`는 남은 중계만 닫는다.
 */
export function failingRelayCloses<T>(
  owner: Owner,
  options: RelayClosePlanOptions,
  createOrOpen: () => T,
  closing: (result: T) => Promise<unknown>
) {
  const plan = closePlanOf({
    ...options,
    failure: options.failure ?? { code: "EBUSY" },
  });
  const result = creationPlans.run(plan, createOrOpen, owner);
  owner.own(
    keptRelaysJudgement(owner, plan, () => closing(result)),
    "the relays a close fault kept"
  );
  return {
    result,
    failedAt: plan.failedAt as readonly string[],
    heldAt: plan.heldAt as readonly string[],
  };
}

/**
 * 앞 시험의 늦은 닫기는 이 호출의 문맥이 아니라 걸리지 않는다. 시험은 `failedAt`이 비지 않았음을 단언해 문맥이 끊긴 채 통과하지 않게 한다.
 * 호출은 신호를 받지 않으므로 취소를 선언하지 않고 cap S로 얻는다.
 */
export function failingRelayClosesDuring<T>(
  owner: Owner,
  matches: (address: string) => boolean,
  call: () => Promise<T>,
  code = "EBUSY"
) {
  const plan = closePlanOf({ matches, failure: { code } });
  const what = "the call a relay close fault arms";
  // 호출의 거절은 "중계의 끝을 확인하지 못함"일 수 있어 거절만으로는 끝을 모른다: 남긴 중계의 판정이 진짜 닫기가 모두 닫혔는지로 끝을 확인한다.
  // 그 판정은 호출보다 먼저 맡겨지고, 시험이 받지 않은 거절은 정리의 실패다(`acquireRun`의 판정).
  const calling: { ended?: Promise<T> } = {};
  const result = closePlans.run(
    plan,
    () =>
      acquireRun(owner, () => (calling.ended = (async () => call())()), what, {
        cap: stageTierMs.step,
        endConfirmedBy: keptRelaysJudgement(
          owner,
          plan,
          async () => calling.ended
        ),
      }),
    owner
  );
  return { failedAt: plan.failedAt as readonly string[], result };
}

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 중계 닫기 결함의 종료 결과를 기다리는 단계. */
    RELAY_END_RESULT: Record<string, never>;
    /** 대역이 실패를 알린 닫기 서버들의 실제 닫힘을 기다리는 단계. */
    RELAY_REAL_CLOSE: Record<string, never>;
    /** 붙잡은 연결이 내는 오류 사건을 기다리는 단계. */
    HELD_SOCKET_ERROR: Record<string, never>;
    /** 붙잡은 연결의 실제 닫힘을 기다리는 단계. */
    HELD_SOCKET_CLOSED: Record<string, never>;
  }
}
