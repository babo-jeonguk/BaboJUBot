import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runtimeFakes } from "./fake-programs-support.ts";
import { openCodexConnection } from "./codex-connection.ts";
import {
  ProtocolClosed,
  ProtocolRejection,
  ProtocolTimeout,
  type PeerMessage,
} from "./json-rpc-connection.ts";
import { defaultTimeouts } from "./codex.ts";
import { testFolders, needs } from "@babojubot/process/testing";
import { acquireLifelines } from "@babojubot/process/lifelines";
import { awaitedLater, lifelineHolder } from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
import { runEndMs } from "./process.ts";
import { providerOwnership } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 연결 시험 폴더가 만들어지기까지. */
    CODEX_CONNECTION_FOLDER: Record<string, never>;
    /** 연결 시험의 파일 쓰기. */
    CODEX_CONNECTION_IO: Record<string, never>;
    /** 프로그램이 준비 문구를 알리기까지. */
    CODEX_CONNECTION_READY: Record<string, never>;
    /** 프로그램이 자식을 알리기까지. */
    CODEX_CONNECTION_CHILD: Record<string, never>;
    /** 연결에 보낸 요청의 답을 기다리기까지. */
    CODEX_CONNECTION_REQUEST: Record<string, never>;
    /** 연결의 initialize가 답하기까지. */
    CODEX_CONNECTION_INITIALIZE: Record<string, never>;
    /** 연결의 프로그램이 끝나기까지. */
    CODEX_CONNECTION_END: Record<string, never>;
    /** 둘째 요청의 답을 지난 peer의 알림이 오기까지. */
    CODEX_CONNECTION_ANSWER_SEEN: Record<string, never>;
    /** 요청의 시한 타이머가 걸리기까지. */
    CODEX_CONNECTION_REQUEST_LIMIT: Record<string, never>;
  }
}

// 합성 peer(replay.mjs)로 응답·종료를 정한다. 모델·네트워크는 쓰지 않는다.
// 띄운 트리는 모두 공용 실행 경계 대역(`owningLaunchTree`)이 띄운 직후 그 실제 끄기를 폴더 정리에 맡긴다.
vi.mock("@babojubot/process", async (original) =>
  (await import("./test-folders.ts")).owningLaunchTree(await original())
);
const owner = testFolders({ tier: "process" });
const fake = runtimeFakes(owner);
const providers = providerOwnership(owner);
/**
 * 연결의 끝은 `ownRun`이 판정한다(`broken`이면 정리 실패).
 * 일부러 `broken`으로 끝나는 장면은 `providers.ownBrokenRun`을 넘기고, 프로그램과 감독 실행기의 끝은 경계 대역이 맡은 실제 끄기가 확인한다.
 */
function openOwned(
  options: Parameters<typeof openCodexConnection>[0],
  own: typeof providers.ownRun = providers.ownRun
) {
  return own(() => {
    const connection = openCodexConnection(options);
    return { connection, end: () => connection.close(), done: connection.done };
  }, runEndMs).connection;
}
/** 그룹을 떠난 자식을 남기는 프로그램의 연결. macOS의 실행기는 그것을 끄지 않아 끄기가 남았다는 답으로 끝난다. */
const openLeaving = (options: Parameters<typeof openCodexConnection>[0]) =>
  process.platform === "darwin"
    ? providers.treeScene({ expectStop: "TREE_LEFT" }, () =>
        openOwned(options, providers.ownBrokenRun)
      )
    : openOwned(options);
type Connection = ReturnType<typeof openOwned>;
/** 기다림은 모두 소유 단계가 맡고, 실패는 그 단계 이름으로 드러난다. */
function answered(
  connection: Connection,
  method: string,
  params: unknown = {},
  options: { timeoutMs: number } = { timeoutMs: defaultTimeouts.request }
) {
  return owner.step("CODEX_CONNECTION_REQUEST", () =>
    connection.request(method, params, options)
  );
}
function refused(
  connection: Connection,
  method: string,
  params: unknown = {},
  options: { timeoutMs: number } = { timeoutMs: defaultTimeouts.request }
) {
  return owner.rejection(
    owner.acquire(
      () => connection.request(method, params, options),
      "ends by itself",
      `the ${method} request`
    ),
    "CODEX_CONNECTION_REQUEST"
  );
}
function initialized(
  connection: Connection,
  options: { timeoutMs: number } = { timeoutMs: defaultTimeouts.request }
) {
  return owner.step("CODEX_CONNECTION_INITIALIZE", () =>
    connection.initialize(options)
  );
}
function ended(connection: Connection) {
  return owner.step("CODEX_CONNECTION_END", () => connection.done);
}
// 프로그램이 남긴 자식은 연결을 쥐고 돈다. 끝은 번호가 아니라 연결의 닫힘으로 보고, 시험이 끄지 못한 것은 정리가 연결이 열려 있음을
// 본 직후에만 그 번호로 끈다(`lifelineHolder`). 끝난 번호는 다른 프로그램에 다시 쓰일 수 있다.
let leftCount = 0;
/**
 * 자식은 연결을 쥔 뒤 넷째 핸들에 한 줄을 쓰고, 프로그램은 그 줄을 받은 뒤에 자식을 알린다.
 * 그래야 프로그램이 곧 끝나 자식이 함께 꺼져도 그 끝이 연결 닫힘으로 보인다.
 */
function leftChild(
  root: string,
  lifelines: Awaited<ReturnType<typeof acquireLifelines>>
) {
  const name = `left-child-${++leftCount}`;
  const held = lifelineHolder(
    lifelines,
    name,
    path.join(root, `${name}.pid`),
    'require("node:fs").writeSync(3, "connected\\n");'
  );
  return {
    name,
    script: `${held.code} setInterval(() => {}, 1000);`,
    end: held.end,
  };
}
async function peer(
  steps: unknown[],
  clock?: ReturnType<typeof manualClock>,
  onNotification?: (message: PeerMessage) => void
) {
  const root = await owner.within(
    owner.make("codex-connection-"),
    "CODEX_CONNECTION_FOLDER"
  );
  const file = path.join(root, "peer.json");
  await owner.step("CODEX_CONNECTION_IO", () =>
    writeFile(file, JSON.stringify({ steps }))
  );
  return openOwned({
    command: fake("replay.mjs"),
    args: [file],
    cwd: root,
    env: { PATH: process.env.PATH },
    ...(clock ? { clock } : {}),
    ...(onNotification ? { onNotification } : {}),
  });
}

describe("a Codex app-server connection", () => {
  it("matches each response to its own request whatever the order, and ignores duplicate and unknown ids", async () => {
    const connection = await peer([
      { input: { id: 1, method: "first" } },
      { input: { id: 2, method: "second" } },
      { frame: { id: 2, result: { which: "second" } } },
      { frame: { id: 99, result: { which: "unknown" } } },
      { frame: { id: 1, result: { which: "first" } } },
      { frame: { id: 2, result: { which: "duplicate" } } },
      { input: { id: 3, method: "third" } },
      { frame: { id: 3, result: { which: "third" } } },
    ]);
    const first = awaitedLater(answered(connection, "first"));
    const second = answered(connection, "second");
    expect(await second).toEqual({ which: "second" });
    expect(await first).toEqual({ which: "first" });
    expect(await answered(connection, "third")).toEqual({ which: "third" });
    connection.close();
    await ended(connection);
  });

  it("passes an explicit error as a rejection and keeps the connection open", async () => {
    const connection = await peer([
      { input: { id: 1, method: "refused" } },
      { frame: { id: 1, error: { code: -32600, message: "no" } } },
      { input: { id: 2, method: "next" } },
      { frame: { id: 2, result: {} } },
    ]);
    expect(await refused(connection, "refused")).toBeInstanceOf(
      ProtocolRejection
    );
    expect(connection.closed).toBe(false);
    expect(await answered(connection, "next")).toEqual({});
    connection.close();
    await ended(connection);
  });

  it("fails a request it cannot write with that error and keeps the connection open", async () => {
    // 쓰지 못한 요청(직렬화할 수 없는 값)은 프로그램에 닿지 않았으므로 연결이 닫힌 것이 아니다.
    const connection = await peer([
      { input: { id: 2, method: "next" } },
      { frame: { id: 2, result: {} } },
    ]);
    expect(
      await refused(connection, "unwritable", { size: 1n })
    ).toBeInstanceOf(TypeError);
    expect(connection.closed).toBe(false);
    expect(await answered(connection, "next")).toEqual({});
    connection.close();
    await ended(connection);
  });

  it("times a request out without closing, and a late answer does not complete the next request", async () => {
    const clock = manualClock();
    const nextAnswered = owner.signal();
    const connection = await peer(
      [
        { input: { id: 1, method: "slow" } },
        { input: { id: 2, method: "next" } },
        { frame: { id: 1, result: { which: "late" } } },
        { frame: { id: 2, result: { which: "next" } } },
        { frame: { method: "next-answered", params: {} } },
      ],
      clock,
      () => nextAnswered.fire()
    );
    const slow = awaitedLater(refused(connection, "slow"));
    await owner.step("CODEX_CONNECTION_REQUEST_LIMIT", () =>
      clock.whenScheduled(defaultTimeouts.request)
    );
    clock.advance(defaultTimeouts.request);
    expect(await slow).toBeInstanceOf(ProtocolTimeout);
    expect(connection.closed).toBe(false);
    const next = awaitedLater(answered(connection, "next"));
    await owner.wait(nextAnswered.arrived, "CODEX_CONNECTION_ANSWER_SEEN");
    clock.advance(defaultTimeouts.request);
    expect(await next).toEqual({ which: "next" });
    connection.close();
    await ended(connection);
  });

  it("does not send a request whose time is already up", async () => {
    // replay.mjs ends with code 23 if the first line it reads is not this one.
    const connection = await peer([
      { input: { id: 1, method: "sent" } },
      { frame: { id: 1, result: {} } },
    ]);
    expect(
      await refused(connection, "never", {}, { timeoutMs: 0 })
    ).toBeInstanceOf(ProtocolTimeout);
    expect(await answered(connection, "sent")).toEqual({});
    connection.close();
    expect((await ended(connection)).code).toBe(0);
  });

  it("on close, fails every waiting request at once, refuses new ones and ends the process", async () => {
    const connection = await peer([{ input: { id: 1, method: "waiting" } }]);
    const waiting = refused(connection, "waiting");
    connection.close();
    expect(await waiting).toBeInstanceOf(ProtocolClosed);
    expect(connection.closed).toBe(true);
    expect(await refused(connection, "after")).toBeInstanceOf(ProtocolClosed);
    expect(connection.notify("after")).toBe(false);
    await ended(connection);
  });

  it("fails waiting requests as soon as the process dies, before its cleanup finishes", async () => {
    const connection = await peer([
      { input: { id: 1, method: "waiting" } },
      { exit: 3 },
    ]);
    // 도우미가 거치는 약속의 수가 차례에 섞이지 않게 제품이 준 두 약속을 바로 듣는다.
    const order: string[] = [];
    const waiting = owner.rejection(
      owner.acquire(
        () =>
          connection
            .request("waiting", {}, { timeoutMs: defaultTimeouts.request })
            .finally(() => order.push("request")),
        "ends by itself",
        "the waiting request"
      ),
      "CODEX_CONNECTION_REQUEST"
    );
    const cleaned = awaitedLater(
      owner.step("CODEX_CONNECTION_END", () =>
        connection.done.finally(() => order.push("cleanup"))
      )
    );
    expect(await waiting).toBeInstanceOf(ProtocolClosed);
    expect(connection.closed).toBe(true);
    expect(await refused(connection, "after")).toBeInstanceOf(ProtocolClosed);
    expect((await cleaned).code).toBe(3);
    expect(order).toEqual(["request", "cleanup"]);
  });

  it(
    "ends a request as soon as its write fails, while the program is still running, and the connection with it",
    needs("closing-standard-input"),
    async () => {
      const lifelines = await acquireLifelines(owner);
      // The program closes its input but keeps running, so writing to it fails (EPIPE).
      const root = await owner.within(
        owner.make("codex-connection-"),
        "CODEX_CONNECTION_FOLDER"
      );
      const closedInput = owner.signal();
      // 입력이 깨져 연결의 끝은 `broken`이라(제품이 끝을 확인했다는 증거가 없다) `ownBrokenRun`에 맡긴다.
      // 트리와 감독 실행기의 끝은 경계 대역의 실제 끄기가, 프로그램의 끝은 그 프로그램이 쥔 연결의 닫힘이 확인한다.
      const name = `write-fails-${++leftCount}`;
      const held = lifelineHolder(
        lifelines,
        name,
        path.join(root, `${name}.pid`),
        'console.log(JSON.stringify({ method: "ready", params: {} }));'
      );
      owner.own(async (deadline) => {
        await held.end(deadline);
      }, name);
      const connection = openOwned(
        {
          command: [process.execPath],
          args: [
            "-e",
            `require("fs").closeSync(0); ${held.code} setInterval(() => {}, 1000)`,
          ],
          cwd: root,
          env: { PATH: process.env.PATH },
          onNotification: () => closedInput.fire(),
        },
        providers.ownBrokenRun
      );
      await owner.wait(closedInput.arrived, "CODEX_CONNECTION_READY");
      // 요청 상한은 보고하는 기다림이다: 쓰기 실패가 요청을 끝내지 않는 회귀는 이 상한에 ProtocolTimeout으로 드러난다.
      expect(await refused(connection, "lost")).toBeInstanceOf(ProtocolClosed);
      // The failed write ends the wait at once, not when the program has been stopped about two seconds later.
      expect(lifelines.open(name)).toBe(true);
      expect(connection.closed).toBe(true);
      expect(await refused(connection, "after")).toBeInstanceOf(ProtocolClosed);
      await ended(connection);
    }
  );

  // Windows cannot find the children of a program that has already ended, so they are only stopped with the whole tree on cancel.
  it(
    "fails waiting requests when the program dies even if a child it left behind keeps its output open, and keeps its last answer",
    needs("posix-tree-cleanup"),
    async () => {
      const lifelines = await acquireLifelines(owner);
      const root = await owner.within(
        owner.make("codex-connection-"),
        "CODEX_CONNECTION_FOLDER"
      );
      // The program starts a child that shares its output and never ends, answers one request, then exits with the other unanswered.
      const left = leftChild(root, lifelines);
      const program = `
        const child = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(left.script)}], { stdio: ["ignore", "inherit", "ignore", "pipe"] });
        child.stdio[3].once("data", () => console.log(JSON.stringify({ method: "child", params: {} })));
        require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
          const frame = JSON.parse(line);
          if (frame.method === "answered")
            process.stdout.write(JSON.stringify({ id: frame.id, result: { which: "answered" } }) + "\\n", () => process.exit(3));
        });`;
      const childStarted = owner.signal();
      const connection = openOwned({
        command: [process.execPath],
        args: ["-e", program],
        cwd: root,
        env: { PATH: process.env.PATH },
        onNotification: () => childStarted.fire(),
      });
      // 프로그램이 남긴 자식을 연결을 닫기 전에(등록 역순), 시험 폴더를 지우기 전에 끈다.
      owner.own(async (deadline) => {
        await left.end(deadline);
      }, "the child the program left");

      await owner.wait(childStarted.arrived, "CODEX_CONNECTION_CHILD");
      const waiting = awaitedLater(refused(connection, "waiting"));
      expect(await answered(connection, "answered")).toEqual({
        which: "answered",
      });
      expect(await waiting).toBeInstanceOf(ProtocolClosed);
      expect((await ended(connection)).code).toBe(3);
      // 프로그램과 함께 꺼진다. 끝은 자식이 쥔 연결의 닫힘으로 본다.
      await lifelines.closed(left.name);
    }
  );

  // A child that left the program's process group is not stopped with that group: the supervisor finds it, and on macOS only tells of it.
  // The waits still end when the program ends, and its last answer still arrives.
  it("fails waiting requests when the program dies even if a child it cannot stop keeps its output open", async () => {
    const lifelines = await acquireLifelines(owner);
    const root = await owner.within(
      owner.make("codex-connection-"),
      "CODEX_CONNECTION_FOLDER"
    );
    // The child runs outside the test folder: on Windows a just-killed process can still hold its folder, which blocks removing it.
    const left = leftChild(root, lifelines);
    const program = `
      const child = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(left.script)}], { stdio: ["ignore", "inherit", "ignore", "pipe"], detached: true, cwd: require("os").tmpdir() });
      child.stdio[3].once("data", () => console.log(JSON.stringify({ method: "child", params: {} })));
      require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const frame = JSON.parse(line);
        if (frame.method === "answered")
          process.stdout.write(JSON.stringify({ id: frame.id, result: { which: "answered" } }) + "\\n", () => process.exit(3));
      });`;
    const childStarted = owner.signal();
    const connection = openLeaving({
      command: [process.execPath],
      args: ["-e", program],
      cwd: root,
      env: { PATH: process.env.PATH },
      onNotification: () => childStarted.fire(),
    });
    // 프로그램이 남긴 자식을 연결을 닫기 전에(등록 역순), 시험 폴더를 지우기 전에 끈다.
    owner.own(async (deadline) => {
      await left.end(deadline);
    }, "the child the program left");

    await owner.wait(childStarted.arrived, "CODEX_CONNECTION_CHILD");
    const waiting = awaitedLater(refused(connection, "waiting"));
    expect(await answered(connection, "answered")).toEqual({
      which: "answered",
    });
    expect(await waiting).toBeInstanceOf(ProtocolClosed);
    expect((await ended(connection)).code).toBe(3);
  });

  it("delivers a response the process wrote right before it exited", async () => {
    const connection = await peer([
      { input: { id: 1, method: "last" } },
      { frame: { id: 1, result: { which: "last" } } },
      { exit: 0 },
    ]);
    expect(await answered(connection, "last")).toEqual({
      which: "last",
    });
    await ended(connection);
  });

  it("hands notifications to the caller in order, and runs the handshake", async () => {
    const seen: unknown[] = [];
    const root = await owner.within(
      owner.make("codex-connection-"),
      "CODEX_CONNECTION_FOLDER"
    );
    const file = path.join(root, "peer.json");
    await owner.step("CODEX_CONNECTION_IO", () =>
      writeFile(
        file,
        JSON.stringify({
          steps: [
            { input: { id: 1, method: "initialize" } },
            { frame: { method: "note", params: { n: 1 } } },
            { frame: { id: 7, method: "server/request", params: {} } },
            { frame: { id: 1, result: { ready: true } } },
            { input: { method: "initialized" } },
            { frame: { method: "note", params: { n: 2 } } },
            { exit: 0 },
          ],
        })
      )
    );
    const connection = openOwned({
      command: fake("replay.mjs"),
      args: [file],
      cwd: root,
      env: { PATH: process.env.PATH },
      onNotification: (frame) => {
        seen.push(frame.params);
      },
    });
    expect(await initialized(connection)).toEqual({
      ready: true,
    });
    expect((await ended(connection)).code).toBe(0);
    expect(seen).toEqual([{ n: 1 }, { n: 2 }]);
  });
});
