// 고장 난 서버의 실패 경로를 시험하는 가짜 서버. 임시 폴더에 내장 Postgres 폴더·잠금 파일과 가짜 Postgres(잠자는 Node)를 만들고 `MISBEHAVE`대로 고장 난다.
// 시험이 정리를 확인하도록 가짜 Postgres의 pid와 임시 폴더를 `MISBEHAVE_STATE` 파일에 적는다.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { breakFake, endActed, FakeFault } from "@babojubot/process/fake-end";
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
// Node가 받는 번호(32비트)를 넘어, 상태를 묻는 일이 언제나 실패하고 어떤 프로세스도 가리키지 않는다.
const lockedPid =
  process.env.MISBEHAVE === "unanswerable-postgres" ? 2 ** 32 : postgres.pid;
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
  throw new FakeFault({ code: "SETTING_MISSING", setting: "MISBEHAVE_STATE" });
writeFileSync(
  stateFile,
  JSON.stringify({
    postgresPid: postgres.pid,
    outputHolderPid: outputHolder?.pid,
    temp,
  })
);

/**
 * 멈춤 메시지를 받으면 실제 서버처럼 받았다고 답하고, 답을 다 보낸 뒤 `stop`을 부른다.
 * @param {() => void} stop
 * @param {{ answers?: boolean }} [options]
 */
const onStop = (stop, { answers = true } = {}) =>
  process.on("message", (message) => {
    if (
      typeof message !== "object" ||
      message === null ||
      !("type" in message) ||
      message.type !== "babojubot:stop"
    )
      return;
    if (answers && process.send)
      process.send({ type: "babojubot:stop-received" }, () => stop());
    else stop();
  });

/** @param {number} code */
const end = (code) => () => {
  endActed(code).catch(breakFake);
};

const ready = "BaboJUBot server on http://127.0.0.1:9 (misbehaving)\n";
switch (process.env.MISBEHAVE) {
  case "exit-before-ready":
  case "exit-before-ready-output-held":
  case "exit-before-ready-output-held-by-another":
    await endActed(1);
    break;
  case "hang":
    process.stdout.write(ready, (error) => {
      if (error) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    });
    break;
  case "exit-unanswered":
    // 멈추라는 말을 들었다고 답하지 않고 정상 종료한다.
    onStop(end(0), { answers: false });
    process.stdout.write(ready);
    break;
  case "disconnect":
    process.stdout.write(ready, (error) => {
      if (error) throw error;
      process.disconnect();
    });
    setInterval(() => {}, 1000);
    break;
  case "leave-postgres-on-stop":
  case "unanswerable-postgres":
    onStop(() => {
      removeFolder(dataDir)
        .then(() => endActed(0))
        .catch(breakFake);
    });
    process.stdout.write(ready);
    break;
  case "leave-locked-postgres-on-stop":
    onStop(end(0));
    process.stdout.write(ready);
    break;
  case "fail-on-stop":
    onStop(end(3));
    process.stdout.write(ready);
    break;
  case "exit-before-ready-without-temp":
    await removeFolder(temp);
    await endActed(1);
    break;
  case "exit-before-ready-unreadable-lock":
    // 파일 대신 폴더라 읽으면 EISDIR로 실패한다(모든 OS). 잠금 파일이 없는 것(ENOENT)과 다르다.
    mkdirSync(path.join(temp, "babojubot-pg-unreadable", "postmaster.pid"), {
      recursive: true,
    });
    await endActed(1);
    break;
  case "exit-before-ready-undeletable": {
    const locked = path.join(temp, "undeletable");
    mkdirSync(locked);
    writeFileSync(path.join(locked, "file"), "");
    chmodSync(locked, 0o500);
    await endActed(1);
    break;
  }
  default:
    throw new FakeFault({
      code: "SCENE_INVALID",
      scene: `MISBEHAVE ${process.env.MISBEHAVE}`,
    });
}
