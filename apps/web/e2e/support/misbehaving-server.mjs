// server-process.ts의 실패 경로를 시험하는 가짜 서버. 실제 서버처럼 임시 폴더에 내장 Postgres 폴더·잠금 파일과 가짜 Postgres(잠자는 Node)를 만든다.
// 그 뒤 `MISBEHAVE`대로 고장 나고, 가짜 Postgres의 pid와 임시 폴더를 `MISBEHAVE_STATE` 파일에 적는다(시험이 정리를 확인한다).
// hang은 이벤트 루프를 막아 멈춤 메시지를 읽지도 끝나지도 않고, leave-postgres-on-stop은 잠금 파일까지 지우고 0으로 끝나도 가짜 Postgres는 살아 있다.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeFolder } from "@babojubot/process/remove-folder";

const temp = os.tmpdir();
const dataDir = path.join(temp, "babojubot-pg-fake");
mkdirSync(dataDir);
const postgres = spawn(
  process.execPath,
  ["-e", "setInterval(() => {}, 1000)"],
  {
    detached: true,
    stdio:
      process.env.MISBEHAVE === "exit-before-ready-output-held"
        ? ["ignore", "inherit", "ignore"]
        : "ignore",
    windowsHide: true,
  }
);
postgres.unref();
writeFileSync(
  path.join(dataDir, "postmaster.pid"),
  `${postgres.pid}\n${dataDir}\n`
);
const stateFile = process.env.MISBEHAVE_STATE;
if (!stateFile)
  throw new Error("misbehaving server: MISBEHAVE_STATE is not set");
writeFileSync(stateFile, JSON.stringify({ postgresPid: postgres.pid, temp }));

const ready = "BaboJUBot server on http://127.0.0.1:9 (misbehaving)\n";
switch (process.env.MISBEHAVE) {
  case "exit-before-ready":
  case "exit-before-ready-output-held":
    process.exit(1);
    break;
  case "hang":
    process.stdout.write(ready, () =>
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    );
    break;
  case "disconnect":
    process.stdout.write(ready, () => process.disconnect());
    setInterval(() => {}, 1000);
    break;
  case "leave-postgres-on-stop":
    process.on("message", (message) => {
      if (
        typeof message !== "object" ||
        message === null ||
        !("type" in message) ||
        message.type !== "babojubot:stop"
      )
        return;
      removeFolder(dataDir).then(
        () => process.exit(0),
        (error) => {
          console.error("[misbehaving-server] data folder not removed", error);
          process.exit(1);
        }
      );
    });
    process.stdout.write(ready);
    break;
  case "exit-before-ready-without-temp":
    await removeFolder(temp);
    process.exit(1);
    break;
  case "exit-before-ready-unreadable-lock":
    // 파일 대신 폴더라 읽으면 EISDIR로 실패한다(모든 OS). 잠금 파일이 없는 것(ENOENT)과 다르다.
    mkdirSync(path.join(temp, "babojubot-pg-unreadable", "postmaster.pid"), {
      recursive: true,
    });
    process.exit(1);
    break;
  case "exit-before-ready-undeletable": {
    const locked = path.join(temp, "undeletable");
    mkdirSync(locked);
    writeFileSync(path.join(locked, "file"), "");
    chmodSync(locked, 0o500);
    process.exit(1);
    break;
  }
  default:
    throw new Error(`unknown MISBEHAVE ${process.env.MISBEHAVE}`);
}
