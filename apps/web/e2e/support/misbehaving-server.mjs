// 고장 난 서버의 실패 경로를 시험하는 가짜 서버. 임시 폴더에 내장 Postgres 폴더·잠금 파일과 가짜 Postgres(잠자는 Node)를 만들고 `MISBEHAVE`대로 고장 난다.
// 시험이 정리를 확인하도록 가짜 Postgres의 pid와 임시 폴더를 `MISBEHAVE_STATE` 파일에 적는다.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeFolder } from "@babojubot/process/remove-folder";
import { entryState } from "@babojubot/process/test-support";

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
// 이 사용자가 상태를 물을 수 없는 시스템 프로세스의 번호를 적는다. 멈출 때 잠금 파일을 지워 신호의 대상이 되지 않게 한다.
const lockedPid =
  process.env.MISBEHAVE === "unanswerable-postgres"
    ? process.platform === "win32"
      ? 4
      : 1
    : postgres.pid;
writeFileSync(
  path.join(dataDir, "postmaster.pid"),
  `${lockedPid}\n${dataDir}\n`
);
// 잠금 파일이 없어 서버의 Postgres로 알려지지 않은 자손이다.
const outputHolder =
  process.env.MISBEHAVE === "exit-before-ready-output-held-by-another"
    ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: ["ignore", "inherit", "ignore"],
        windowsHide: true,
      })
    : undefined;
outputHolder?.unref();
const stateFile = process.env.MISBEHAVE_STATE;
if (!stateFile)
  throw new Error("misbehaving server: MISBEHAVE_STATE is not set");
writeFileSync(
  stateFile,
  JSON.stringify({
    postgresPid: postgres.pid,
    outputHolderPid: outputHolder?.pid,
    temp,
  })
);

/** @param {() => void} stop */
const onStop = (stop) =>
  process.on("message", (message) => {
    if (
      typeof message === "object" &&
      message !== null &&
      "type" in message &&
      message.type === "babojubot:stop"
    )
      stop();
  });

const ready = "BaboJUBot server on http://127.0.0.1:9 (misbehaving)\n";
switch (process.env.MISBEHAVE) {
  case "exit-before-ready":
  case "exit-before-ready-output-held":
  case "exit-before-ready-output-held-by-another":
    process.exit(1);
    break;
  case "hang":
    process.stdout.write(ready, () =>
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    );
    break;
  case "exit-unread":
    // 채널을 읽지 않은 채, 시험이 파일을 만들면 스스로 정상 종료한다.
    process.stdout.write(ready, () => {
      const cell = new Int32Array(new SharedArrayBuffer(4));
      while (entryState(`${stateFile}.exit`) === "absent")
        Atomics.wait(cell, 0, 0, 20);
      process.exit(0);
    });
    break;
  case "disconnect":
    process.stdout.write(ready, () => process.disconnect());
    setInterval(() => {}, 1000);
    break;
  case "leave-postgres-on-stop":
  case "unanswerable-postgres":
    onStop(() => {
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
  case "leave-locked-postgres-on-stop":
    onStop(() => process.exit(0));
    process.stdout.write(ready);
    break;
  case "fail-on-stop":
    onStop(() => process.exit(3));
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
