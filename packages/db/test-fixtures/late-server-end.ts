// 서버와 진짜 감독 실행기 사이에서 제어 통로를 그대로 잇는다. Postgres를 띄운 때만 시험에 연결하고, 시험이 그 연결을 닫을 때까지 서버의
// 끝을 실행기에 전하지 않는다: 그동안 실행기는 제 트리를 거두지 않는다.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { Duplex } from "node:stream";
import { isDisconnect } from "@babojubot/contracts";
import { present } from "@babojubot/contracts/testing";
import { afterOutput } from "@babojubot/process/after-output";
import { encodeMessage, MessageReader } from "@babojubot/process/fake-program";

const [supervisor, port, programs, ...command] = process.argv.slice(2);
const isPostgres = path.basename(command[0] ?? "") === "postgres";
/** 시험의 통로를 연 셸이 그대로 Postgres가 된다(`exec`): 번호는 같고 Postgres의 자식도 그 통로를 물려받는다. */
const holdingPrograms = [
  "/bin/sh",
  "-c",
  'exec 9<>"$0"; exec "$@"',
  present(programs, "the pipe of the Postgres programs"),
];
const server = new net.Socket({ fd: 3 });
const child = spawn(
  present(supervisor, "the supervisor's file"),
  isPostgres ? [...holdingPrograms, ...command] : command,
  { stdio: ["inherit", "inherit", "inherit", "pipe"] }
);
// Postgres가 물려받을 통로를 이 프로그램은 쥐지 않는다.
closeSync(0);

const pipe = child.stdio[3];
const control = present(
  pipe instanceof Duplex ? pipe : undefined,
  "the supervisor's control channel"
);
const onlyDisconnect = (error: Error) => {
  if (!isDisconnect(error)) throw error;
};
server.on("error", onlyDisconnect);
control.on("error", onlyDisconnect);
const exited = Promise.withResolvers<number>();
child.once("exit", (code) => exited.resolve(code ?? 1));

const told = Promise.withResolvers<void>();
if (isPostgres) {
  const test = net.connect(Number(port), "127.0.0.1");
  test.on("error", onlyDisconnect);
  await once(test, "connect");
  // 시험이 보내는 것은 대표를 강제로 끝내 달라는 말뿐이다(`protocol.rs`의 `kill-leader`). 양쪽 다 실행기와 같은 틀의 메시지로 읽는다.
  const asked = new MessageReader();
  test.on("data", (chunk: Buffer) => {
    for (const message of asked.push(chunk))
      control.write(encodeMessage(message));
  });
  test.once("close", () => told.resolve());
  const answered = new MessageReader();
  control.on("data", (chunk: Buffer) => {
    const messages = answered.push(chunk);
    if (messages.some((message) => message.startsWith("exit-signal ")))
      test.write(encodeMessage("ended"));
  });
} else told.resolve();
server.pipe(control, { end: false });
control.pipe(server, { end: false });
// 강제로 끝난 서버의 끝은 EOF가 아니라 오류로 올 수도 있다.
const serverGone = Promise.withResolvers<void>();
server.once("close", () => serverGone.resolve());
await Promise.race([
  exited.promise,
  Promise.all([serverGone.promise, told.promise]),
]);
control.end();
process.exit(await afterOutput(await exited.promise));
