import { EventEmitter } from "node:events";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  BoundChildFailure,
  boundChild,
  runCommand,
  type WatchedChild,
} from "./bounded-command.ts";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "./lifeline-support.ts";
import { failureOf } from "./failure-of-support.ts";
import { testFolders } from "./test-folders.ts";
import { awaitedLater, lifelineHolder } from "./test-cleanup.ts";
import { outerMarginMs, stageTierMs } from "./test-tiers.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 자식이 출력을 쥔 채 남는 시험의 폴더를 만드는 단계. */
    BOUNDED_FOLDER: Record<string, never>;
    /** 프로그램 한 번을 끝까지 기다리는 단계. */
    BOUNDED_COMMAND_RUN: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
// lifelines는 시험마다 그 시험의 소유자가 얻는다: 스위트 범위 소유자를 두지 않는다(스위트 정의의 `owner.suite`).
let lifelines: TieredLifelineWatch;
beforeEach(async () => {
  lifelines = await acquireLifelines(owner);
});
let count = 0;
const unique = (label: string) => `${label}-${++count}`;
const keep = "setInterval(() => {}, 1000);";
const ignoreTerm = 'process.on("SIGTERM", () => {});';
/** 끝까지 기다리는 실행의 제품 상한과, 그 실행을 감싸는 단계의 상한(티어 모듈의 여유를 더해 제품의 실패가 먼저 난다). */
const commandMs = stageTierMs.step;
const commandCapMs = commandMs + outerMarginMs;
const node = (script: string, limitMs: number) =>
  runCommand(process.execPath, ["-e", script], {
    limitMs,
    maxOutputBytes: 1024,
  });

describe("runCommand", () => {
  it("returns what the program printed and its exit code", async () => {
    expect(
      await owner.step(
        "BOUNDED_COMMAND_RUN",
        () =>
          node(
            `process.stdout.write("hello", () => process.exit(3));`,
            commandMs
          ),
        { cap: commandCapMs }
      )
    ).toMatchObject({ code: 3, killed: false, stdout: "hello" });
  });

  it("ends a command that ignores SIGTERM at its limit", async () => {
    const name = unique("stubborn");
    const run = awaitedLater(
      owner.step("BOUNDED_COMMAND_RUN", () =>
        node(`${ignoreTerm} ${lifelines.hold(name)} ${keep}`, 1_000)
      )
    );
    await lifelines.connected(name);
    expect(await run).toMatchObject({ killed: true });
    await lifelines.closed(name);
  });

  // 끝난 프로그램의 출력을 물려받은 자손이 남아도 기다림은 끝난다. 그 자손은 이 실행이 끄지 않으므로(트리 끄기가 아님) 시험이 끈다.
  it("does not wait for output that a child keeps open", async () => {
    const folder = await owner.within(
      owner.make("babojubot-bounded-"),
      "BOUNDED_FOLDER"
    );
    const pidFile = path.join(folder, "child.pid");
    const name = unique("holder");
    const holder = lifelineHolder(lifelines, name, pidFile);
    owner.own(holder.end, "the child holding the output");
    const child = `${holder.code} ${keep}`;
    // 자식은 번호를 먼저 남긴 뒤 연결을 쥔다(연결이 보이면 정리가 그 번호를 읽을 수 있다). 자식은 대표의 출력을 물려받아 쥔 채 남는다.
    const result = await owner.step(
      "BOUNDED_COMMAND_RUN",
      () =>
        node(
          `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: ["ignore", "inherit", "ignore"], detached: true });
       c.unref();
       process.stdout.write("leader");
       const wait = setInterval(() => { if (require("node:fs").existsSync(${JSON.stringify(pidFile)})) { clearInterval(wait); process.exit(0); } }, 20);`,
          commandMs
        ),
      { cap: commandCapMs }
    );
    expect(result).toMatchObject({ code: 0, killed: false });
    expect(result.stdout).toContain("leader");
    await lifelines.connected(name);
    expect(lifelines.open(name)).toBe(true);
  });

  it("throws the start error of a missing program", async () => {
    const reason = await owner.rejection(
      owner.acquire(
        () =>
          runCommand(path.join(process.cwd(), "no-such-program"), [], {
            limitMs: commandMs,
            maxOutputBytes: 1024,
          }),
        "ends by itself",
        "the missing program",
        { cap: commandCapMs }
      ),
      "BOUNDED_COMMAND_RUN"
    );
    expect(reason).toMatchObject({ code: "ENOENT" });
  });
});

describe("boundChild", () => {
  // SIGKILL로도 끝나지 않는 프로세스(커널 작업에 묶임)는 실제로 만들 수 없어 대역으로 본다. 기다림은 유예 뒤 끝나고 실패한다.
  it("fails when a process does not end after SIGKILL", async () => {
    const signals: string[] = [];
    const stuck = Object.assign(new EventEmitter(), {
      pid: 4242,
      kill: (signal: NodeJS.Signals) => {
        signals.push(signal);
        return true;
      },
    }) satisfies WatchedChild;
    await expect(
      boundChild(stuck, { limitMs: 10, graceMs: 50 })
    ).rejects.toEqual(
      failureOf(BoundChildFailure, {
        detail: { code: "NOT_ENDED_AFTER_KILL", pid: 4242, graceMs: 50 },
      })
    );
    expect(signals).toEqual(["SIGKILL"]);
  });
});
