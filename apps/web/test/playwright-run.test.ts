import { spawn, type ChildProcess } from "node:child_process";
import { Writable } from "node:stream";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { TimeoutFailure } from "@babojubot/process";
import { failureOf, sameAs, testFolders } from "@babojubot/process/testing";
import { outerMarginMs, readyLine } from "@babojubot/process/test-support";
import { expect, it } from "vitest";
import { runToEnd, runToEndStopMs } from "../e2e/support/playwright-run.ts";

const runMs = 30_000;
const readyMs = 10_000;
/**
 * 시험 시한: 준비 기다림과 runToEnd의 최악의 길(이 시한 + 끈 뒤 확인 둘)에 여유를 더한다. 정리는 소유자의 hook이 러너 시한 밖에서
 * 단계마다의 기한으로 돈다(`testFolders`).
 */
const testMs = readyMs + runMs + 2 * runToEndStopMs + outerMarginMs;

// 자식과 그 출력을 물려받은 자손은 한 정리 단위다. 끝난 자식에는 Node가 신호를 보내지 않는다.
const folders = testFolders(undefined, { stopTimeoutMs: runToEndStopMs });

function spawnChild(code: string) {
  const child = folders.ownChild(() =>
    spawn(process.execPath, ["-e", code], {
      // 넷째 파이프는 정리가 닫을 때까지 열려 있다. Node는 자식이 끝나면 stdin을 닫지만 이것은 닫지 않는다.
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    })
  );
  // 정리의 첫 동기 단계에서 넷째 파이프를 닫는다: 그것을 읽는 자손이 끝나야 출력이 닫혀 자식의 닫힘이 온다.
  folders.atClose(() => {
    const fourth = child.stdio[3];
    if (fourth instanceof Writable) fourth.end();
  });
  return child;
}

/** 끈 자식은 POSIX·Windows 모두 종료 코드 없이 SIGKILL로 끝난 것으로 보인다(Windows의 libuv는 끈 신호를 `exit_signal`로 넘긴다). */
function expectKilled(child: ChildProcess) {
  expect({ code: child.exitCode, signal: child.signalCode }).toEqual({
    code: null,
    signal: "SIGKILL",
  });
}

it(
  "stops the child and sees it end when reading its output fails",
  async () => {
    const child = spawnChild(
      'console.log("ready"); setInterval(() => {}, 1000);'
    );
    const ready = awaitedLater(readyLine(child, "ready", readyMs));
    const running = awaitedLater(
      runToEnd(child, { timeoutMs: runMs, what: "the child" })
    );
    await ready;
    const injected = new Error("injected output failure");
    child.stdout.destroy(injected);
    const failure = await running.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toEqual(failureOf(Error, { cause: sameAs(injected) }));
    // 거절된 때에는 도움이 SIGKILL로 끈 자식의 끝이 이미 보였다.
    expectKilled(child);
  },
  testMs
);

// 자손은 자식이 넘긴 이 시험의 넷째 파이프가 끝나면 끝나므로 정리가 끝낸다.
it(
  "reports a descendant that still holds the output after the child is stopped",
  async () => {
    const child = spawnChild(
      `
      const { spawn } = require("node:child_process");
      const descendant = spawn(process.execPath, ["-e", "require('node:fs').createReadStream('', { fd: 3 }).on('close', () => process.exit(0)).resume();"], {
        stdio: ["ignore", "ignore", "inherit", 3],
      });
      descendant.once("spawn", () => console.log("ready"));
      setInterval(() => {}, 1000);
    `
    );
    const ready = awaitedLater(readyLine(child, "ready", readyMs));
    const running = awaitedLater(
      runToEnd(child, { timeoutMs: runMs, what: "the child" })
    );
    await ready;
    const injected = new Error("injected output failure");
    child.stdout.destroy(injected);
    const failure = await running.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toEqual(
      failureOf(Error, {
        cause: failureOf(AggregateError, {
          errors: [
            sameAs(injected),
            failureOf(TimeoutFailure, {
              what: "the child: the output of the stopped child did not close",
              ms: runToEndStopMs,
            }),
          ],
        }),
      })
    );
    expectKilled(child);
  },
  testMs
);
