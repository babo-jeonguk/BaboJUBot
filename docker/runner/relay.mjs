// 이 프로그램은 컨테이너 loopback 포트를 /run/babojubot의 중계 소켓에 잇기만 하고 판정은 하지 않는다.
// 에이전트가 이 프로그램을 끝내도 자기 통신만 끊긴다.
// 포트와 소켓 이름은 packages/runtime/src/providers/container.ts의 relayPorts·relay.ts의 relaySockets와 같아야 한다.
import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const directory = "/run/babojubot";
const proxy = "http://127.0.0.1:39280";
const pool = 4;

/** @type {import("node:child_process").ChildProcess | undefined} */
let child;
/** @type {net.Server[]} */
const servers = [];
/** @type {Set<net.Socket>} */
const sockets = new Set();
let ended = false;

/**
 * 처음 정해진 끝 하나만 남는다. 쓴 출력이 버려지지 않게 스스로 끝나므로, 이 프로그램을 붙드는 것을 여기서 모두 놓는다.
 * @param {number} code
 */
function end(code) {
  if (ended) return;
  ended = true;
  process.exitCode = code;
  child?.unref();
  for (const server of servers) server.close();
  for (const socket of sockets) socket.destroy();
}

/** @param {net.Socket} socket */
function held(socket) {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
  return socket;
}

/** @param {unknown} error */
const codeOf = (error) =>
  error instanceof Error && "code" in error ? error.code : "unknown";

/** @type {Set<string>} */
const failed = new Set();
/**
 * 실행마다 자리 하나에 한 번만 알린다. 주소와 오류 글은 싣지 않는다.
 * @param {"client" | "upstream" | "reverse" | "local"} place
 * @param {unknown} error
 */
function connectionFailed(place, error) {
  if (failed.has(place)) return;
  failed.add(place);
  console.error(
    `babojubot relay: the ${place} connection failed (${codeOf(error)})`
  );
}

/**
 * @param {number} port
 * @param {string} socketName
 * @returns {Promise<void>}
 */
function forward(port, socketName) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((accepted) => {
      const client = held(accepted);
      if (ended) return void client.destroy();
      const upstream = held(net.connect(path.join(directory, socketName)));
      client.on("error", (error) => {
        connectionFailed("client", error);
        upstream.destroy();
      });
      upstream.on("error", (error) => {
        connectionFailed("upstream", error);
        client.destroy();
      });
      client.pipe(upstream).pipe(client);
    });
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      servers.push(server.unref());
      resolve();
    });
  });
}

/** @param {number} port */
function offer(port) {
  if (ended) return;
  const reverse = held(net.connect(path.join(directory, "inbound.sock")));
  let used = false;
  reverse.once("data", (first) => {
    used = true;
    reverse.pause();
    offer(port);
    const local = held(net.connect(port, "127.0.0.1"));
    local.on("connect", () => {
      local.write(first);
      reverse.pipe(local).pipe(reverse);
      reverse.resume();
    });
    local.on("error", (error) => {
      connectionFailed("local", error);
      reverse.destroy();
    });
    reverse.on("close", () => local.destroy());
  });
  reverse.on("error", (error) => {
    connectionFailed("reverse", error);
    reverse.destroy();
  });
  reverse.on("close", () => {
    if (!used) setTimeout(() => offer(port), 200).unref();
  });
}

(async () => {
  const [program, ...args] = process.argv.slice(2);
  if (!program) {
    console.error("babojubot relay: no program");
    end(2);
    return;
  }
  await forward(39280, "egress.sock");
  await forward(39281, "tools.sock");
  const inbound = Number(process.env.BABOJUBOT_INBOUND_PORT || 0);
  if (inbound) for (let i = 0; i < pool; i++) offer(inbound);
  const env = { ...process.env };
  delete env.BABOJUBOT_INBOUND_PORT;
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
    env[name] = proxy;
    env[name.toLowerCase()] = proxy;
  }
  env.NO_PROXY = env.no_proxy = "localhost,127.0.0.1,::1";
  // Node 24의 fetch도 프록시 환경을 따르게 한다.
  env.NODE_USE_ENV_PROXY = "1";
  const started = spawn(program, args, { stdio: "inherit", env });
  child = started;
  /** @type {NodeJS.Signals[]} */
  const forwarded = ["SIGTERM", "SIGINT", "SIGHUP"];
  for (const signal of forwarded)
    process.on(signal, () => started.kill(signal));
  started.on("error", (error) => {
    console.error(
      `babojubot relay: ${program} could not start (${codeOf(error)})`
    );
    end(127);
  });
  started.on("exit", (code, signal) =>
    end(
      code ??
        128 +
          ((signal === null ? undefined : os.constants.signals[signal]) ?? 1)
    )
  );
})().catch((error) => {
  console.error(`babojubot relay: ${codeOf(error)}`);
  end(70);
});
