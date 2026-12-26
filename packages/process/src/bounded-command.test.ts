import { EventEmitter } from "node:events";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  BoundChildFailure,
  boundChild,
  CommandOutputOpen,
  readCommand,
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
import { reportAfter, stageTierMs } from "./test-tiers.ts";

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
const commandCapMs = reportAfter(commandMs);
/** 출력이 닫히지 않는 시험의 상한. 자식 둘이 뜨기에 넉넉하고, 그 뒤는 모두 닫힘을 기다리는 시간이다. */
const openOutputMs = 5_000;
const node = (script: string, limitMs: number, maxOutputBytes = 1024) =>
  readCommand(process.execPath, ["-e", script], { limitMs, maxOutputBytes });

describe("readCommand", () => {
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
    ).toEqual({
      code: 3,
      signal: null,
      killed: false,
      stdout: "hello",
      stderr: "",
      excess: { stdout: false, stderr: false },
    });
  });

  // "가"는 UTF-8로 3바이트다. 상한은 글자 수가 아니라 바이트로 재고, 상한에 걸친 글자는 반쪽으로 남기지 않는다.
  it.each([
    { bytes: 6, stdout: "가가", over: false },
    { bytes: 5, stdout: "가", over: true },
  ])(
    "keeps at most $bytes bytes and tells whether it dropped the rest",
    async ({ bytes, stdout, over }) => {
      expect(
        await owner.step(
          "BOUNDED_COMMAND_RUN",
          () => node(`process.stdout.write("가가");`, commandMs, bytes),
          { cap: commandCapMs }
        )
      ).toMatchObject({
        code: 0,
        stdout,
        excess: { stdout: over, stderr: false },
      });
    }
  );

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

  // 출력을 물려받은 자손이 남으면 출력이 다 왔는지 모르므로 답으로 돌려주지 않는다. 그 자손은 이 실행이 끄지 않으므로(트리 끄기가 아님) 시험이 끈다.
  it("fails with what it read when a child keeps the output open", async () => {
    const folder = await owner.within(
      owner.make("babojubot-bounded-"),
      "BOUNDED_FOLDER"
    );
    const pidFile = path.join(folder, "child.pid");
    const name = unique("holder");
    const holder = lifelineHolder(
      lifelines,
      name,
      pidFile,
      `process.send("held");`
    );
    owner.own(holder.end, "the child holding the output");
    const child = `${holder.code} ${keep}`;
    // 자식은 번호를 먼저 남긴 뒤 연결을 쥔다(연결이 보이면 정리가 그 번호를 읽을 수 있다). 자식은 대표의 출력을 물려받아 쥔 채 남는다.
    const reason = await owner.rejection(
      owner.acquire(
        () =>
          node(
            `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: ["ignore", "inherit", "ignore", "ipc"], detached: true });
       process.stdout.write("leader");
       c.once("exit", () => process.exit(4)); c.on("message", () => process.exit(0));`,
            openOutputMs
          ),
        "ends by itself",
        "the command whose output stays open",
        { cap: commandCapMs }
      ),
      "BOUNDED_COMMAND_RUN"
    );
    expect(reason).toEqual(
      failureOf(CommandOutputOpen, {
        run: {
          code: 0,
          signal: null,
          killed: false,
          stdout: "leader",
          stderr: "",
          excess: { stdout: false, stderr: false },
        },
      })
    );
    await lifelines.connected(name);
    expect(lifelines.open(name)).toBe(true);
  });

  it("throws the start error of a missing program", async () => {
    const reason = await owner.rejection(
      owner.acquire(
        () =>
          readCommand(path.join(process.cwd(), "no-such-program"), [], {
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

describe("runCommand", () => {
  it("tells the exit code of a command whose output goes nowhere", async () => {
    expect(
      await owner.step(
        "BOUNDED_COMMAND_RUN",
        () =>
          runCommand(
            process.execPath,
            ["-e", `process.stdout.write("hello", () => process.exit(3));`],
            { limitMs: commandMs }
          ),
        { cap: commandCapMs }
      )
    ).toEqual({ code: 3, signal: null, killed: false });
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
