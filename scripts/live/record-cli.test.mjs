// 실제 프로바이더 CLI 대신 가짜 프로그램을 녹화하고, PATH를 비워 다른 프로그램을 띄울 수 없게 한다.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDisconnect } from "@babojubot/contracts";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  acquireClosable,
  acquireListener,
  awaitedLater,
} from "@babojubot/process/test-cleanup";
import {
  lineMatching,
  OutputLines,
  pollUntilStopped,
  stageTierMs,
} from "@babojubot/process/test-support";

const script = fileURLToPath(new URL("./record-cli.mjs", import.meta.url));
const environment = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("BABOJUBOT_")
    )
  ),
  PATH: "",
};

// 가짜 상위 프로그램: FAKE_URL이 있으면 OpenCode `serve --stdio`처럼 그 주소를 JSON 한 줄로 알린다.
const fakeProgram = `import { createInterface } from "node:readline";
if (process.env.FAKE_BULK)
  process.stdout.write(bulkLines(Number(process.env.FAKE_BULK)));
if (process.env.FAKE_URL)
  console.log(JSON.stringify({ type: "server.listening", url: process.env.FAKE_URL }));
process.stderr.write("fake stderr\\n");
for await (const line of createInterface({ input: process.stdin })) console.log("echo:" + line);
process.exitCode = 3;
function bulkLines(count) {
  return Array.from({ length: count }, (_, i) => "line " + i + "\\n").join("");
}
`;

/** 가짜 프로그램이 FAKE_BULK=`count`일 때 쓰는 줄들(가짜 안의 `bulkLines`와 같다). */
const bulkLines = (count) =>
  Array.from({ length: count }, (_, i) => `line ${i}\n`).join("");

async function folders(owner) {
  const dir = await owner.within(
    owner.make("babojubot-record-cli-"),
    "SCRIPT_TEST_FOLDER"
  );
  const recordings = path.join(dir, "recordings");
  mkdirSync(recordings);
  const program = path.join(dir, "fake-program.mjs");
  writeFileSync(program, fakeProgram);
  return { dir, recordings, program };
}

function writtenRows(recordings) {
  const files = readdirSync(recordings);
  assert.ok(files.length <= 1, files.join(", "));
  const [file] = files;
  if (file === undefined) return { rows: [], partial: "" };
  const text = readFileSync(path.join(recordings, file), "utf8");
  const end = text.lastIndexOf("\n") + 1;
  return {
    rows: text
      .slice(0, end)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
    partial: text.slice(end),
  };
}

function recording(recordings) {
  assert.equal(readdirSync(recordings).length, 1);
  const { rows, partial } = writtenRows(recordings);
  assert.equal(partial, "");
  return rows;
}

/** 실제 시계로 생긴 `ms`는 그 줄에서 읽고 음 아닌 정수인지만 확인한다. */
function msOf(row) {
  assert.ok(
    row !== undefined && Number.isInteger(row.ms) && row.ms >= 0,
    JSON.stringify(row)
  );
  return row.ms;
}

/**
 * 녹화에서 `kinds`의 줄만 받은 차례대로 고르고 `ms`를 확인해 뺀다. 그 밖 줄과의 차례는 보지 않는다.
 * 고른 줄 안에서 바로 이웃한 같은 kind·id의 `text` 조각은 하나로 잇는다(data 조각 수는 계약이 아니다).
 */
function only(rows, ...kinds) {
  /** @type {Record<string, unknown>[]} */
  const kept = [];
  for (const row of rows) {
    if (!kinds.includes(row.kind)) continue;
    msOf(row);
    const { ms: _ms, ...rest } = row;
    const last = kept.at(-1);
    if (
      typeof rest.text === "string" &&
      typeof last?.text === "string" &&
      last.kind === rest.kind &&
      last.id === rest.id
    )
      last.text += rest.text;
    else kept.push(rest);
  }
  return kept;
}

/** 녹화를 다시 읽는 간격. 중계는 기록을 썼다고 알리지 않아 다시 읽어 본다. */
const recordedRowPollMs = 20;

/**
 * 중계가 아직 쓰고 있는 녹화에 `kind` 기록이 닿을 때까지 단계로 다시 읽는다. 중계가 밖으로 알리지 않는 일(떠난 요청자)의 기록을 기다릴 때 쓴다.
 * 단계의 상한이나 정리가 신호를 멈추면 다시 읽기도 멈춘다. 녹화를 읽지 못하면 그 까닭으로 실패한다.
 */
function recordedRow(owner, recordings, kind) {
  return owner.step(
    "RECORD_CLI_RECORDED_ROW",
    (signal) =>
      pollUntilStopped(
        () =>
          writtenRows(recordings).rows.some((row) => row.kind === kind) ||
          undefined,
        { intervalMs: recordedRowPollMs, signal }
      ),
    { cancel: { endMs: stageTierMs.step } }
  );
}

/** 출력을 단언하기 전에 프로그램의 끝과 출력의 닫힘을 함께 보는 `close`까지 기다린다. */
function recordCli(owner, args, env = {}) {
  const child = owner.ownChild(() =>
    spawn(process.execPath, [script, ...args], {
      env: { ...environment, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    })
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const closed = owner.observe(child, "close");
  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    ended: async () => {
      const [code, signal] = await owner.wait(closed, "SCRIPT_CHILD_EXIT");
      return { code, signal };
    },
  };
}

/** @param {import("@babojubot/process/test-cleanup").TieredOwner} owner */
async function listen(owner, server) {
  const listening = await acquireListener(
    owner,
    () => server,
    { port: 0, host: "127.0.0.1" },
    "the test server"
  );
  const address = listening.address();
  assert.ok(address !== null && typeof address === "object");
  return address.port;
}

/** 첫 줄을 읽는 실행. 띄운 바로 그 차례에 관찰을 만들어 `firstLine()`을 부르기 전에 온 줄도 놓치지 않는다. */
function readRecordCli(owner, args, env = {}) {
  const run = recordCli(owner, args, env);
  const lines = new OutputLines(run.child);
  const line = owner.observe(lines, "line", { until: lineMatching(/(?:)/) });
  const outputEnded = owner.observe(lines, "end");
  return {
    ...run,
    firstLine: () =>
      owner
        .wait(line, "RECORD_CLI_FIRST_LINE", { unless: outputEnded })
        .then(([text]) => text)
        .catch((error) => {
          throw new Error(`no output line: ${run.stderr()}`, { cause: error });
        }),
  };
}

async function proxyUrl(run, announced) {
  const frame = JSON.parse(await run.firstLine());
  assert.equal(typeof frame.url, "string", JSON.stringify(frame));
  const url = new URL(frame.url);
  assert.notEqual(url.origin, new URL(announced).origin);
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, new URL(announced).pathname);
  return url;
}

/**
 * 시험 쪽은 끝까지 닫지 않으므로(정리만 끊는다) `closed()`의 이행은 프록시가 끊었다는 뜻이다.
 * @param {import("@babojubot/process/test-cleanup").TieredOwner} owner
 * @param {net.NetConnectOpts} target
 */
async function openToProxy(owner, target) {
  const socket = acquireClosable(
    owner,
    () => net.connect(target),
    "the connection to the proxy"
  );
  let reply = "";
  socket.on("data", (chunk) => (reply += chunk));
  // 연결의 끝은 처음부터 기록한다(연결 직후의 닫힘도 놓치지 않는다). 끝난 까닭(오류)은 거절하지 않고 값으로 담아 `closed`가 판정하므로,
  // 연결이 실패해도 아무도 받지 않는 거절이 남지 않는다.
  const ended = awaitedLater(
    new Promise((resolve) => {
      /** @type {Error | undefined} */
      let failure;
      socket.on("error", (error) => (failure = error));
      socket.once("close", () => resolve(failure));
    })
  );
  await owner.wait(
    owner.observe(once(socket, "connect"), "the connection to the proxy"),
    "RECORD_CLI_PROXY_CONNECT"
  );
  return {
    socket,
    closed: async () => {
      const failure = await ended;
      if (failure !== undefined && !isDisconnect(failure)) throw failure;
    },
    reply: () => reply,
  };
}

// 실패할 곳은 이 시험의 폴더 안 소켓 경로다: 잠깐 듣고 닫은 포트는 그 사이 다른 프로그램이 받을 수 있지만, 이 경로는 아무도 만들지 않는다.
ownedTest(
  "the test's proxy connection fails with a failed connection and leaves no unhandled rejection",
  "quick",
  async (owner) => {
    const { dir } = await folders(owner);
    await assert.rejects(
      openToProxy(owner, { path: path.join(dir, "nobody-listens.sock") }),
      { code: "ENOENT" }
    );
  }
);

ownedTest(
  "record-cli answers a missing folder or program with its usage",
  "quick",
  async (owner) => {
    const dir = await owner.within(
      owner.make("babojubot-record-cli-usage-"),
      "SCRIPT_TEST_FOLDER"
    );
    for (const args of [[], [dir]]) {
      const result = spawnSync(process.execPath, [script, ...args], {
        encoding: "utf8",
        timeout: stageTierMs.step,
        killSignal: "SIGKILL",
        env: environment,
      });
      if (result.error) throw result.error;
      assert.equal(
        result.signal,
        null,
        `${args.length} arguments: ${result.stderr}`
      );
      assert.equal(
        result.status,
        2,
        `${args.length} arguments: ${result.stderr}`
      );
      assert.equal(
        result.stdout,
        "",
        `${args.length} arguments: ${result.stderr}`
      );
      // 최상위 스크립트는 렌더 함수가 없어 사람이 읽는 사용법 글을 stderr 전체로 비교한다.
      assert.equal(
        result.stderr,
        "Usage: node scripts/live/record-cli.mjs <recording folder> <program> [arguments...]\n"
      );
      assert.deepEqual(readdirSync(dir), [], "a recording was started");
    }
  }
);

ownedTest(
  "record-cli passes a program's input, output and exit code through and records them",
  "quick",
  async (owner) => {
    const { recordings, program } = await folders(owner);
    const run = recordCli(owner, [recordings, process.execPath, program]);
    run.child.stdin.end("hello\n");
    assert.deepEqual(
      await run.ended(),
      { code: 3, signal: null },
      run.stderr()
    );
    assert.equal(run.stdout(), "echo:hello\n");
    assert.equal(run.stderr(), "fake stderr\n");
    const rows = recording(recordings);
    const start = { kind: "start", argv: [program], cwd: process.cwd() };
    const stdin = { kind: "stdin", text: "hello\n" };
    const stdinEnd = { kind: "stdin-end" };
    const stdout = { kind: "stdout", text: "echo:hello\n" };
    const stderr = { kind: "stderr", text: "fake stderr\n" };
    const exit = { kind: "exit", code: 3, signal: null };
    // 프로그램이 시작된 뒤 입력이 닿고 입력이 닫힌 뒤 프로그램이 끝난다.
    assert.deepEqual(only(rows, "start", "stdin", "stdin-end", "exit"), [
      start,
      stdin,
      stdinEnd,
      exit,
    ]);
    // 보낸 입력의 메아리가 출력으로 돌아온다.
    assert.deepEqual(only(rows, "stdin", "stdout"), [stdin, stdout]);
    // 시작한 프로그램의 오류 출력이 온다.
    assert.deepEqual(only(rows, "start", "stderr"), [start, stderr]);
    assert.deepEqual(
      rows.filter(
        (row) =>
          !["start", "stdin", "stdin-end", "stdout", "stderr", "exit"].includes(
            row.kind
          )
      ),
      []
    );
  }
);

// POSIX의 파이프 쓰기는 비동기라 `process.exit()`가 아직 넘기지 못한 출력을 버린다(Node 문서 process `A note on process I/O`·`process.exit()`).
// 프로그램이 끝난 뒤에도 그 출력의 마지막 조각은 늦게 닿을 수 있다(child_process `'exit'`).
ownedTest(
  "record-cli passes all of a program's output through, however large, before it ends",
  "quick",
  async (owner) => {
    const { recordings, program } = await folders(owner);
    const count = 400_000;
    const run = recordCli(owner, [recordings, process.execPath, program], {
      FAKE_BULK: String(count),
    });
    run.child.stdin.end("last\n");
    assert.deepEqual(
      await run.ended(),
      { code: 3, signal: null },
      run.stderr()
    );
    assert.equal(run.stderr(), "fake stderr\n");
    const expected = `${bulkLines(count)}echo:last\n`;
    assert.equal(run.stdout().length, expected.length);
    assert.ok(
      run.stdout() === expected,
      "the output was not passed as written"
    );
  }
);

ownedTest(
  "record-cli puts a recording proxy in front of the address the program announces",
  "quick",
  async (owner) => {
    const { recordings, program } = await folders(owner);
    /** @type {(string | undefined)[]} */
    const encodings = [];
    const upstream = http.createServer((req, res) => {
      encodings.push(req.headers["accept-encoding"]);
      res.end(`upstream:${req.url}`);
    });
    const port = await listen(owner, upstream);
    const announced = `http://127.0.0.1:${port}/base`;
    const run = readRecordCli(owner, [recordings, process.execPath, program], {
      FAKE_URL: announced,
    });
    const proxy = await proxyUrl(run, announced);
    const answer = await owner.step(
      "RECORD_CLI_PROXY_FETCH",
      async (signal) => {
        const response = await fetch(new URL("/hello", proxy), { signal });
        return { status: response.status, text: await response.text() };
      },
      { cancel: { endMs: stageTierMs.step } }
    );
    assert.equal(answer.status, 200);
    assert.equal(answer.text, "upstream:/hello");
    // 기록이 읽히도록 압축하지 않은 응답을 받는다.
    assert.deepEqual(encodings, ["identity"]);
    run.child.stdin.end();
    assert.deepEqual(
      await run.ended(),
      { code: 3, signal: null },
      run.stderr()
    );
    assert.equal(
      run.stdout(),
      `${JSON.stringify({ type: "server.listening", url: proxy.href })}\n`
    );
    assert.equal(run.stderr(), "fake stderr\n");
    const rows = recording(recordings);
    const [request] = only(rows, "http-request");
    assert.equal(typeof request?.id, "string", JSON.stringify(rows));
    const start = { kind: "start", argv: [program], cwd: process.cwd() };
    const stdout = {
      kind: "stdout",
      text: `${JSON.stringify({ type: "server.listening", url: announced })}\n`,
    };
    const stderr = { kind: "stderr", text: "fake stderr\n" };
    const httpRequest = {
      kind: "http-request",
      id: request?.id,
      method: "GET",
      url: "/hello",
      body: "",
    };
    const httpResponse = {
      kind: "http-response",
      id: request?.id,
      status: 200,
    };
    const httpChunk = {
      kind: "http-chunk",
      id: request?.id,
      text: "upstream:/hello",
    };
    const httpEnd = { kind: "http-end", id: request?.id };
    const stdinEnd = { kind: "stdin-end" };
    const exit = { kind: "exit", code: 3, signal: null };
    // 같은 요청의 줄은 이 차례로 오고, 시험은 답을 받은 뒤에 입력을 닫는다.
    assert.deepEqual(
      only(
        rows,
        "start",
        "stdout",
        "http-request",
        "http-response",
        "http-chunk",
        "http-end",
        "stdin-end",
        "exit"
      ),
      [
        start,
        stdout,
        httpRequest,
        httpResponse,
        httpChunk,
        httpEnd,
        stdinEnd,
        exit,
      ]
    );
    // 시작한 프로그램의 오류 출력이 온다.
    assert.deepEqual(only(rows, "start", "stderr"), [start, stderr]);
    assert.deepEqual(
      rows.filter(
        (row) =>
          ![
            "start",
            "stdout",
            "stderr",
            "http-request",
            "http-response",
            "http-chunk",
            "http-end",
            "stdin-end",
            "exit",
          ].includes(row.kind)
      ),
      []
    );
  }
);

// 코드의 "상태 없는 응답" 확인은 타입 때문이다. 통신에서 같은 경우(상태 줄이 깨진 응답)는 Node가 응답 대신 오류로 알린다. 그러면
// 중계는 그 오류를 남기고 요청한 쪽의 연결을 끊는다.
ownedTest(
  "record-cli cuts and records a reply that has no valid status line",
  "quick",
  async (owner) => {
    const { recordings, program } = await folders(owner);
    // 응답을 해석하지 못한 쪽이 연결을 놓아도 이쪽 연결은 닫혔다는 알림 없이 남는다. 서버의 닫기(`acquireListener`)가 받은 연결을
    // 먼저 끊고 닫는다.
    const upstream = net.createServer((socket) => {
      socket.end("garbage\r\n\r\n");
    });
    const port = await listen(owner, upstream);
    const announced = `http://127.0.0.1:${port}/`;
    const run = readRecordCli(owner, [recordings, process.execPath, program], {
      FAKE_URL: announced,
    });
    const proxy = await proxyUrl(run, announced);
    // 연결을 이어 쓰는 요청(HTTP/1.1 기본)이라 프록시가 답을 마쳐도 스스로 닫지 않으므로, 닫힘은 프록시가 끊은 것이다.
    const connection = await openToProxy(owner, {
      host: "127.0.0.1",
      port: Number(proxy.port),
    });
    connection.socket.write("GET /x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
    await owner.wait(
      owner.observe(
        connection.closed(),
        "the proxy cut the connection after the reply it could not read"
      ),
      "RECORD_CLI_PROXY_CLOSED"
    );
    assert.equal(connection.reply(), "");
    run.child.stdin.end();
    assert.deepEqual(
      await run.ended(),
      { code: 3, signal: null },
      run.stderr()
    );
    assert.equal(
      run.stdout(),
      `${JSON.stringify({ type: "server.listening", url: proxy.href })}\n`
    );
    assert.equal(run.stderr(), "fake stderr\n");
    const rows = recording(recordings);
    const [request] = only(rows, "http-request");
    assert.equal(typeof request?.id, "string", JSON.stringify(rows));
    const start = { kind: "start", argv: [program], cwd: process.cwd() };
    const stdout = {
      kind: "stdout",
      text: `${JSON.stringify({ type: "server.listening", url: announced })}\n`,
    };
    const stderr = { kind: "stderr", text: "fake stderr\n" };
    const httpRequest = {
      kind: "http-request",
      id: request?.id,
      method: "GET",
      url: "/x",
      body: "",
    };
    const httpError = {
      kind: "http-error",
      id: request?.id,
      code: "HPE_INVALID_CONSTANT",
    };
    const stdinEnd = { kind: "stdin-end" };
    const exit = { kind: "exit", code: 3, signal: null };
    // 같은 요청의 줄은 이 차례로 오고, 시험은 연결이 끊긴 뒤에 입력을 닫는다.
    assert.deepEqual(
      only(
        rows,
        "start",
        "stdout",
        "http-request",
        "http-error",
        "stdin-end",
        "exit"
      ),
      [start, stdout, httpRequest, httpError, stdinEnd, exit]
    );
    // 시작한 프로그램의 오류 출력이 온다.
    assert.deepEqual(only(rows, "start", "stderr"), [start, stderr]);
    assert.deepEqual(
      rows.filter(
        (row) =>
          ![
            "start",
            "stdout",
            "stderr",
            "http-request",
            "http-error",
            "stdin-end",
            "exit",
          ].includes(row.kind)
      ),
      []
    );
  }
);

// `Expect: 100-continue`에 Node 서버가 처리기를 부르며 보내는 100 답으로, 중계가 그 요청을 받아 든 뒤에 떠난다.
// 중계는 떠난 요청자에게 알릴 것이 없으므로, 시험은 녹화에 그 기록이 닿기를 기다린 뒤에 중계를 끝낸다.
ownedTest(
  "record-cli records a request whose requester left before the whole body, and sends nothing on",
  "quick",
  async (owner) => {
    const { recordings, program } = await folders(owner);
    /** @type {(string | undefined)[]} */
    const received = [];
    const upstream = http.createServer((req, res) => {
      received.push(req.url);
      res.end();
    });
    const port = await listen(owner, upstream);
    const announced = `http://127.0.0.1:${port}/`;
    const run = readRecordCli(owner, [recordings, process.execPath, program], {
      FAKE_URL: announced,
    });
    const proxy = await proxyUrl(run, announced);
    const connection = await openToProxy(owner, {
      host: "127.0.0.1",
      port: Number(proxy.port),
    });
    const continued = owner.observe(connection.socket, "data");
    connection.socket.write(
      "POST /x HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 10\r\nExpect: 100-continue\r\n\r\n"
    );
    await owner.wait(continued, "RECORD_CLI_PROXY_TAKEN");
    assert.equal(connection.reply(), "HTTP/1.1 100 Continue\r\n\r\n");
    connection.socket.end("abc");
    await recordedRow(owner, recordings, "http-request-error");
    run.child.stdin.end();
    assert.deepEqual(
      await run.ended(),
      { code: 3, signal: null },
      run.stderr()
    );
    assert.equal(
      run.stdout(),
      `${JSON.stringify({ type: "server.listening", url: proxy.href })}\n`
    );
    assert.equal(run.stderr(), "fake stderr\n");
    const rows = recording(recordings);
    const start = { kind: "start", argv: [program], cwd: process.cwd() };
    const stdout = {
      kind: "stdout",
      text: `${JSON.stringify({ type: "server.listening", url: announced })}\n`,
    };
    const stderr = { kind: "stderr", text: "fake stderr\n" };
    const stdinEnd = { kind: "stdin-end" };
    const httpRequestError = {
      kind: "http-request-error",
      method: "POST",
      url: "/x",
      code: "ECONNRESET",
    };
    const exit = { kind: "exit", code: 3, signal: null };
    // 같은 요청의 오류 줄은 이 차례로 오고, 시험은 그 기록을 본 뒤에 입력을 닫는다.
    assert.deepEqual(
      only(rows, "start", "stdout", "http-request-error", "stdin-end", "exit"),
      [start, stdout, httpRequestError, stdinEnd, exit]
    );
    // 시작한 프로그램의 오류 출력이 온다.
    assert.deepEqual(only(rows, "start", "stderr"), [start, stderr]);
    assert.deepEqual(
      rows.filter(
        (row) =>
          ![
            "start",
            "stdout",
            "stderr",
            "http-request-error",
            "stdin-end",
            "exit",
          ].includes(row.kind)
      ),
      []
    );
    assert.deepEqual(received, []);
  }
);

// 코드의 "주소 없는 요청" 확인도 타입 때문이다. 통신에서 같은 경우(대상 없는 요청 줄)는 Node가 처리기에 넘기기 전에 400으로 답한다.
ownedTest(
  "record-cli's proxy never takes a request that has no target",
  "quick",
  async (owner) => {
    const { recordings, program } = await folders(owner);
    const upstream = http.createServer((req, res) => res.end("unexpected"));
    const port = await listen(owner, upstream);
    const announced = `http://127.0.0.1:${port}/`;
    const run = readRecordCli(owner, [recordings, process.execPath, program], {
      FAKE_URL: announced,
    });
    const proxy = await proxyUrl(run, announced);
    const connection = await openToProxy(owner, {
      host: "127.0.0.1",
      port: Number(proxy.port),
    });
    connection.socket.write("GET HTTP/1.1\r\n\r\n");
    await owner.wait(
      owner.observe(
        connection.closed(),
        "the proxy closed the connection after its answer"
      ),
      "RECORD_CLI_PROXY_CLOSED"
    );
    const reply = connection.reply();
    assert.deepEqual(
      reply.slice(0, reply.indexOf("\r\n")).split(" ").slice(0, 2),
      ["HTTP/1.1", "400"]
    );
    run.child.stdin.end();
    assert.deepEqual(
      await run.ended(),
      { code: 3, signal: null },
      run.stderr()
    );
    assert.equal(
      run.stdout(),
      `${JSON.stringify({ type: "server.listening", url: proxy.href })}\n`
    );
    assert.equal(run.stderr(), "fake stderr\n");
    const rows = recording(recordings);
    const start = { kind: "start", argv: [program], cwd: process.cwd() };
    const stdout = {
      kind: "stdout",
      text: `${JSON.stringify({ type: "server.listening", url: announced })}\n`,
    };
    const stderr = { kind: "stderr", text: "fake stderr\n" };
    const stdinEnd = { kind: "stdin-end" };
    const exit = { kind: "exit", code: 3, signal: null };
    // 프로그램이 시작돼 주소를 알린 뒤 시험이 입력을 닫고 프로그램이 끝난다.
    assert.deepEqual(only(rows, "start", "stdout", "stdin-end", "exit"), [
      start,
      stdout,
      stdinEnd,
      exit,
    ]);
    // 시작한 프로그램의 오류 출력이 온다.
    assert.deepEqual(only(rows, "start", "stderr"), [start, stderr]);
    assert.deepEqual(
      rows.filter(
        (row) =>
          !["start", "stdout", "stderr", "stdin-end", "exit"].includes(row.kind)
      ),
      []
    );
  }
);

ownedTest(
  "record-cli ends with 127 and records the failure when the program cannot start",
  "quick",
  async (owner) => {
    const { dir, recordings } = await folders(owner);
    const missing = path.join(dir, "missing-program");
    assert.equal(existsSync(missing), false);
    const run = recordCli(owner, [recordings, missing]);
    run.child.stdin.end();
    assert.deepEqual(
      await run.ended(),
      { code: 127, signal: null },
      run.stderr()
    );
    assert.equal(run.stdout(), "");
    assert.equal(run.stderr(), "");
    const rows = recording(recordings);
    const start = { kind: "start", argv: [], cwd: process.cwd() };
    const stdinEnd = { kind: "stdin-end" };
    const spawnError = { kind: "spawn-error", code: "ENOENT" };
    // 시험이 닫은 입력은 프로그램이 시작하지 못해도 stdin-end로 남는다.
    assert.deepEqual(only(rows, "start", "stdin-end"), [start, stdinEnd]);
    // 시작하지 못한 프로그램은 spawn-error로 남는다.
    assert.deepEqual(only(rows, "start", "spawn-error"), [start, spawnError]);
    assert.deepEqual(
      rows.filter(
        (row) => !["start", "stdin-end", "spawn-error"].includes(row.kind)
      ),
      []
    );
  }
);
