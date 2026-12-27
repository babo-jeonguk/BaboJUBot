import { PassThrough, Writable } from "node:stream";
import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { LaunchedTree, TreeExit } from "@babojubot/process";
import { callArming } from "@babojubot/process/call-arming";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { failureOf, ownedSpy, testFolders } from "@babojubot/process/testing";
import {
  openJsonRpcConnection,
  ProtocolClosed,
  ProtocolRejection,
  ProtocolViolation,
  type PeerMessage,
} from "./json-rpc-connection.ts";
import { runEndMs } from "./process.ts";
import { record } from "./record.ts";
import { providerOwnership } from "./test-folders.ts";
import { loggedDiagnostics } from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 앞서 보낸 프레임을 연결이 모두 처리하기까지. */
    JSON_RPC_FRAMES_HANDLED: Record<string, never>;
    /** 깨진 입력이 닫히기까지. 쓰기의 실패는 그 전에 알려진다. */
    JSON_RPC_INPUT_CLOSED: Record<string, never>;
    /** 연결에 보낸 요청이 끝나기까지. */
    JSON_RPC_REQUEST: Record<string, never>;
  }
}

// 프로그램만 대역이다. 표준 입출력은 실제 스트림이라 쓰기 실패와 프레임의 차례를 시험이 정한다.
type Program = ReturnType<typeof fakeProgram>;
const launches = callArming<Program>();
vi.mock("@babojubot/process", async (original) => {
  const real = (await import("./test-folders.ts")).owningLaunchTree(
    await original<typeof import("@babojubot/process")>()
  );
  return {
    ...real,
    launchTree: (...args: Parameters<typeof real.launchTree>) =>
      launches.current()?.tree ?? real.launchTree(...args),
  };
});
const owner = testFolders({ tier: "quick" });
const providers = providerOwnership(owner);

const brokenPipe = () =>
  Object.assign(new Error("write EPIPE"), { code: "EPIPE" });

function fakeProgram() {
  const received: Record<string, unknown>[] = [];
  const exited = Promise.withResolvers<TreeExit>();
  const stopped = Promise.withResolvers<void>();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let inputBroken = false;
  const exit = () => {
    exited.resolve({ code: 0, signal: null });
    stopped.resolve();
    stdout.end();
    stderr.end();
  };
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, written) {
      if (inputBroken) return written(brokenPipe());
      received.push(record(JSON.parse(chunk.toString())));
      written();
    },
  });
  const tree = {
    pid: undefined,
    lease: "fake",
    stdin,
    stdout,
    stderr,
    started: Promise.resolve({ kind: "running", leaderPid: 1 }),
    supervisorStart: Promise.resolve(undefined),
    exited: exited.promise,
    interrupt() {},
    killLeader() {},
    // 끄기는 프로그램이 끝난 뒤에 답한다. 정리의 시간 상한이 시험의 차례를 바꾸지 못한다.
    stop: () => stopped.promise,
  } satisfies LaunchedTree<Writable, PassThrough>;
  return {
    tree,
    received,
    exit,
    inputClosed: new Promise<void>((resolve) => stdin.once("close", resolve)),
    say: (frame: unknown) => void stdout.write(JSON.stringify(frame) + "\n"),
    breakInput() {
      inputBroken = true;
    },
  };
}

type Header = Parameters<typeof openJsonRpcConnection>[0]["header"];
const headers: Header[] = ["2.0", "omitted"];
/** 그 상대가 쓰는 모양으로 만든다. 표가 머리말을 정했으면 그대로 둔다. */
const framed = (header: Header, frame: object) =>
  header === "2.0" ? { jsonrpc: "2.0", ...frame } : frame;

const barrier = "test/barrier";
function open(
  header: Header,
  options: {
    onRequest?: (message: PeerMessage) => Record<string, unknown> | undefined;
    /** 입력이 깨진 실행은 `broken`으로 끝난다. */
    breaks?: true;
  } = {}
) {
  const program = fakeProgram();
  const notified: PeerMessage[] = [];
  let handled = owner.signal();
  const { connection } = launches.run(
    program,
    () =>
      providers[options.breaks ? "ownBrokenRun" : "ownRun"](() => {
        const connection = openJsonRpcConnection({
          header,
          command: ["fake"],
          args: [],
          cwd: process.cwd(),
          env: {},
          onNotification: (message) => {
            if (message.method === barrier) handled.fire();
            else notified.push(message);
          },
          onRequest: options.onRequest,
        });
        return {
          connection,
          end: () => connection.close(),
          done: connection.done,
        };
      }, runEndMs),
    owner
  );
  owner.atClose(program.exit);
  return {
    connection,
    program,
    notified,
    /** 프레임을 차례로 보내고 연결이 모두 처리할 때까지 기다린다. */
    async says(...frames: object[]) {
      handled = owner.signal();
      for (const frame of frames) program.say(framed(header, frame));
      program.say(framed(header, { method: barrier }));
      await owner.wait(handled.arrived, "JSON_RPC_FRAMES_HANDLED");
    },
    /** 끝나는 때와 결과를 함께 본다. 거절은 값으로 돌려준다. */
    asks(method: string, params: unknown = {}) {
      const state = { settled: false };
      const outcome = awaitedLater(
        owner.step("JSON_RPC_REQUEST", () =>
          connection.request(method, params).then(
            (result) => {
              state.settled = true;
              return { result };
            },
            (error: unknown) => {
              state.settled = true;
              return { error };
            }
          )
        )
      );
      return { state, outcome };
    },
  };
}

describe.each(headers)("frames from a program (header %s)", (header) => {
  it("hands each answer, notification and request to its own place", async () => {
    const asked: PeerMessage[] = [];
    const { program, notified, says, asks } = open(header, {
      onRequest: (message) => {
        asked.push(message);
        return { seen: true };
      },
    });
    const first = asks("first");
    const second = asks("second");
    await says(
      { id: 2, result: null },
      { method: "note", params: { n: 1 }, emittedAtMs: 5 },
      // 상대의 ID는 이쪽 요청의 ID와 같을 수 있다.
      { id: 1, method: "peer/ask", params: { n: 2 } },
      { id: 0, method: "peer/ask" },
      { id: "a-uuid", method: "peer/ask" },
      { id: 1, result: { which: "first" } }
    );
    expect(await first.outcome).toEqual({ result: { which: "first" } });
    expect(await second.outcome).toEqual({ result: {} });
    expect(notified).toEqual([{ method: "note", params: { n: 1 } }]);
    expect(asked).toEqual([
      { method: "peer/ask", params: { n: 2 } },
      { method: "peer/ask", params: {} },
      { method: "peer/ask", params: {} },
    ]);
    expect(program.received).toEqual(
      [
        { id: 1, method: "first", params: {} },
        { id: 2, method: "second", params: {} },
        { id: 1, result: { seen: true } },
        { id: 0, result: { seen: true } },
        { id: "a-uuid", result: { seen: true } },
      ].map((frame) => framed(header, frame))
    );
  });

  it.each([
    ["both result and error", { id: 1, result: {}, error: null }, "bad_answer"],
    ["neither result nor error", { id: 1 }, "bad_answer"],
    ["another version", { id: 1, result: {}, jsonrpc: "1.0" }, "bad_header"],
    ["error null", { id: 1, error: null }, "bad_error"],
    ["error text", { id: 1, error: "no" }, "bad_error"],
    ["error list", { id: 1, error: [] }, "bad_error"],
    ["method null", { id: 1, method: null, result: {} }, "bad_method"],
    ["method empty", { id: 1, method: "", result: {} }, "bad_method"],
    ["method number", { id: 1, method: 0, result: {} }, "bad_method"],
  ] as const)(
    "ends only the request an answer outside the protocol belongs to: %s",
    async (_name, frame, fault) => {
      const { says, asks } = open(header);
      const broken = asks("broken");
      const other = asks("other");
      await says(frame);
      expect(other.state.settled).toBe(false);
      await says({ id: 2, result: { kept: true } });
      expect(await broken.outcome).toEqual({
        error: failureOf(ProtocolViolation, { method: "broken", fault }),
      });
      expect(await other.outcome).toEqual({ result: { kept: true } });
    }
  );

  it.each([
    ["a notification with a result", { method: "note", result: {} }],
    ["a notification with an error", { method: "note", error: {} }],
    ["a notification of another version", { method: "note", jsonrpc: "1.0" }],
    ["a request with a result", { id: 1, method: "peer/ask", result: {} }],
    ["a request with a null id", { id: null, method: "peer/ask" }],
    ["a request with a list id", { id: [1], method: "peer/ask" }],
    ["a request without a method", { id: 1, params: {} }],
    ["a request with a null method", { id: 1, method: null }],
    [
      "a request with a null method and params",
      { id: 1, method: 0, params: 1 },
    ],
    ["a notification without a method", { params: {} }],
    ["a notification with an empty method", { method: " " }],
    ["an answer to a text id", { id: "1", result: {} }],
    ["an answer to an unknown id", { id: 99, result: {} }],
    ["an error without an id", { error: { code: -32700, message: "no" } }],
    ["an error for a null id", { id: null, error: { code: 1, message: "" } }],
  ])("does not use %s, and keeps waiting", async (_name, frame) => {
    const asked: PeerMessage[] = [];
    const { program, notified, says, asks } = open(header, {
      onRequest: (message) => {
        asked.push(message);
        return {};
      },
    });
    const waiting = asks("waiting");
    await says(frame);
    expect(waiting.state.settled).toBe(false);
    await says({ id: 1, result: { which: "real" } });
    expect(await waiting.outcome).toEqual({ result: { which: "real" } });
    expect({ notified, asked }).toEqual({ notified: [], asked: [] });
    expect(program.received).toEqual([
      framed(header, { id: 1, method: "waiting", params: {} }),
    ]);
  });

  it.each([
    ["a list", []],
    ["a list of answers", [{ id: 1, result: {} }]],
    ["null", null],
    ["a text", "answer"],
  ])("does not use a line that is %s", async (_name, line) => {
    const { program, says, asks } = open(header);
    const waiting = asks("waiting");
    program.say(line);
    await says({ id: 1, result: { which: "real" } });
    expect(await waiting.outcome).toEqual({ result: { which: "real" } });
  });

  it("gives a rejection its code only when the error keeps the protocol", async () => {
    const { says, asks } = open(header);
    const answers = [
      { code: -32601, message: "peer words" },
      { code: -32601 },
      { code: "-32601", message: "peer words" },
      { code: -32601, message: { toString: "x" } },
    ];
    const rejected = answers.map(() => asks("refused"));
    await says(...answers.map((error, i) => ({ id: i + 1, error })));
    const errors = await Promise.all(rejected.map((each) => each.outcome));
    expect(errors).toEqual(
      [-32601, undefined, undefined, undefined].map((rpcCode) => ({
        error: failureOf(ProtocolRejection, { method: "refused", rpcCode }),
      }))
    );
  });
});

describe("what a connection says about its program", () => {
  it("answers only whether the program's words match, and never shows them", async () => {
    const warned = ownedSpy(owner, () => vi.spyOn(console, "warn"));
    const { says, asks } = open("2.0");
    const refused = asks("refused");
    const broken = asks("broken");
    const secret = "sk-secret-of-the-peer";
    await says(
      { id: 1, error: { code: 1, message: secret, data: secret } },
      { id: 2, result: secret, error: secret },
      { method: secret, result: secret },
      { id: secret, result: secret }
    );
    const outcomes = [await refused.outcome, await broken.outcome];
    const [rejection] = outcomes;
    if (!(rejection && "error" in rejection))
      throw new Error("the request was not refused");
    if (!(rejection.error instanceof ProtocolRejection)) throw rejection.error;
    expect(rejection.error.peerMessageMatches((text) => text === secret)).toBe(
      true
    );
    expect(rejection.error.peerMessageMatches(() => false)).toBe(false);
    expect(
      inspect([outcomes, warned.mock.calls], { depth: null, showHidden: true })
    ).not.toContain(secret);
  });

  it("names each kind of unused frame once per connection", async () => {
    const warned = ownedSpy(owner, () => vi.spyOn(console, "warn"));
    const { says, asks } = open("2.0", { onRequest: () => undefined });
    const answered = asks("answered");
    await says({ id: 1, result: {} });
    await answered.outcome;
    expect(warned).not.toHaveBeenCalled();
    const unused = [
      // 이미 답을 받은 요청과 보낸 적 없는 요청의 답이다.
      { id: 1, result: {} },
      { id: 99, error: { code: 1, message: "no" } },
      { method: "note", jsonrpc: "1.0" },
      { method: "note", error: {} },
      { id: 7, method: "session/update" },
      { error: { code: -32700, message: "no" } },
    ];
    await says(...unused, ...unused);
    expect(loggedDiagnostics(warned.mock.calls)).toEqual(
      [
        "unexpected_answer",
        "bad_header",
        "mixed_direction",
        "unsupported_request",
        "uncorrelated_error",
      ].map((fault) => ({
        event: "provider.message-not-used",
        fields: { fault },
      }))
    );
  });

  it("tells the program which requests are not supported", async () => {
    const { program, says } = open("2.0", { onRequest: () => undefined });
    await says({ id: "ask", method: "fs/read" });
    expect(program.received).toEqual([
      {
        jsonrpc: "2.0",
        id: "ask",
        error: { code: -32601, message: "Method not supported" },
      },
    ]);
  });

  it("leaves requests unanswered when nothing here takes them, and says so", async () => {
    const warned = ownedSpy(owner, () => vi.spyOn(console, "warn"));
    const { program, says } = open("omitted");
    await says({ id: 1, method: "server/ask" });
    expect(program.received).toEqual([]);
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      {
        event: "provider.message-not-used",
        fields: { fault: "unsupported_request" },
      },
    ]);
  });
});

describe("closing a connection", () => {
  it("ends every waiting request before the program ends, and no late answer changes why", async () => {
    const warned = ownedSpy(owner, () => vi.spyOn(console, "warn"));
    const asked: PeerMessage[] = [];
    const { connection, program, notified, says, asks } = open("2.0", {
      onRequest: (message) => {
        asked.push(message);
        return {};
      },
    });
    const waiting = ["answered", "refused", "broken"].map((method) =>
      asks(method)
    );
    connection.close();
    const closed = {
      error: failureOf(ProtocolClosed, { by: "caller" }),
    };
    expect(await Promise.all(waiting.map((each) => each.outcome))).toEqual([
      closed,
      closed,
      closed,
    ]);
    await says(
      { id: 1, result: {} },
      { id: 2, error: { code: -32000, message: "late" } },
      { id: 3 },
      { id: "late", method: "peer/ask" },
      { method: "note", params: { late: true } }
    );
    expect(asked).toEqual([]);
    expect(notified).toEqual([{ method: "note", params: { late: true } }]);
    // 닫은 뒤에 온 제대로 된 답과 요청은 예상한 일이라 남기지 않는다.
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      { event: "provider.message-not-used", fields: { fault: "bad_answer" } },
    ]);
    expect(await asks("after").outcome).toEqual(closed);
    expect(connection.notify("after")).toBe(false);
    expect(program.received.map((frame) => frame.method)).toEqual([
      "answered",
      "refused",
      "broken",
    ]);
  });

  it("ends the request it could not write at once, and still takes the answer of one already sent", async () => {
    const { connection, program, says, asks } = open("omitted", {
      breaks: true,
    });
    const sent = asks("sent");
    program.breakInput();
    const lost = {
      error: failureOf(ProtocolClosed, { by: "input_failed" }),
    };
    expect(await asks("lost").outcome).toEqual(lost);
    expect(connection.closedBy).toBe("input_failed");
    expect(await asks("after").outcome).toEqual(lost);
    expect(sent.state.settled).toBe(false);
    await says({ id: 1, result: { which: "sent" } });
    expect(await sent.outcome).toEqual({ result: { which: "sent" } });
  });

  it("ends a request already sent with the first cause when the program ends without answering", async () => {
    const { program, says, asks } = open("omitted", { breaks: true });
    const sent = asks("sent");
    program.breakInput();
    await asks("lost").outcome;
    await says();
    expect(sent.state.settled).toBe(false);
    program.exit();
    expect(await sent.outcome).toEqual({
      error: failureOf(ProtocolClosed, { by: "input_failed" }),
    });
  });

  it("takes no new request after an answer to the program could not be written", async () => {
    const { connection, program, says, asks } = open("2.0", {
      breaks: true,
      onRequest: () => ({}),
    });
    program.breakInput();
    await says({ id: "ask", method: "peer/ask" });
    await owner.step("JSON_RPC_INPUT_CLOSED", () => program.inputClosed);
    expect(connection.closedBy).toBe("input_failed");
    expect(await asks("after").outcome).toEqual({
      error: failureOf(ProtocolClosed, { by: "input_failed" }),
    });
  });

  it("ends waiting requests when the program ends by itself", async () => {
    const { program, asks } = open("2.0");
    const waiting = asks("waiting");
    program.exit();
    expect(await waiting.outcome).toEqual({
      error: failureOf(ProtocolClosed, { by: "exited" }),
    });
  });
});
