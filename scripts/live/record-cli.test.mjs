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
import { lineArrival, stageTierMs } from "@babojubot/process/test-support";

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

/** 녹화를 다시 읽는 간격. 중계는 기록을 썼다고 알리지 않아 다시 읽어 본다. */
const recordedRowPollMs = 20;

/**
 * 중계가 아직 쓰고 있는 녹화에 `kind` 기록이 닿으면 이행한다. 중계가 밖으로 알리지 않는 일(떠난 요청자)의 기록을 기다릴 때 쓴다.
 * 바로 한 번 읽고, 없으면 간격마다 다시 읽는다. 기다림이 끝나면 소유자가 신호를 멈춰 다시 읽기도 멈춘다. 녹화를 읽지 못하면 그 까닭으로 거절한다.
 */
function recordedRow(owner, recordings, kind) {
  const seen = (signal) =>
    new Promise((resolve, reject) => {
      let timer;
      const settle = (end) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stopped);
        end();
      };
      const stopped = () => settle(() => reject(signal.reason));
      const check = () => {
        try {
          if (writtenRows(recordings).rows.some((row) => row.kind === kind))
            settle(() => resolve(undefined));
          else timer = setTimeout(check, recordedRowPollMs);
        } catch (error) {
          settle(() => reject(error));
        }
      };
      signal.addEventListener("abort", stopped, { once: true });
      check();
    });
  return owner.wait(
    owner.observe(seen, `record-cli did not record ${kind}`),
    "RECORD_CLI_RECORDED_ROW"
  );
}

/**
 * `exit` 때는 출력이 아직 열려 있을 수 있어(마지막 조각이 뒤에 온다, Node 문서 child_process `'exit'`)
 * 출력을 단언하기 전에 출력의 끝(`end`)까지 확인한다.
 */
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
  const exited = owner.observe(child, "exit");
  const outputEnded = owner.observe(
    Promise.all([once(child.stdout, "end"), once(child.stderr, "end")]),
    "the record-cli output end"
  );
  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    ended: async () => {
      const [code] = await owner.wait(exited, "SCRIPT_CHILD_EXIT");
      await owner.wait(outputEnded, "RECORD_CLI_OUTPUT_END");
      return code;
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
  const line = owner.observe(
    (signal) => lineArrival(run.child, /(?:)/, signal),
    "the record-cli first line"
  );
  return {
    ...run,
    firstLine: () =>
      owner.wait(line, "RECORD_CLI_FIRST_LINE").catch((error) => {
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
      assert.match(
        result.stderr,
        /^Usage: node scripts\/live\/record-cli\.mjs /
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
    assert.equal(await run.ended(), 3, run.stderr());
    assert.equal(run.stdout(), "echo:hello\n");
    assert.match(run.stderr(), /fake stderr/);
    const rows = recording(recordings);
    assert.deepEqual(rows.find((row) => row.kind === "start")?.argv, [program]);
    assert.deepEqual(
      rows
        .filter((row) => row.kind === "stdin" || row.kind === "stdout")
        .map((row) => [row.kind, row.text]),
      [
        ["stdin", "hello\n"],
        ["stdout", "echo:hello\n"],
      ]
    );
    assert.ok(rows.some((row) => row.kind === "stdin-end"));
    assert.ok(rows.some((row) => row.kind === "stderr"));
    assert.deepEqual(
      rows.filter((row) => row.kind === "exit").map(({ code }) => code),
      [3]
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
    assert.equal(await run.ended(), 3, run.stderr());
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
    assert.equal(await run.ended(), 3, run.stderr());
    const rows = recording(recordings);
    assert.deepEqual(
      rows
        .filter((row) => row.kind.startsWith("http-"))
        .map(({ kind, method, url, status, text }) => ({
          kind,
          method,
          url,
          status,
          text,
        })),
      [
        {
          kind: "http-request",
          method: "GET",
          url: "/hello",
          status: undefined,
          text: undefined,
        },
        {
          kind: "http-response",
          method: undefined,
          url: undefined,
          status: 200,
          text: undefined,
        },
        {
          kind: "http-chunk",
          method: undefined,
          url: undefined,
          status: undefined,
          text: "upstream:/hello",
        },
        {
          kind: "http-end",
          method: undefined,
          url: undefined,
          status: undefined,
          text: undefined,
        },
      ]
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
    assert.equal(await run.ended(), 3, run.stderr());
    const rows = recording(recordings);
    assert.deepEqual(
      rows
        .filter((row) => row.kind.startsWith("http-"))
        .map(({ kind, code }) => [kind, code]),
      [
        ["http-request", undefined],
        ["http-error", "HPE_INVALID_CONSTANT"],
      ]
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
    const continued = owner.observe(
      once(connection.socket, "data"),
      "the proxy took the request"
    );
    connection.socket.write(
      "POST /x HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 10\r\nExpect: 100-continue\r\n\r\n"
    );
    await owner.wait(continued, "RECORD_CLI_PROXY_TAKEN");
    assert.equal(connection.reply(), "HTTP/1.1 100 Continue\r\n\r\n");
    connection.socket.end("abc");
    await recordedRow(owner, recordings, "http-request-error");
    run.child.stdin.end();
    assert.equal(await run.ended(), 3, run.stderr());
    assert.deepEqual(
      recording(recordings)
        .filter((row) => row.kind.startsWith("http-"))
        .map(({ kind, method, url, code }) => ({ kind, method, url, code })),
      [
        {
          kind: "http-request-error",
          method: "POST",
          url: "/x",
          code: "ECONNRESET",
        },
      ]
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
    assert.equal(await run.ended(), 3, run.stderr());
    assert.deepEqual(
      recording(recordings).filter((row) => row.kind.startsWith("http-")),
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
    assert.equal(await run.ended(), 127, run.stderr());
    const rows = recording(recordings);
    assert.deepEqual(
      rows.filter((row) => row.kind === "spawn-error").length,
      1,
      JSON.stringify(rows)
    );
    assert.equal(
      rows.some((row) => row.kind === "exit"),
      false
    );
  }
);
