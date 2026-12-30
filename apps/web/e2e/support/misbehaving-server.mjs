// 고장 난 서버의 실패 경로를 시험하는 가짜 서버. 임시 폴더에 내장 Postgres 폴더·잠금 파일을 만들고 가짜 Postgres를 띄운 뒤 `MISBEHAVE`대로 고장 난다.
// 가짜 Postgres(`MISBEHAVE_POSTGRES`)와 출력을 쥔 자손(`MISBEHAVE_HOLDER`)은 시험의 연결을 쥐는 문장이다. 띄운 뒤 임시 폴더를 `MISBEHAVE_STATE` 파일에 적는다.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { realClock } from "@babojubot/process";
import { breakFake, endActed, FakeFault } from "@babojubot/process/fake-end";
import { removeFolder } from "@babojubot/process/remove-folder";

/** @param {string} name */
function setting(name) {
  const value = process.env[name];
  if (!value) throw new FakeFault({ code: "SETTING_MISSING", setting: name });
  return value;
}

const temp = os.tmpdir();
const dataDir = path.join(temp, "babojubot-pg-fake");
mkdirSync(dataDir);
// 표준 입력은 이 서버가 끝나면 닫힌다. 서버와 함께 끝나는 Postgres는 그것으로 끝난다.
const postgres = spawn(
  process.execPath,
  ["-e", setting("MISBEHAVE_POSTGRES")],
  {
    detached: true,
    stdio: [
      "pipe",
      process.env.MISBEHAVE === "exit-before-ready-output-held"
        ? "inherit"
        : "ignore",
      "ignore",
    ],
    windowsHide: true,
  }
);
postgres.unref();
// 실제 Postgres처럼 잠금 파일에 제 번호가 있다. 정리가 그 번호로 신호하면 남아 있어야 할 가짜가 끝난다.
writeFileSync(
  path.join(dataDir, "postmaster.pid"),
  `${postgres.pid}\n${dataDir}\n`
);
// 서버의 Postgres로 알려지지 않은 자손이다.
const outputHolder =
  process.env.MISBEHAVE === "exit-before-ready-output-held-by-another"
    ? spawn(process.execPath, ["-e", setting("MISBEHAVE_HOLDER")], {
        detached: true,
        stdio: ["ignore", "inherit", "ignore"],
        windowsHide: true,
      })
    : undefined;
outputHolder?.unref();
writeFileSync(
  setting("MISBEHAVE_STATE"),
  JSON.stringify({ temp, outputHeld: outputHolder !== undefined })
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
  case "remove-data-on-stop":
    onStop(() => {
      removeFolder(dataDir, { clock: realClock })
        .then(() => endActed(0))
        .catch(breakFake);
    });
    process.stdout.write(ready);
    break;
  case "leave-data-on-stop":
    onStop(end(0));
    process.stdout.write(ready);
    break;
  case "fail-on-stop":
    onStop(end(3));
    process.stdout.write(ready);
    break;
  case "exit-before-ready-without-temp":
    await removeFolder(temp, { clock: realClock });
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
