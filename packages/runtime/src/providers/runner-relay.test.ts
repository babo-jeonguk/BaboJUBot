import { present } from "@babojubot/contracts/testing";
import { randomInt } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isDisconnect } from "@babojubot/contracts";
import { acquireListener, ownedTreeRun } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import { needs, testFolders } from "@babojubot/process/testing";
import { relayPorts } from "./container.ts";
import { isAuthProblem } from "./host-cli.ts";
import { relaySockets } from "./relay.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 컨테이너 안 중계의 사본과 소켓을 둘 폴더가 만들어지기까지. */
    RUNNER_RELAY_FOLDER: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const source = readFileSync(
  new URL("../../../../docker/runner/relay.mjs", import.meta.url),
  "utf8"
);
/** 컨테이너 안에서 정해진 자리. 사본은 이 둘만 바꾼다: 포트가 정해져 있어 시험마다 다른 loopback 주소를 쓴다. */
const inContainer = { directory: "/run/babojubot", host: "127.0.0.1" };
const inboundPort = 4096;
const flood = 4 << 20;

type Peers = Partial<
  Record<keyof typeof relaySockets, (socket: net.Socket) => void>
>;

/** 상대가 `peers`인 중계 하나. 적지 않은 상대는 소켓이 없다. */
async function relayWith(peers: Peers) {
  const folder = await folders.within(
    folders.make("babojubot-relay-"),
    "RUNNER_RELAY_FOLDER"
  );
  const host = `127.${randomInt(1, 255)}.${randomInt(256)}.${randomInt(2, 255)}`;
  for (const place of Object.values(inContainer))
    expect(source).toContain(place);
  const file = path.join(folder, "relay.mjs");
  writeFileSync(
    file,
    source
      .replaceAll(inContainer.directory, folder)
      .replaceAll(inContainer.host, host)
  );
  const places: Record<string, string> = relaySockets;
  for (const [name, take] of Object.entries(peers))
    await acquireListener(
      folders,
      () =>
        net.createServer((socket) => {
          // 끝나는 중계는 쓰던 연결도 끊는다.
          socket.on("error", (error) => {
            if (!isDisconnect(error)) throw error;
          });
          take(socket);
        }),
      {
        path: path.join(folder, present(places[name], `the place of ${name}`)),
      },
      `the ${name} peer`
    );
  /** `program`을 자식으로 띄운 중계의 끝. `through`는 중계를 띄우는 프로그램이다. */
  const run = (program: string[], through: string[] = []) =>
    ownedTreeRun(
      folders,
      {
        command: [process.execPath, ...through, file, ...program],
        args: [],
        cwd: folder,
        env: { ...process.env, BABOJUBOT_INBOUND_PORT: String(inboundPort) },
        limitMs: stageTierMs.boot,
      },
      "the relay"
    );
  return { host, run };
}

/** 중계의 자식이 될 프로그램. `connect(port)`는 중계로 가는 연결이다. */
const child = (host: string, body: string) => [
  process.execPath,
  "-e",
  `const net = require("node:net");
const connect = (port) => net.connect(port, ${JSON.stringify(host)}).on("error", () => {});
(async () => { ${body} })();`,
];

describe("the relay inside the runner image", needs("file-path-socket"), () => {
  describe(
    "run with its own folder and address",
    needs("loopback-range"),
    () => {
      /** 받기만 하고 읽지 않는 상대들과, 세 방향을 모두 채운 뒤 `then`을 하는 자식. */
      async function stuck(then: string) {
        const offered: net.Socket[] = [];
        const { host, run } = await relayWith({
          egress: (socket) => socket.pause(),
          // 자식이 듣기 시작한 뒤에야 이 컴퓨터 쪽 연결이 자식으로 밀려든다.
          tools: (socket) =>
            socket.once("data", () => {
              socket.pause();
              for (const each of offered) each.write("i".repeat(flood));
            }),
          inbound: (socket) => {
            socket.pause();
            offered.push(socket);
          },
        });
        const program = child(
          host,
          `net.createServer((socket) => socket.once("data", () => { socket.pause(); ${then} }))
  .listen(${inboundPort}, ${JSON.stringify(host)}, () => {
    for (const port of [${relayPorts.proxy}, ${relayPorts.tools}]) connect(port).write("o".repeat(${flood}));
  });`
        );
        return { program, run };
      }

      it("ends with its program's exit code although every peer stopped reading", async () => {
        const { program, run } = await stuck("process.exit(7);");
        expect(await run(program)).toMatchObject({ code: 7, signal: null });
      });

      it("hands a stop signal to its program and ends with that signal's code although every peer stopped reading", async () => {
        const { program, run } = await stuck(`process.stdout.write("stuck");`);
        const signalling = `const relay = require("node:child_process").spawn(process.execPath, process.argv.slice(1), { stdio: ["ignore", "pipe", "inherit"] });
relay.stdout.once("data", () => relay.kill("SIGTERM"));
relay.once("exit", (code, signal) => process.stdout.write(JSON.stringify({ code, signal })));`;
        const ended = await run(program, ["-e", signalling, "--"]);
        expect(JSON.parse(ended.stdout)).toEqual({ code: 143, signal: null });
      });

      it.each([
        { program: [], code: 2, stderr: "babojubot relay: no program\n" },
        {
          program: ["/nonexistent/program"],
          code: 127,
          stderr:
            "babojubot relay: /nonexistent/program could not start (ENOENT)\n",
        },
      ])(
        "ends with $code and says why when it has no child to wait for",
        async ({ program, code, stderr }) => {
          const quiet = () => {};
          const { run } = await relayWith({
            egress: quiet,
            tools: quiet,
            inbound: quiet,
          });
          expect(await run(program)).toEqual({
            code,
            signal: null,
            stdout: "",
            stderr,
          });
        }
      );

      it("ends with 70 when it cannot listen", async () => {
        const { host, run } = await relayWith({});
        await acquireListener(
          folders,
          () => net.createServer(),
          { port: relayPorts.proxy, host },
          "the taken port"
        );
        expect(await run([process.execPath, "-e", ""])).toEqual({
          code: 70,
          signal: null,
          stdout: "",
          stderr: "babojubot relay: EADDRINUSE\n",
        });
      });

      /** 연결 실패를 알린 줄들. 실행의 표준 오류로 로그인을 판정하는 쪽이 이 줄로 답을 바꾸면 안 된다. */
      function failuresTold(ended: { code: number | null; stderr: string }) {
        expect(ended.code).toBe(0);
        expect(isAuthProblem(ended.stderr)).toBe(false);
        return ended.stderr.trimEnd().split("\n").toSorted();
      }

      it("tells once per direction that this computer's sockets cannot be reached, and still ends as its program does", async () => {
        const { host, run } = await relayWith({});
        const ended = await run(
          child(
            host,
            `for (let count = 0; count < 3; count += 1)
  await new Promise((closed) => connect(${relayPorts.proxy}).once("close", closed));`
          )
        );
        expect(failuresTold(ended)).toEqual([
          "babojubot relay: the reverse connection failed (ENOENT)",
          "babojubot relay: the upstream connection failed (ENOENT)",
        ]);
      });

      it("tells once per direction that the program's own connections failed", async () => {
        let sent = 0;
        let refused = 0;
        let asking: net.Socket | undefined;
        const answer = () => {
          if (refused === 2) asking?.write("told");
        };
        const { host, run } = await relayWith({
          egress: (socket) => socket.pipe(socket),
          tools: (socket) => {
            asking = socket;
            answer();
          },
          // 자식이 듣지 않는 포트로 두 번 밀어 넣는다. 중계는 그 실패마다 이 연결을 끊는다.
          inbound: (socket) => {
            if (sent === 2) return;
            sent += 1;
            socket.once("close", () => {
              refused += 1;
              answer();
            });
            socket.write("i");
          },
        });
        const ended = await run(
          child(
            host,
            `const answered = async (port) => {
  const socket = connect(port);
  socket.write("o");
  await new Promise((data) => socket.once("data", data));
  return socket;
};
for (let count = 0; count < 2; count += 1) (await answered(${relayPorts.proxy})).resetAndDestroy();
(await answered(${relayPorts.tools})).destroy();`
          )
        );
        expect(failuresTold(ended)).toEqual([
          "babojubot relay: the client connection failed (ECONNRESET)",
          "babojubot relay: the local connection failed (ECONNREFUSED)",
        ]);
      });
    }
  );
});
