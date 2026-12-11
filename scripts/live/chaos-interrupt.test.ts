import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  awaitedLater,
  folderMakeMs,
  withOwner,
} from "@babojubot/process/test-cleanup";
import { readyLine, within } from "@babojubot/process/test-support";

const handler = new URL("./chaos-interrupt.ts", import.meta.url).href;
const handledMs = 30_000;
const endedMs = 10_000;

test("a second Ctrl-C ends at once even when nobody reads the output", () =>
  withOwner(async (owner) => {
    const folder = await owner.within(
      owner.make("chaos-interrupt-"),
      folderMakeMs,
      "the chaos-interrupt folder was not made"
    );
    const driver = path.join(folder, "driver.mjs");
    writeFileSync(
      driver,
      `import { installUserInterrupt } from ${JSON.stringify(handler)};
installUserInterrupt(new AbortController());
process.stdout.write("o".repeat(${4 << 20}));
process.stderr.write("ready\\n");
setInterval(() => undefined, 1000);
`
    );
    const child = owner.ownChild(() =>
      spawn(process.execPath, [driver], { stdio: ["ignore", "pipe", "pipe"] })
    );
    const exited = awaitedLater(once(child, "exit"));
    // 정리는 프로그램을 끈 뒤 닫힘(close)을 기다린다. 읽지 않던 출력은 정리가 시작될 때 흘려보내야 끝까지 읽혀 닫힘이 온다(끝난
    // 프로그램의 출력을 물려받은 자손이 쥐고 있으면 오지 않아 실패한다).
    owner.atClose(() => {
      child.stdout.resume();
      child.stderr.resume();
    });
    // 표준 출력은 읽지 않는다(파이프가 차서 프로그램의 쓰기가 끝나지 않는다). 준비와 첫 Ctrl-C 처리는 오류 출력의 줄로 본다.
    child.stdout.pause();
    await readyLine({ child, output: "stderr" }, "ready", handledMs, endedMs);
    child.kill("SIGINT");
    await readyLine(
      { child, output: "stderr" },
      /^Stopping/,
      handledMs,
      endedMs
    );
    child.kill("SIGINT");
    const [code] = await within(
      exited,
      endedMs,
      "the second Ctrl-C did not end the program"
    );
    assert.equal(code, 130);
  }));
