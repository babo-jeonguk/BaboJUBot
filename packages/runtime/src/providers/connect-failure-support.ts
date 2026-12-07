// 이 파일은 `vi.mock("node:net")`·`vi.mock("node:http")`·`vi.mock("node:dns/promises")` 대역의 factory가 불러온다. 그래서 이 파일과 이
// 파일이 불러오는 모듈 전체(@babojubot/process의 `test-cleanup.ts`·`test-support.ts`·`remove-folder.ts`, @babojubot/contracts,
// `os-failure-support.ts`)는 그 builtin들을 형으로만 불러온다. 값으로 불러오면 대역이 만들어지기 전에 자기 자신을 기다려 시험이
// 불러오는 단계에서 멈춘다. 그 builtin을 값으로 쓰는 시험 도움은 이 경로 밖(`@babojubot/process/testing`의 `test-connect.ts` 등)에
// 둔다. (`node:os` 대역의 factory는 이 파일이 아니라 `os-failure-support.ts`만 불러온다: 이 파일이 불러오는 `test-support.ts`가
// `node:os`를 값으로 불러오기 때문이다.)
import type * as dnsModule from "node:dns/promises";
import type * as httpModule from "node:http";
import type * as netModule from "node:net";
import path from "node:path";
import { test, vi } from "vitest";
import type { ArmingOwner } from "@babojubot/process/call-arming";
import { combinedFailure, parseIp } from "@babojubot/contracts";
import type { Deadline } from "@babojubot/process/test-support";
import {
  neverAborted,
  type ResourceOwner,
} from "@babojubot/process/test-cleanup";
import { callArming } from "@babojubot/process/call-arming";

// 시험이 정한 포트로 가는 연결을 정한 오류로 실패시킨다. 닫은 포트에 다시 붙는 실제 연결은 그 사이 다른 프로그램이 그
// 번호를 잡으면 제품 결함 없이 실패한다(#294 외부 리뷰 2회차 STD-2). 저장소가 OS 호출 실패를 넣는 방식(`vi.mock`의 모듈 대역)으로
// 연결 경계(`net.connect`, `http.request`)를 감싼다. 아무도 열지 않은 포트는 그 시험만의 자원이 아니므로, 결함은 그 시험이 부른
// 제품 호출의 문맥에 묶고(`failingConnectsDuring`) 실패시킨 대상을 그 결함에 남긴다. 그 밖의 연결(시험이 띄운 listener, 파일 소켓)은
// 진짜로 간다.
//
// 시험 파일에서: `vi.mock("node:net", async (importOriginal) => (await import("./connect-failure-support.ts")).failingNet(await importOriginal()))`
// (`http.request`로 붙는 코드면 `node:http`와 `failingHttp`). 결함 무장과 무장이 얻는 것(붙잡은 연결)은 그 시험의 자원 소유자
// (`testFolders()`)가 맡고, 경로로 고른 서버 결함(`serverFaults`)은 그 소유자의 정리 단계로 되돌린다(`resetServerFaults`).
//
// 같은 대역은 서버 경계(`net.createServer`·`http.createServer`)도 감싼다. 정한 파일 소켓 경로에서 듣는 서버의 닫기(`serverFaults`, 그
// 시험이 연 중계의 경로), 그 시험이 부른 호출 안의 듣기(`failingListensDuring`)·닫기(`failingRelayClosesDuring`)가 그 오류로 실패하고,
// 그 호출 안의 듣기를 관찰할 수 있다(`watchingListensDuring`). 객체·prototype의 메서드를 바꾸지 않고 대역이 만든 서버만 다르게
// 답한다. 정한 것이 없으면 진짜 서버와 같다.
//
// 시험이 붙잡는 순간(닫기, 조회)과 콜백 안 기다림은 그 시험의 소유자에 건다(`holds.gate()`·`holds.until`). 소유자는 시험 문맥으로만
// 받는다(`holdingTest(시험 자원의 소유자)`의 `holds`).
// 대역의 붙잡기(`serverFaults.holdClose`)는 `holds.gate()`가 만든 것만 받는다. 대역의 기록 가운데 설정을 읽은 뒤 비동기 콜백에서
// 남기는 것(실패시킨 닫기)은 그 결함을 정한 시험이 소유한다. 부르는 순간 같은 동기 구간에서 남기는 기록만 모듈 칸(`vi.fn`)에 둔다.

/**
 * 시험 자원의 소유자(`testFolders()`): 결함 무장을 맡고(정리의 첫 동기 단계에서 끝냄) 무장의 문맥에서 얻는 것을 받으며, 얻는 것이 없는
 * 정리 단계(판정·기록 확인)를 같은 사슬에 받는다. 단계는 소유자가 준 기한 하나를 받아 안의 차례 대기가 그것을 나눠 쓴다.
 */
export type Owner = ArmingOwner & {
  own(step: (deadline: Deadline) => Promise<unknown>, what?: string): void;
};

const gateBrand: unique symbol = Symbol("gate");
/** 시험이 붙잡은 일을 놓는 gate. 본문이 `open()`으로 열면 `until`이 `"opened"`로 풀린다. */
export type Gate = {
  readonly until: Promise<"opened" | "reset">;
  open(): void;
  readonly [gateBrand]: true;
};

/** 붙잡는 것의 소유자가 정리에서 붙잡힌 기다림을 포기시킬 때의 거절(`giveUp`). 무엇을 포기했는지(`what`)를 밝힌다. 포기하는 자리는 모두 이 문구를 쓴다. */
export function givenUpAtReset(what: string) {
  return new Error(`${what} was given up at the double's reset`);
}

/** 시험이 대역·콜백에서 붙잡는 것: gate와 콜백 안 기다림. 얻는 자리에서 그 소유자에 등록한다. */
export type Holds = {
  gate(): Gate;
  until<T>(event: Promise<T>, what: string): Promise<T>;
  /**
   * 소유자의 지금 상태(읽기만). 시험이 자기 정리가 소유자의 끝보다 먼저 도는지 확인할 때만 본다. 콜백이 이것으로 등록 여부를 가르지
   * 않는다: reset 뒤의 시도는 등록을 시도해야 늦은 시도로 남아 끝이 알린다.
   */
  readonly state: "open" | "givenUp" | "ended";
};

/**
 * 붙잡는 것의 소유자 하나(#286 PR #300 외부 리뷰 2회차 STD-1). 상태는 `"open"` → `"givenUp"`(시험 자원 소유자 정리의 reset) → `"ended"`(시험 수명의
 * 끝)로만 간다. 등록은 `"open"`일 때만 한다. 그 뒤의 시도는 등록하지 않고 곧바로 답하며(기다림은 `givenUpAtReset(what)`으로 거절, gate는 `"reset"`으로 풀림) 늦은 등록 목록에 남는다.
 * - `giveUp()`: 첫 동기 단계에서 등록을 닫고, 등록된 기다림을 `givenUpAtReset(what)`으로 풀고(사건이 오지 않은 채 닿은 것으로 기억),
 *   gate를 `"reset"`으로 연다. 던지지 않고, 여러 번 불러도 된다.
 * - `end()`: 첫 동기 단계에서 `"ended"`로. 아직 등록된 것이 있으면(reset을 거치지 않음) giveUp처럼 푼 뒤, 사건이 오지 않은 기다림과 늦은
 *   등록이 있으면 그 목록으로 던진다. 그 뒤의 시도는 거절만 되고 어디에도 알리지 않는다(알릴 시험이 끝났다).
 */
export function holdsOwner(owner: Pick<ResourceOwner, "gate">) {
  let state: "open" | "givenUp" | "ended" = "open";
  /** 아직 풀리지 않은 gate마다 reset으로 여는 함수. */
  const gates = new Set<() => void>();
  /** 사건이 아직 오지 않은 콜백 안 기다림. */
  const waiting = new Set<{ what: string }>();
  /**
   * 콜백 안 기다림을 reset에서 포기시키는 소유자 gate 하나. 만드는 때 그 소유자에 맡겨져, 본문이 실패해도 그 소유자 정리의 첫 동기
   * 단계에서 열린다.
   */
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
  /** 지금 등록을 받는가. 받지 않으면 그 시도를 늦은 등록으로 남긴다. */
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
     * gate 하나를 만든다. 만드는 순간 그 해제를 소유자에 맡긴다: 본문이 열지 못한 채 시험이 끝나도(본문 실패) 시험 자원 소유자의
     * 정리가 첫 동기 단계에서 `"reset"`으로 연다(`holdingTest`). 그 정리가 hub·중계를 놓는 단계는 그 뒤라 gate에 걸린 닫기보다 먼저
     * 풀린다. 본문의 `open()`과 reset 가운데 먼저 부른 것 하나만 효과가 있다. 붙잡힌 일의 해제일 뿐 그 일의 끝(닫힘) 확인은 그 일의
     * 정리가 따로 한다. 등록이 닫힌 뒤에 만들면 이미 `"reset"`으로 풀린 gate다.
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
     * 콜백(정책 hook, 대역 구현) 안에서 사건 `event`를 기다리는 길. 사건의 결과를 그대로 돌려주고(이행·거절 모두), 사건이 오기 전에
     * 소유자의 reset(`giveUp`, 시험 자원 소유자 정리의 첫 동기 단계)이 오면 `givenUpAtReset(what)`으로 거절한다. reset은 그 시험의
     * hub·중계를 놓는 단계보다 먼저 돌므로 본문이 실패해 사건이 오지 않아도 콜백의 기다림은 시험 뒤에 남지 않는다. reset 뒤에 시작한
     * 기다림은 등록하지 않고 곧바로 거절한다(사건이 이미 왔어도: 거절이 race의 첫 원소다). 사건에는 늘 처리기를 단다(race).
     * 바깥 기다림의 상한은 바깥 기다림만 끝내므로 이 해제를 대신하지 못한다. 콜백은 이것을 시험이 소유한 칸에 `awaitedLater`로 담고 그
     * 칸을 기다린다. 본문은 답을 받은 뒤 답 내용을 단언하기 전에 그 칸을 상한 안에서 받아, 사건으로 풀렸는지(이행) 단언하고 사건의
     * 실패는 그 거절로 받는다. 콜백 안에 상한(`within`)을 두지 않는다: 그 거절이 제품의 정책 읽기 실패(`policy_unavailable`)로 접혀
     * 까닭이 사라진다. 사건이 오지 않은 채 reset에 닿은 기다림과 reset 뒤의 시도는 소유자의 끝(`end`)이 그 이름으로 알린다.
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
      const problems = [
        ...(unended.length > 0
          ? [
              `the test ended while hook waits had not ended: ${unended.join(", ")}`,
            ]
          : []),
        ...(late.length > 0
          ? [`holds began after the double's reset: ${late.join(", ")}`]
          : []),
      ];
      if (problems.length > 0) throw new Error(problems.join("; "));
    },
  };
}

/**
 * 대역이 붙잡는 것(gate·콜백 안 기다림)을 쓰는 시험. 붙잡는 것의 소유자는 그 시험의 문맥(`holds`)으로만 받는다:
 * `const holdsTest = holdingTest(owner)`로 그 파일의 시험 자원 소유자(`testFolders()`)에 묶고 `holdsTest("…", async ({ holds }) => …)`,
 * 표 시험은 `holdsTest.for(표)("…", async (row, { holds }) => …)`. fixture는 본문 전에 그 소유자의 정리 사슬에 둘을 맡긴다.
 * - reset(`giveUp`): 무장의 끝과 함께 정리의 첫 동기 단계에서 등록을 닫고 붙잡은 것을 푼다(그 뒤 hub·중계를 놓는 단계가 gate에 걸리지
 *   않는다).
 * - 끝(`end`): 본문보다 먼저 맡긴 판정이라 본문이 얻은 hub·중계를 놓은 뒤에 돌고, 사건이 오지 않은 기다림과 reset 뒤의 시도를 그
 *   시험의 실패로 알린다.
 * 다른 hook(afterEach·onTestFinished)의 순서에 기대지 않는다.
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

/** 서버 경계의 결함. 정한 것이 없으면 대역이 만든 서버도 진짜와 같다. */
export const serverFaults = {
  /**
   * 파일 소켓 경로로 들은 서버 가운데 그 경로가 `at`에 맞는 서버의 닫기가 실제로 닫은 뒤 이 코드로 실패를 알린다(닫기 콜백의 오류).
   * 포트로 들은 서버는 대상이 아니다. 닫을 것이 없던 서버의 원래 오류(ERR_SERVER_NOT_RUNNING)는 그대로 넘긴다. 결함이 실제로 걸렸는지는
   * 그 결함의 `failedAt`(실패를 알린 닫기의 서버가 들은 주소)으로 확인한다. 기록은 닫기를 부를 때 잡은 결함에 남으므로, 닫기가 reset
   * 뒤에 끝나도 그 결함을 정한 시험의 것으로 남고 다음 시험의 기록에 섞이지 않는다(#286 PR #300 외부 리뷰 2회차 STD-1).
   */
  close: undefined as
    | {
        code: string;
        at: (address: string) => boolean;
        failedAt: string[];
        /**
         * 이 결함이 잡은 닫기마다 그 닫기가 끝나면 진짜 서버 닫기의 결과로 이행하는 것(닫기를 부른 순간 넣는다). 대역이 실패를 알린
         * 닫기도 서버가 실제로 닫혔는지(`closed`)를 여기서 본다. 정리는 이것이 모두 끝난 뒤 `failedAt`을 읽는다.
         */
        closing: Promise<RealClose>[];
      }
    | undefined,
  /**
   * 파일 소켓 경로가 `at`에 맞는 서버의 닫기를 `held`가 풀릴 때까지 미룬다(그 뒤에는 위 `close` 결함까지 그대로). 시험이 닫기가
   * 시작된 뒤의 순간을 상태로 붙잡을 때 쓴다. 미룬 닫기마다 `heldClose`가 그 주소로 불린다.
   */
  holdClose: undefined as
    { at: (address: string) => boolean; held: Gate } | undefined,
  heldClose: vi.fn<(address: string) => void>(),
};

/**
 * 경로로 고른 서버 결함(`serverFaults`)을 시험 시작 전 모양으로 되돌린다. 그 시험 자원 소유자의 정리 단계로 둔다(시험마다 맨 먼저
 * 맡겨 맨 나중에 놓으므로, 버려진 호출과 hub·중계를 놓은 뒤에 되돌린다). 붙잡은 것의 해제와 무장의 끝은 그 소유자가 정리의 첫 동기
 * 단계에서 하고, 붙잡은 연결은 무장을 맡은 소유자가 놓는다.
 */
export function resetServerFaults() {
  serverFaults.close = undefined;
  serverFaults.holdClose = undefined;
  serverFaults.heldClose.mockReset();
}

function codeError(message: string, code: string) {
  return Object.assign(new Error(message), { code });
}

/** `listen`의 첫 인수가 가리키는 파일 소켓 경로: 경로 글자(`listen(path)`)나 옵션의 `path`(`listen({ path })`). 포트로 들으면 없음이다. */
function socketPath(address: unknown): string | undefined {
  if (typeof address === "string") return address;
  if (typeof address === "object" && address !== null && "path" in address)
    return typeof address.path === "string" ? address.path : undefined;
  return undefined;
}

/** 대역이 만드는 서버: `serverFaults`가 정한 듣기·닫기만 실패로 답하고, 그 밖에는 진짜 서버(`Base`)와 같다. */
function faultyServer(Base: typeof netModule.Server) {
  return class extends Base {
    /** 이 서버가 들은 파일 소켓 경로. 닫기 결함의 대상을 고를 때 본다. 포트로 들은 서버는 없음이라 닫기 결함의 대상이 되지 않는다. */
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
    /**
     * 붙잡기(`hold`)가 이 서버를 고르면 미룬 닫기를 알리고(`heldClose`) gate가 풀린 뒤에, 아니면 곧바로 닫는다. 둘 다 닫기를 부른 순간
     * 잡은 칸이다. `ended`는 결함이 센 닫기의 끝을 받는다.
     */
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
    /**
     * 닫기: 부른 순간 잡은 결함(`fault`)이 정한 서버만 실제로 닫은 뒤 그 오류로 실패를 알린다. `ended`는 그 결함이 센 닫기의 끝과
     * 진짜 서버 닫기의 결과를 알린다(기록을 남긴 뒤).
     */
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

/** 대역 서버를 만드는 `createServer`. 인수는 진짜 `createServer`와 같이 받는다(선택 사항, 처리기). */
function creating(Server: typeof netModule.Server) {
  return (...args: ConstructorParameters<typeof netModule.Server>) =>
    new Server(...args);
}

/** 연결 옵션이 가리키는 `{ host, port }`. 포트가 없는 연결(파일 소켓 경로)은 없음이다. */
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

/**
 * `options`가 대역이 불린 순간 잡은 `refuse`의 포트로 가는 연결이면 그 대상과 실패를 돌려준다. 실패는 실제 연결에서 나오는 오류와
 * 같은 모양(`code`·`syscall`)이다. 기록(`dialed`)은 부른 대역이 잡아 둔 것으로 남긴다.
 */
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

/** 연결을 시작하지 않고 `failure`로 끝나는 소켓. 실제 연결 실패처럼 다음 차례에 `error`와 `close`를 낸다. */
function failedSocket(real: typeof netModule, failure: Error) {
  const socket = new real.Socket();
  process.nextTick(() => socket.destroy(failure));
  return socket;
}

/**
 * 붙지 않고 연결 중으로 남는 소켓(`holdingConnectsDuring`). 그 결함의 기록(`fault.held`)에 남기고 `fault.onHeld`를 부른다. 만든
 * 순간부터 닫힘을 듣는다(`closed`). 끊기면 실제 연결 중 소켓처럼 `close`를 낸다.
 */
function heldSocket(real: typeof netModule, fault: HoldConnectFault) {
  const socket = new real.Socket();
  const closed = new Promise<void>((resolve) =>
    socket.once("close", () => resolve())
  );
  fault.held.push(socket);
  fault.onHeld(socket);
  return { socket, closed };
}

/** 붙잡은 연결을 놓는다: 아직 열려 있으면 ECONNABORTED로 끊고, 닫힘(`close`)을 확인한다. */
async function releaseHeld({ socket, closed }: ReturnType<typeof heldSocket>) {
  if (!socket.destroyed)
    socket.destroy(
      Object.assign(givenUpAtReset("a held connect"), { code: "ECONNABORTED" })
    );
  await closed;
}

/**
 * `node:net` 대역: 그 시험이 부른 호출 안에서 정한 포트로 가는 `connect`·`createConnection`을 붙잡거나(`holdingConnectsDuring`)
 * 실패시킨다(`failingConnectsDuring`).
 */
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

/** `node:http` 대역: 정한 포트로 가는 `request`를 그 연결의 실패로 끝낸다(요청은 진짜 ClientRequest가 소켓 오류를 알린다). */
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

/**
 * `node:dns/promises` 대역: 그 시험이 부른 호출 안에서 정한 이름(`answeringNamesDuring`)은 그 주소로 답한다. 답의 모양은 진짜
 * `lookup`과 같다(`all`이면 `{ address, family }` 배열, 아니면 첫 것 하나). 그 밖의 이름은 진짜로 푼다.
 */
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

/** 결함이 잡은 닫기 하나에서 진짜 서버 닫기의 결과: 서버가 실제로 닫혔거나, 닫지 못한 원인. */
type RealClose =
  { address: string; closed: true } | { address: string; failure: unknown };

type CloseFault = NonNullable<(typeof serverFaults)["close"]>;
/** 연결 실패: 그 호출이 이 포트로 붙는 연결을 이 코드로 실패시키고, 실패시킨 대상을 `dialed`에 남긴다. */
type ConnectFault = {
  port: number;
  code: string;
  dialed: { host: unknown; port: number }[];
};
/** 그 시험만의 자원이 아닌 목적지(아무도 열지 않은 포트)로 가는 연결 실패는 그 시험이 부른 제품 호출에 묶는다. */
const connectCalls = callArming<ConnectFault>();
/**
 * 연결 붙잡기: 그 호출이 이 포트로 붙는 연결을 붙지 않은 채 붙잡고(연결 실패보다 먼저 본다), 붙잡은 소켓을 `held`에 남기고 그때마다
 * `onHeld`를 부른다. 포트는 그 시험이 연 listener의 것이지만 이름(host)을 보지 않으므로 그 시험이 부른 제품 호출에 묶는다.
 */
type HoldConnectFault = {
  port: number;
  held: netModule.Socket[];
  onHeld: (socket: netModule.Socket) => void;
};
const holdConnectCalls = callArming<HoldConnectFault>();
/**
 * 이름 풀이: 그 호출이 이 이름을 물으면 이 주소로 답하고, 물은 이름과 옵션을 `looked`에 남기고 그때마다 `onLooked`를 부른다. 이름은
 * 시험마다 다르게 두지만 그 다름에 기대지 않도록 그 시험이 부른 제품 호출에 묶는다.
 */
type NameFault = {
  host: string;
  addresses: string[];
  looked: [host: string, options: unknown][];
  onLooked: () => void;
};
const nameCalls = callArming<NameFault>();
/** 듣기 관찰: 그 호출이 실패시키지 않은 듣기를 시작한 직후(같은 동기 구간) 그 첫 인수와 서버로 부른다. */
const listenWatchCalls = callArming<{
  watch: (address: unknown, server: netModule.Server) => void;
}>();
/** 듣기 결함: 그 호출이 파일 소켓 경로로 듣는 자리 가운데 `at`에 맞는 것을 이 코드로 실패시키고, 실패시킨 주소를 `refused`에 남긴다. */
type ListenFault = {
  code: string;
  at: (address: string) => boolean;
  refused: string[];
};
/**
 * 그 시험만의 경로로 고를 수 없는 듣기 결함(공유 임시 폴더에 무작위 이름으로 생기는 중계 폴더의 소켓)은 그 시험이 부른 제품 호출에
 * 묶는다(`failingListensDuring`).
 */
const listenCalls = callArming<ListenFault>();
/**
 * 그 시험만의 경로로 고를 수 없는 닫기 결함(공유 임시 폴더에 무작위 이름으로 생기는 중계 폴더)은 그 시험이 부른 제품 호출에 묶는다
 * (`failingRelayClosesDuring`). 닫기 대역은 불린 순간 `serverFaults.close`(경로로 고른 결함)가 없으면 이 문맥의 결함을 잡는다.
 */
const closeCalls = callArming<CloseFault>();

/**
 * 제품 호출 `call`(그 시험이 부른 것, 그것이 만든 중계의 처리기 포함)이 `port`로 붙는 연결(`net.connect`·`createConnection`·
 * `http.request`)을 `code`의 연결 오류로 실패시킨다. 실패는 실제 연결에서 나오는 오류와 같은 모양(`code`·`syscall`)이다. 무장은
 * 그 시험의 자원 소유자(`owner`)가 맡는다. 실패시킨 대상(`dialed`)과 호출의 결과를 돌려준다.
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
 * 제품 호출 `call`(그 시험이 부른 것, 그것이 만든 중계의 처리기 포함)이 `port`로 붙는 연결(`net.connect`·`createConnection`)을 붙지
 * 않은 채 붙잡는다(연결 중인 소켓). 그 소켓은 부른 쪽이 끊거나 무장을 맡은 소유자(`owner`)의 정리가 ECONNABORTED로 끊고 닫힘을
 * 확인할 때까지 연결 중으로 남는다. 붙잡을 때마다 `onHeld`를 그 소켓으로 부른다. 무장이 끝난 뒤에는 붙잡지 않는다. 붙잡은 소켓(`held`)과 호출의 결과를
 * 돌려준다. 시험은 `held`로 붙잡기가 그 호출에서 났는지(또는 나지 않았는지) 단언한다.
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

/**
 * 제품 호출 `call`(그 시험이 부른 것, 그것이 만든 중계의 처리기 포함)이 이름 `host`를 물으면(`node:dns/promises`의 `lookup`)
 * `addresses`로 답한다. 물을 때마다 `onLooked`를 부른다. 무장은 `owner`가 맡는다. 물은 이름과 옵션(`looked`)과 호출의 결과를
 * 돌려준다.
 */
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

/**
 * 제품 호출 `call`(그 시험이 부른 것)이 실패시키지 않은 듣기를 시작할 때마다 그 직후(진짜 `listen`을 부른 같은 동기 구간) 그 첫
 * 인수(주소·포트)와 서버로 `watch`를 부른다. 시험이 듣기 시도가 끝나기 전의 순간을 상태로 잡거나 그 서버를 정리에 맡길 때 쓴다.
 * 제품의 `listen` 호출 안에서 불리므로 던지지 않는다. 무장은 `owner`가 맡는다.
 */
export function watchingListensDuring<T>(
  owner: Owner,
  watch: (address: unknown, server: netModule.Server) => void,
  call: () => T
): T {
  return listenWatchCalls.run({ watch }, call, owner);
}

/**
 * 제품 호출 `call`(그 시험이 부른 것)이 파일 소켓 경로로 듣는 자리 가운데 `at`에 맞는 것의 듣기를 `code`의 오류(`error` 이벤트)로
 * 끝낸다(그 서버는 듣지 않는다). 무장은 `owner`(그 시험의 자원 소유자)가 맡는다. 그 호출의 결과(`result`)와 실패시킨 주소(`refused`)를
 * 돌려준다. 시험은 `refused`로 결함이 그 자리에서 났음을 단언한다.
 */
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

/**
 * 결함 `fault`가 잡은 닫기가 모두 끝나기를 기한 안에서 기다리고(기다리는 사이 새로 잡힌 닫기도), 진짜 서버가 모두 닫혔는지 본다. 끝은
 * 중계 닫기의 거절 모양이 아니라 대역이 잡은 진짜 닫기의 결과로 확인한다(#270 기록 5c-1 넘김 ③). 닫히지 않은 서버가 있으면 그 원인과
 * 함께 던진다.
 */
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
 * 결함 `fault`가 실패시킨 닫기의 정리를 그 시험의 자원 소유자(`owner`)에 맡긴다. 이 도움은 폴더를 지우지 않는다: 판정 단계 하나와,
 * 지울 폴더 목록을 담은 획득 하나(`{ removeFolders }`)를 등록한다. 지우기는 소유자의 마지막 단계가 모든 놓기·판정이 실패 없이 끝났을
 * 때만 한다(그 시험의 다른 획득 확인이나 놓기가 실패하면 남긴다).
 * 판정은 소유자가 준 기한 하나 안에서 `ending`(그 중계들의 닫기 전부, 또는 결함을 건 제품 호출의 끝)의 결과를 받고, 결함이 잡은 진짜
 * 닫기가 모두 닫혔는지 확인한다(`confirmRealCloses`). 닫기가 거절됐고 대역이 실패를 알린 닫기가 있으면 그 주소의 폴더를 목록에 넣는다.
 * 거절의 모양은 읽지 않는다. 대역이 아무것도 실패시키지 않았는데 거절했거나, 대역이 실패를 알렸는데 닫기가 이행했다면 맞지 않으므로
 * 던진다. 던지면 목록은 비어 있고 폴더는 남는다. `ending`의 거절은 기한 안의 단계 실패로 남아, 그 뒤 기한이 지나도 기한 실패와 함께
 * 드러난다(#270 기록 7333373901).
 */
function ownKeptRelays(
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
  owner.own(async (deadline) => {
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
  }, "the relays a close fault kept");
}

/**
 * `at`에 맞는 중계 서버의 닫기가 실패를 알리게 하고(`serverFaults.close`, 서버는 실제로 닫힌다), 그 실패로 중계가 남긴 폴더를
 * 소유자의 정리(`ownKeptRelays`: 판정 단계와 지울 폴더 목록, 지우기는 소유자의 마지막 단계)로 맡긴다. `at`은 그 시험만의 경로(그 시험이 연 중계의 소켓)를 골라야 한다. `closing`은 그 중계들의
 * 닫기 전부가 끝나는 promise를 돌려준다(시험이 이미 시작한 닫기면 그 promise를 그대로: 중계의 `close`는 한 번이라 다시 불러도 같은
 * 결과지만, hub의 `close`는 남은 중계만 닫으므로 시험이 부른 것을 넘긴다). 대역이 실패를 알린 주소(`failedAt`, 이 결함이 소유한
 * 기록)를 돌려준다.
 */
export function failingRelayCloses(
  owner: Owner,
  at: (address: string) => boolean,
  closing: () => Promise<unknown>,
  code = "EBUSY"
) {
  const fault: CloseFault = { code, at, failedAt: [], closing: [] };
  serverFaults.close = fault;
  ownKeptRelays(owner, fault, closing);
  return { failedAt: fault.failedAt as readonly string[] };
}

/**
 * 제품 호출 `call`(그 시험이 부른 것)이 연 중계 가운데 `at`에 맞는 서버의 닫기만 실패를 알리게 한다(`closeCalls`의 문맥). 중계 폴더가
 * 공유 임시 폴더에 무작위 이름으로 생겨 그 시험만의 경로로 고를 수 없을 때 쓴다: 앞 시험의 늦은 닫기는 이 호출의 문맥이 아니라 걸리지
 * 않는다. 그 호출의 결과(`result`, 정리가 끝을 기다림)와 대역이 실패를 알린 주소(`failedAt`)를 돌려준다. 시험은 `failedAt`이 비지
 * 않았음을 단언해 문맥이 끊긴 채 통과하지 않게 한다. `callEndMs`는 그 호출이 끝나기까지의 상한이다: 정리가 그 끝을 확인하는 시한이고,
 * 시험은 결과를 같은 이름 값으로 기다린다(소유자는 그보다 긴 기다림을 거절한다).
 */
export function failingRelayClosesDuring<T>(
  owner: Owner,
  at: (address: string) => boolean,
  call: () => Promise<T>,
  callEndMs: number,
  code = "EBUSY"
) {
  const fault: CloseFault = { code, at, failedAt: [], closing: [] };
  // 제품 호출은 소유자의 획득이다: 등록한 뒤 무장의 문맥에서 시작하고, 정리는 그 끝을 상한 안에서 확인한다(놓을 것 없이 끝나기만
  // 하면 된다). 호출이 결과를 돌려주기 전에 던져도 그 실패를 거절된 결과로 받는다. 판정 단계는 그 결과를 받아 주입한 실패와 맞는지
  // 본다(`ownKeptRelays`). 무장의 끝(`run`이 소유자에 맡김)은 정리의 첫 동기 단계라, 그 뒤에 시작한 닫기는 결함에 걸리지 않는다.
  // 무장 함수는 불린 순간 잡는다(획득의 시작은 콜백이라 모듈 칸을 거기서 찾지 않는다).
  const { run } = closeCalls;
  const result = owner.acquire(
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
    "ends by itself",
    "the call a relay close fault arms",
    {
      startMs: callEndMs,
      // 호출의 거절은 "중계의 끝을 확인하지 못함"일 수 있어 거절만으로는 끝을 모른다: 대역이 잡은 진짜 닫기가 모두 닫혔는지로 끝을
      // 확인한다. 시험이 받지 않은 거절은 끝을 확인해도 원인과 함께 알린다(`acquireRun`과 같은 규칙).
      failedStart: async (failure, deadline, { received }) => {
        await confirmRealCloses(fault, deadline);
        if (!received)
          throw new Error(
            "the call a relay close fault arms failed and the test did not take its failure",
            { cause: failure }
          );
      },
    }
  );
  ownKeptRelays(owner, fault, () => result);
  return { failedAt: fault.failedAt as readonly string[], result };
}
