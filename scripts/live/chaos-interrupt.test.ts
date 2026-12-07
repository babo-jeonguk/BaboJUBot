// 두 번째 Ctrl-C는 비상 종료다: 출력이 다 닿기를 기다리지 않고 바로 끝난다. 표준 출력을 아무도 읽지 않는 파이프면 출력이 영영 닿지
// 않으므로, 출력을 기다리면 사용자가 끝낼 길이 없어진다(#292 외부 리뷰 1회차 SPEC-1). 처리기를 단 프로그램이 읽지 않는 파이프에 큰
// 출력을 낸 뒤 SIGINT를 두 번 받는다. 시험의 상한은 실패 판정용이다: 끝남은 프로그램의 exit 이벤트로 본다.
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
// 프로그램이 준비되고 첫 Ctrl-C를 처리하기까지의 상한, 두 번째 Ctrl-C 뒤 끝나기까지의 상한(실패 판정용, 원래 값 그대로).
const handledMs = 30_000;
const endedMs = 10_000;

// 정리는 소유자가 맡는다: 프로그램을 끄고 닫힘(close)을 확인한 뒤 폴더를 지운다(CODING_STANDARDS.md#정리, #292 외부 리뷰 2회차
// STD-3, 3회차 권고). 정상과 실패가 같은 길이다.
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
