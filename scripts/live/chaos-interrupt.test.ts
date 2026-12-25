import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { ownedTest } from "@babojubot/process/owned-test";
import { lineMatching, OutputLines } from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 프로그램이 준비 줄을 낼 때까지. */
    CHAOS_INTERRUPT_READY: Record<string, never>;
    /** 첫 Ctrl-C 뒤 프로그램이 멈춤을 알릴 때까지. */
    CHAOS_INTERRUPT_STOPPING: Record<string, never>;
    /** 첫 Ctrl-C 뒤 프로그램이 멈춘 이유를 낼 때까지. */
    CHAOS_INTERRUPT_REASON: Record<string, never>;
  }
}

const handler = new URL("./chaos-interrupt.ts", import.meta.url).href;

ownedTest(
  "a second Ctrl-C ends at once even when nobody reads the output",
  "quick",
  async (owner) => {
    const folder = await owner.within(
      owner.make("chaos-interrupt-"),
      "SCRIPT_TEST_FOLDER"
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
    const exited = owner.observe(child, "exit");
    const errors = new OutputLines({ child, output: "stderr" });
    // 정리는 프로그램을 끈 뒤 닫힘(close)을 기다린다. 읽지 않던 출력은 정리가 시작될 때 흘려보내야 끝까지 읽혀 닫힘이 온다(끝난
    // 프로그램의 출력을 물려받은 자손이 쥐고 있으면 오지 않아 실패한다).
    owner.atClose(() => {
      child.stdout.resume();
      child.stderr.resume();
    });
    // 표준 출력은 읽지 않는다(파이프가 차서 프로그램의 쓰기가 끝나지 않는다). 준비와 첫 Ctrl-C 처리는 오류 출력의 줄로 본다.
    child.stdout.pause();
    await owner.wait(
      owner.observe(errors, "line", { until: lineMatching("ready") }),
      "CHAOS_INTERRUPT_READY",
      { unless: owner.observe(errors, "end") }
    );
    const stopping = owner.observe(errors, "line", {
      until: lineMatching(/^Stopping/),
    });
    const stoppingEnd = owner.observe(errors, "end");
    child.kill("SIGINT");
    await owner.wait(stopping, "CHAOS_INTERRUPT_STOPPING", {
      unless: stoppingEnd,
    });
    child.kill("SIGINT");
    const [code] = await owner.wait(exited, "SCRIPT_CHILD_EXIT");
    assert.equal(code, 130);
  }
);

ownedTest(
  "the first Ctrl-C stops the work with the signal as its reason",
  "quick",
  async (owner) => {
    const folder = await owner.within(
      owner.make("chaos-interrupt-"),
      "SCRIPT_TEST_FOLDER"
    );
    const driver = path.join(folder, "driver.mjs");
    writeFileSync(
      driver,
      `import { installUserInterrupt } from ${JSON.stringify(handler)};
const stop = new AbortController();
installUserInterrupt(stop);
const waiting = setInterval(() => undefined, 1000);
stop.signal.addEventListener("abort", () => {
  clearInterval(waiting);
  const { name, code, detail } = stop.signal.reason;
  process.stdout.write(JSON.stringify({ name, code, detail }) + "\\n");
});
process.stdout.write("ready\\n");
`
    );
    const child = owner.ownChild(() =>
      spawn(process.execPath, [driver], { stdio: ["ignore", "pipe", "ignore"] })
    );
    const output = new OutputLines({ child, output: "stdout" });
    const ended = owner.observe(output, "end");
    const closed = owner.observe(child, "close");
    await owner.wait(
      owner.observe(output, "line", { until: lineMatching("ready") }),
      "CHAOS_INTERRUPT_READY",
      { unless: ended }
    );
    const reason = owner.observe(output, "line", {
      until: lineMatching(/^\{/),
    });
    child.kill("SIGINT");
    const [line] = await owner.wait(reason, "CHAOS_INTERRUPT_REASON", {
      unless: ended,
    });
    assert.deepEqual(JSON.parse(String(line)), {
      name: "StoppedBySignal",
      code: "STOPPED_BY_SIGNAL",
      detail: { signal: "SIGINT" },
    });
    assert.deepEqual(await owner.wait(closed, "SCRIPT_CHILD_EXIT"), [0, null]);
  }
);
