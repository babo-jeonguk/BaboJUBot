import { realClock, type Clock } from "@babojubot/process";
import { z } from "zod";
import { fieldsOf } from "@babojubot/contracts";
import { isAuthProblem } from "./host-cli.ts";
import { startProcess } from "./start-process.ts";
import { diagnostic } from "@babojubot/contracts/diagnostic";

// 이 연결은 결과를 모르는 요청을 다시 보내지 않는다. 그런 판단과 시한은 부르는 쪽이 정한다.

export const methodNotFound = -32601;
export const invalidParams = -32602;
/** 규약이 정한 뜻이 로그인일 수 없는 코드. 이런 거절의 글에는 요청이 보낸 값(모델 이름 등)이 되돌아와 섞인다. */
const neverForLogin = new Set<number | undefined>([
  methodNotFound,
  invalidParams,
]);

/** 상대가 요청을 거절했다. 상대의 글에는 계정·자격 증명이 섞일 수 있어 꺼내지 못하고 물어보기만 한다. */
export class ProtocolRejection extends Error {
  override readonly name = "ProtocolRejection";
  readonly code = "REQUEST_REJECTED";
  readonly method: string;
  /** 규약에 맞는 오류 객체에만 있다. */
  readonly rpcCode: number | undefined;
  readonly #peerMessage: string;
  constructor(
    method: string,
    peer: { rpcCode: number | undefined; message: string }
  ) {
    super(`The program rejected ${method} (code ${peer.rpcCode ?? "unknown"})`);
    this.method = method;
    this.rpcCode = peer.rpcCode;
    this.#peerMessage = peer.message;
  }
  peerMessageMatches(test: (text: string) => boolean): boolean {
    return test(this.#peerMessage);
  }
}

/** 거절을 로그인 문제로 읽는 하나뿐인 규칙. */
export const refusedForLogin = (error: unknown): boolean =>
  error instanceof ProtocolRejection &&
  !neverForLogin.has(error.rpcCode) &&
  error.peerMessageMatches(isAuthProblem);

/** 거절도 성공도 아니다. 연결은 그대로이며 닫을지는 부르는 쪽이 정한다. */
export class ProtocolTimeout extends Error {
  override readonly name = "ProtocolTimeout";
  readonly code = "REQUEST_TIMED_OUT";
  readonly method: string;
  constructor(method: string) {
    super(`The program did not answer ${method} in time`);
    this.method = method;
  }
}

/** `caller`는 이쪽이 닫음, `input_failed`는 더는 쓸 수 없음, `exited`는 프로그램의 출력까지 끝남. */
export type ClosedBy = "caller" | "input_failed" | "exited";

export class ProtocolClosed extends Error {
  override readonly name = "ProtocolClosed";
  readonly code = "CONNECTION_CLOSED";
  readonly by: ClosedBy;
  constructor(by: ClosedBy, options?: ErrorOptions) {
    super(`The connection to the program is closed (${by})`, options);
    this.by = by;
  }
}

/** 규약 밖 프레임의 종류. 로그와 실패에는 이 이름만 남긴다. */
type FrameFault =
  | "not_an_object"
  | "bad_header"
  | "bad_method"
  | "bad_id"
  | "mixed_direction"
  | "bad_answer"
  | "bad_error"
  | "uncorrelated_error";

type ProtocolFault =
  FrameFault | "protocol_version" | "session_id" | "thread_id" | "turn_id";

/** 성공도 거절도 아니라 판정할 수 없는 답이다. */
export class ProtocolViolation extends Error {
  override readonly name = "ProtocolViolation";
  readonly code = "OUTSIDE_PROTOCOL";
  readonly method: string;
  readonly fault: ProtocolFault;
  constructor(method: string, fault: ProtocolFault) {
    super(`The program answered ${method} outside the protocol (${fault})`);
    this.method = method;
    this.fault = fault;
  }
}

export type PeerMessage = { method: string; params: Record<string, unknown> };

type Header = "2.0" | "omitted";
type Outcome =
  | { kind: "result"; value: Record<string, unknown> }
  | { kind: "error"; rpcCode: number | undefined; message: string };
type Frame =
  | { kind: "answer"; id: number; outcome: Outcome }
  | { kind: "notification"; message: PeerMessage }
  | { kind: "request"; id: number | string; message: PeerMessage }
  /** `answerTo`는 이쪽 요청의 답인 것이 분명할 때만 있다. */
  | { kind: "fault"; fault: FrameFault; answerTo?: number };

const objectSchema = z.record(z.string(), z.unknown());
const methodSchema = z.string().refine((name) => name.trim().length > 0);
const peerIdSchema = z.union([z.int(), z.string()]);
const errorSchema = z.object({ code: z.int(), message: z.string() });

function headerFits(frame: Record<string, unknown>, header: Header): boolean {
  switch (header) {
    case "2.0":
      return frame.jsonrpc === "2.0";
    case "omitted":
      return !Object.hasOwn(frame, "jsonrpc") || frame.jsonrpc === "2.0";
  }
}

/** 상대가 보낸 요청이나 알림. */
function peerFrame(
  frame: Record<string, unknown>,
  method: string,
  header: Header
): Frame {
  if (Object.hasOwn(frame, "result") || Object.hasOwn(frame, "error"))
    return { kind: "fault", fault: "mixed_direction" };
  if (!headerFits(frame, header)) return { kind: "fault", fault: "bad_header" };
  const message = { method, params: fieldsOf(frame.params) };
  if (!Object.hasOwn(frame, "id")) return { kind: "notification", message };
  const id = peerIdSchema.safeParse(frame.id);
  return id.success
    ? { kind: "request", id: id.data, message }
    : { kind: "fault", fault: "bad_id" };
}

/** 상대의 요청·알림이 먼저다. 상대의 ID는 이쪽 요청의 ID와 같을 수 있어 `method`가 있으면 답으로 보지 않는다. */
function classify(raw: unknown, header: Header): Frame {
  const object = objectSchema.safeParse(raw);
  if (!object.success) return { kind: "fault", fault: "not_an_object" };
  const frame = object.data;
  const has = (key: string) => Object.hasOwn(frame, key);
  const answers = has("result") || has("error");
  const method = methodSchema.safeParse(frame.method);
  if (method.success) return peerFrame(frame, method.data, header);
  // `method`가 잘못됐거나 `params`가 있으면 상대의 요청이었을 수 있다. 답의 자리가 있을 때만 답으로 본다.
  if (has("params") || (has("method") && !answers))
    return { kind: "fault", fault: "bad_method" };
  if (typeof frame.id !== "number")
    return {
      kind: "fault",
      fault:
        has("error") && (frame.id === undefined || frame.id === null)
          ? "uncorrelated_error"
          : "bad_id",
    };
  const id = frame.id;
  const broken = (fault: FrameFault): Frame => ({
    kind: "fault",
    fault,
    answerTo: id,
  });
  if (has("method")) return broken("bad_method");
  if (!headerFits(frame, header)) return broken("bad_header");
  if (has("result") === has("error")) return broken("bad_answer");
  if (has("result"))
    return {
      kind: "answer",
      id,
      outcome: { kind: "result", value: fieldsOf(frame.result) },
    };
  const error = objectSchema.safeParse(frame.error);
  if (!error.success) return broken("bad_error");
  // 코드나 글이 규약과 다른 오류 객체는 코드 없는 거절이다. 미지원 답(-32601)의 근거로 쓰이지 않는다.
  const wellFormed = errorSchema.safeParse(error.data);
  const { message } = error.data;
  return {
    kind: "answer",
    id,
    outcome: {
      kind: "error",
      rpcCode: wellFormed.success ? wellFormed.data.code : undefined,
      message: typeof message === "string" ? message : "",
    },
  };
}

export type JsonRpcLaunch = Omit<
  Parameters<typeof startProcess>[0],
  "onFrame" | "clock"
>;

export type AnswerLimit = { timeoutMs?: number };

/** 여러 요청이 시한 하나를 나눠 쓴다. 부를 때마다 남은 시간을 돌려준다. */
export function remainingOf(clock: Clock, limitMs: number) {
  const deadline = clock.now() + limitMs;
  return () => ({ timeoutMs: deadline - clock.now() });
}

/** 프로그램 하나를 띄워 표준 입출력으로 JSON-RPC를 주고받는다. 끝은 `done`이 알린다. */
export function openJsonRpcConnection({
  header,
  onNotification,
  onRequest,
  clock = realClock,
  ...launch
}: JsonRpcLaunch & {
  /** `omitted`는 `jsonrpc` 머리말을 쓰지 않는 상대다. 적어 보내면 "2.0"만 받는다. */
  header: Header;
  /** 프레임 처리 순서 안에서 부르므로 다음 요청을 기다리지 말고 곧 돌아와야 한다. 닫은 뒤에도 출력이 끝날 때까지 부른다. */
  onNotification?: (message: PeerMessage) => void;
  /** 답의 `result`를 돌려준다. `undefined`면 지원하지 않는 요청이라고 답한다. 넘기지 않으면 상대의 요청에 답하지 않는다. */
  onRequest?: (message: PeerMessage) => Record<string, unknown> | undefined;
  /** 요청의 시한만 잰다. 프로세스 정리 타이머에는 넘기지 않는다. */
  clock?: Clock;
}) {
  const pending = new Map<
    number,
    {
      method: string;
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: unknown) => void;
      timer: unknown;
    }
  >();
  let sequence = 0;
  /** 새 요청을 받지 않게 된 첫 까닭. */
  let closedBy: ClosedBy | undefined;
  const reported = new Set<string>();
  const dropped = (
    fault: FrameFault | "unsupported_request" | "unexpected_answer"
  ) => {
    if (reported.has(fault)) return;
    reported.add(fault);
    diagnostic(
      "warn",
      "provider.message-not-used",
      "a message from the program was not used",
      { fields: { fault } }
    );
  };
  const take = (id: number) => {
    const waiter = pending.get(id);
    if (!waiter) return undefined;
    pending.delete(id);
    clock.clearTimeout(waiter.timer);
    return waiter;
  };
  const closeAll = (by: ClosedBy) => {
    closedBy ??= by;
    for (const id of [...pending.keys()])
      take(id)?.reject(new ProtocolClosed(closedBy));
  };
  /** 쓰지 못한 요청만 바로 끝낸다. 이미 나간 요청의 답은 아직 올 수 있다. */
  const inputLost = (id: number | undefined, options?: ErrorOptions) => {
    closedBy ??= "input_failed";
    if (id !== undefined)
      take(id)?.reject(new ProtocolClosed("input_failed", options));
  };
  const write = (frame: Record<string, unknown>, ownId?: number) => {
    if (closedBy !== undefined) return false;
    const sent = child.write(
      header === "2.0" ? { jsonrpc: "2.0", ...frame } : frame,
      (cause) => inputLost(ownId, { cause })
    );
    if (!sent) inputLost(ownId);
    return sent;
  };
  const settle = (id: number, outcome: Outcome) => {
    const waiter = take(id);
    if (!waiter) {
      // 닫으면서 끝낸 요청의 답은 뒤늦게 올 수 있다.
      if (closedBy === undefined) dropped("unexpected_answer");
      return;
    }
    switch (outcome.kind) {
      case "result":
        return waiter.resolve(outcome.value);
      case "error":
        return waiter.reject(new ProtocolRejection(waiter.method, outcome));
    }
  };
  const answerPeer = (id: number | string, message: PeerMessage) => {
    if (closedBy !== undefined) return;
    if (!onRequest) return dropped("unsupported_request");
    const result = onRequest(message);
    if (result) return void write({ id, result });
    // 처리하지 않는 요청을 열어 두면 상대의 턴이 끝나지 않는다.
    dropped("unsupported_request");
    write({
      id,
      error: { code: methodNotFound, message: "Method not supported" },
    });
  };
  const child = startProcess({
    ...launch,
    // 나눠 주기만 하고 곧 돌아온다. 다음 요청은 이 순서 밖에서 기다린다(교착 방지).
    onFrame: async (raw) => {
      const frame = classify(raw, header);
      switch (frame.kind) {
        case "answer":
          return settle(frame.id, frame.outcome);
        case "notification":
          return onNotification?.(frame.message);
        case "request":
          return answerPeer(frame.id, frame.message);
        case "fault": {
          dropped(frame.fault);
          if (frame.answerTo === undefined) return;
          const waiter = take(frame.answerTo);
          waiter?.reject(new ProtocolViolation(waiter.method, frame.fault));
        }
      }
    },
  });
  // 정리 완료(`done`)를 기다리지 않고 대기를 바로 끝낸다.
  void child.exited.then(() => closeAll("exited"));
  return {
    /** 답의 객체를 돌려준다. `timeoutMs`가 0 이하면 보내지 않고 시간 초과로 끝낸다. */
    request(method: string, params: unknown, { timeoutMs }: AnswerLimit = {}) {
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        if (closedBy !== undefined) return reject(new ProtocolClosed(closedBy));
        if (timeoutMs !== undefined && !(timeoutMs > 0))
          return reject(new ProtocolTimeout(method));
        const id = ++sequence;
        // 보내기 전에 등록한다. 응답이 아무리 빨라도 짝을 잃지 않는다.
        pending.set(id, {
          method,
          resolve,
          reject,
          timer:
            timeoutMs === undefined
              ? undefined
              : clock.setTimeout(
                  () => take(id)?.reject(new ProtocolTimeout(method)),
                  timeoutMs
                ),
        });
        try {
          write({ id, method, params }, id);
        } catch (error) {
          // 직렬화할 수 없는 값은 프로그램에 닿지 않았다. 연결은 그대로 두고 그 원인으로 이 요청만 실패시킨다.
          take(id)?.reject(error);
        }
      });
    },
    /** 답을 기다리지 않는 요청. 보낸 뒤 곧 연결을 닫을 때 쓴다. */
    send(method: string, params: unknown) {
      return write({ id: ++sequence, method, params });
    },
    notify(method: string, params?: unknown) {
      return write(params === undefined ? { method } : { method, params });
    },
    close() {
      closeAll("caller");
      child.end();
    },
    get closedBy() {
      return closedBy;
    },
    done: child.done,
  };
}
