import { present, TestEvidenceFailure } from "@babojubot/contracts/testing";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  constants,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fakeSupervisorProgram,
  unnamedStart,
  type FakeSupervisor,
} from "./fake-supervisor-support.ts";
import { hasErrorCode, settled } from "@babojubot/contracts";
import {
  launchTree,
  prepareSupervisor,
  runTree,
  type TreeStdio,
} from "./launch.ts";
import { supervisorBuild } from "./supervisor.ts";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "./lifeline-support.ts";
import { supervisorProtocol, type SupervisorProblem } from "./supervisor.ts";
import {
  acquireRun,
  awaitedLater,
  lifelineHolder,
  preparingProcessMs,
  treeRunEndMs,
  treeStopMs,
} from "./test-cleanup.ts";
import { testFolders } from "./test-folders.ts";
import { stageTierMs, reportAfter } from "./test-tiers.ts";
import {
  SpawnStartFailure,
  trialLimitMs,
  type HoldRefusal,
  type StartUnknown,
  type SupervisedTree,
} from "./supervised.ts";
import { failureOf } from "./failure-of-support.ts";
import { diagnosticsIn, manualClock, reportedPid } from "./test-support.ts";
import { realClock, type Clock } from "./clock.ts";
import { callArming } from "./call-arming-support.ts";
import { entryState } from "./entry-state-support.ts";
import { makeFifo } from "./fifo-support.ts";
import { needs } from "./vitest-needs-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 시험이 실행할 스크립트를 둘 폴더를 만드는 단계. */
    LAUNCH_FOLDER: Record<string, never>;
    /** 놓기에서 트리를 끄고 끝나기를 기다리는 단계. */
    LAUNCH_TREE_RELEASE: Record<string, never>;
    /** 본문이 트리를 끄고 끝나기를 기다리는 단계. */
    LAUNCH_TREE_STOP: Record<string, never>;
    /** 트리가 시작을 알리기까지. */
    LAUNCH_TREE_STARTED: Record<string, never>;
    /** 트리의 대표가 끝나기까지. */
    LAUNCH_TREE_EXITED: Record<string, never>;
    /** 시험이 실행할 스크립트를 쓰는 단계. */
    LAUNCH_SCRIPT_WRITE: Record<string, never>;
    /** 스크립트에 실행 권한을 주는 단계. */
    LAUNCH_SCRIPT_MODE: Record<string, never>;
    /** 프로그램의 표준 출력이 닫히기까지. */
    LAUNCH_STDOUT_CLOSE: Record<string, never>;
    /** 프로그램의 표준 오류가 닫히기까지. */
    LAUNCH_STDERR_CLOSE: Record<string, never>;
    /** 실행 시도의 표식 파일을 읽는 단계. */
    LAUNCH_MARKER_READ: Record<string, never>;
    /** 프로그램이 남긴 번호 파일을 읽는 단계. */
    LAUNCH_PID_READ: Record<string, never>;
    /** 정리에서 감독 실행기를 다시 준비하는 단계. */
    LAUNCH_SUPERVISOR_RESTORE: Record<string, never>;
    /** 감독 실행기의 끝 확인 답을 기다리는 단계. */
    LAUNCH_SUPERVISOR_CONFIRM: Record<string, never>;
    /** runTree 실행이 끝나기를 기다리는 단계. */
    LAUNCH_TREE_RUN_END: Record<string, never>;
    /** runTree가 받은 시계에 상한 타이머를 걸기까지. */
    LAUNCH_TREE_LIMIT_SET: Record<string, never>;
  }
}

// 강제 종료 신호가 실행기에 닿지 않는 길: 무장한 호출이 띄운 자식만, 실제 자식은 그대로 두고 kill을 받지 않는 얼굴로 넘긴다.
const unkillable = callArming<{ refused: number }>();
/** 실행기를 띄우는 호출이 만드는 통로의 결함. `none-opened`는 Node가 핸들이 모자라 띄우지 못했을 때처럼 통로를 하나도 만들지 않는다. */
const brokenPipes = callArming<{
  kind: "none-opened" | "no-control" | "closed-at-refusal";
}>();
/** 실행기가 `hold-for-stop`을 거절하고 닫은 뒤의 통로: 그 말이 든 쓰기까지만 가고, 다음 쓰기는 답을 읽기 전에 EPIPE로 실패한다. */
function closedAtRefusal(control: Duplex) {
  let closed = false;
  const seen = new Duplex({
    read() {},
    writev(chunks: { chunk: Buffer }[], done) {
      if (closed) {
        done(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
        return;
      }
      const sent = Buffer.concat(chunks.map(({ chunk }) => chunk));
      closed = sent.includes("hold-for-stop");
      control.write(sent);
      done();
    },
    destroy(error, done) {
      control.destroy();
      done(error);
    },
  });
  control.on("data", (chunk: Buffer) => seen.push(chunk));
  control.once("close", () => seen.destroy());
  return seen;
}
/** 실제 자식은 그대로 두고 `key`만 바꾼 얼굴. */
const withInstead = (program: ChildProcess, key: string, value: unknown) =>
  new Proxy(program, {
    get(target, asked) {
      if (asked === key) return value;
      const own: unknown = Reflect.get(target, asked, target);
      return typeof own === "function" ? (own.bind(target) as unknown) : own;
    },
  });
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  const launched = (...args: Parameters<typeof real.spawn>) => {
    const broken = brokenPipes.current()?.kind;
    switch (broken) {
      case "none-opened": {
        const unstarted = new real.ChildProcess();
        process.nextTick(() =>
          unstarted.emit(
            "error",
            Object.assign(new Error("spawn EMFILE"), { code: "EMFILE" })
          )
        );
        return unstarted;
      }
      case "no-control": {
        const program = real.spawn(...args);
        return withInstead(program, "stdio", program.stdio.slice(0, 3));
      }
      case "closed-at-refusal": {
        const program = real.spawn(...args);
        const control = program.stdio[3];
        if (!(control instanceof Duplex))
          throw new TestEvidenceFailure({
            code: "VALUE_MISSING",
            what: "the supervisor's control channel",
          });
        return withInstead(program, "stdio", [
          ...program.stdio.slice(0, 3),
          closedAtRefusal(control),
        ]);
      }
      case undefined:
        break;
    }
    const launchedChild = real.spawn(...args);
    const arming = unkillable.current();
    if (!arming) return launchedChild;
    return withInstead(launchedChild, "kill", () => {
      arming.refused++;
      return true;
    });
  };
  return { ...real, spawn: launched };
});

const launchModule = JSON.stringify(
  pathToFileURL(path.join(import.meta.dirname, "launch.ts")).href
);
const clockModule = JSON.stringify(
  pathToFileURL(path.join(import.meta.dirname, "clock.ts")).href
);
const supervisorModule = JSON.stringify(
  pathToFileURL(path.join(import.meta.dirname, "supervisor.ts")).href
);
/** runTree 시험이 실행에 주는 상한 가운데 가장 긴 것. */
const treeRunLimitMs = 10_000;
const owner = testFolders({ tier: "process" });
/**
 * 제품 상한을 감싸는 기다림의 상한: 그 제품 상한에 티어 모듈의 여유를 더해, 멈춘 길에서 제품의 실패가 먼저 난다.
 * 따로 띄우는 동기 자식(`separately`)의 `timeout`도 준비의 상한을 쓴다(여유는 자식 node가 뜨는 몫).
 */
const treeStopCapMs = reportAfter(treeStopMs);
const preparingCapMs = reportAfter(preparingProcessMs);
const treeRunEndCapMs = reportAfter(treeRunEndMs);
let lifelines: TieredLifelineWatch;
let dataDir = "";

// lifelines는 시험마다 그 시험의 소유자가 얻는다: 스위트 범위 소유자를 두지 않는다(스위트 정의의 `owner.suite`).
beforeEach(async () => {
  lifelines = await acquireLifelines(owner);
});
// 시험 스크립트 폴더는 시험마다 그 시험의 트리 소유자가 만든다. 트리를 끈 것을 확인한 뒤에만 지운다.
beforeEach(async () => {
  dataDir = await owner.within(
    owner.make("babojubot-launch-"),
    "LAUNCH_FOLDER"
  );
});

const keep = "setInterval(() => {}, 1000);";
const ignoreTerm = 'process.on("SIGTERM", () => {});';
const child = (name: string, options: string, body = "") =>
  `process.getBuiltinModule("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`${lifelines.hold(name)} ${body} ${keep}`)}], ${options});`;
/**
 * macOS는 `ps -E`의 한 줄(실행 인자 뒤에 환경이 공백으로 이어 붙는다)뿐이라 항목의 경계를 알 수 없어, 공백이 없는 표식 하나가 공백 사이에 통째로 있는지만 본다.
 * OS마다 모양이 다른 그 줄을 공백으로 나눠 항목 목록으로 돌려주지 않는다.
 */
function carriesLease(pid: number, lease: string): boolean {
  const mark = new RegExp(`^BABOJUBOT_PROCESS_LEASE(_\\d+)?=${lease}$`);
  if (process.platform === "linux")
    return readFileSync(`/proc/${pid}/environ`, "latin1")
      .split("\0")
      .some((entry) => mark.test(entry));
  // ps가 실패하면(띄우기 오류, 종료 코드, 상한의 SIGKILL) 그 오류가 원인 그대로 던져진다.
  const listing = execFileSync(
    "ps",
    ["-E", "-ww", "-o", "command=", "-p", String(pid)],
    { encoding: "utf8", timeout: stageTierMs.step, killSignal: "SIGKILL" }
  );
  return new RegExp(
    `(^|\\s)BABOJUBOT_PROCESS_LEASE(_\\d+)?=${lease}(\\s|$)`
  ).test(listing);
}
/** 자식을 대표의 그룹 밖에 띄운다. macOS의 실행기는 그룹을 떠난 것을 끄지 않아(launch-stop.test.ts) 그룹 안에 둔다. */
const apart = JSON.stringify({
  stdio: "ignore",
  detached: process.platform !== "darwin",
});
let count = 0;
const unique = (label: string) => `${label}-${++count}`;

function ownedTree(options: Parameters<typeof launchTree>[0]) {
  return owner.acquire(
    () => launchTree(options),
    (tree, deadline) => deadline.within(tree.stop(), "LAUNCH_TREE_RELEASE"),
    "a launched tree",
    { releaseCap: treeStopCapMs }
  );
}

function launch(script: string, stdin: "ignore" | "pipe" = "ignore") {
  return ownedTree({
    command: [process.execPath, "-e", script],
    args: [],
    cwd: process.cwd(),
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    stdio: [stdin, "ignore", "ignore"],
    clock: realClock,
  });
}

describe("launchTree", () => {
  it("stops the leader and a child that ignores SIGTERM", async () => {
    const leader = unique("leader");
    const stubborn = unique("stubborn");
    const tree = launch(
      `${lifelines.hold(leader)} ${child(stubborn, '{ stdio: "ignore" }', ignoreTerm)} ${keep}`
    );
    expect(
      await owner.wait(
        owner.observe(tree.started, "the tree's start"),
        "LAUNCH_TREE_STARTED"
      )
    ).toEqual({ kind: "running", leaderPid: expect.any(Number) });
    await lifelines.connected(leader);
    await lifelines.connected(stubborn);
    await owner.step("LAUNCH_TREE_STOP", () => tree.stop(), {
      cap: treeStopCapMs,
    });
    await lifelines.closed(leader);
    await lifelines.closed(stubborn);
  });

  it(
    "stops a child that left for a new session",
    needs("ending-found-programs"),
    async () => {
      const leader = unique("leader");
      const moved = unique("moved");
      const tree = launch(
        `${lifelines.hold(leader)} ${child(moved, '{ stdio: "ignore", detached: true }', ignoreTerm)} ${keep}`
      );
      await lifelines.connected(moved);
      await owner.step("LAUNCH_TREE_STOP", () => tree.stop(), {
        cap: treeStopCapMs,
      });
      await lifelines.closed(leader);
      await lifelines.closed(moved);
    }
  );

  // 대표가 먼저 끝나도 그 자손은 stop()까지 돈다(모든 시스템이 같다). Windows에서 대표가 끝나며 남긴 자손도 stop()이 끈다.
  // Windows의 Node.js는 detached가 아닌 자식을 자기가 끝날 때 함께 끄므로, 대표보다 오래 남는 자식은 detached로 만든다.
  it("keeps what a leader left until stop, then stops it", async () => {
    const left = unique("left");
    const tree = launch(
      `${child(left, apart)} process.stdin.once("data", () => process.exit(3));`,
      "pipe"
    );
    await lifelines.connected(left);
    present(tree.stdin, "the leader's input").write("end\n");
    expect(
      await owner.wait(
        owner.observe(tree.exited, "the tree's exit"),
        "LAUNCH_TREE_EXITED"
      )
    ).toMatchObject({ code: 3 });
    await lifelines.answers(left);
    await owner.step("LAUNCH_TREE_STOP", () => tree.stop(), {
      cap: treeStopCapMs,
    });
    await lifelines.closed(left);
  });

  it(
    "interrupts, before it stops, a program whose start was not told yet",
    needs("signal-handling"),
    async () => {
      const tree = launch(keep);
      tree.interrupt();
      await owner.step("LAUNCH_TREE_STOP", () => tree.stop(), {
        cap: treeStopCapMs,
      });
      expect(
        await owner.wait(
          owner.observe(tree.exited, "the tree's exit"),
          "LAUNCH_TREE_EXITED"
        )
      ).toEqual({ code: null, signal: "SIGINT" });
    }
  );

  it("ends only the leader on killLeader, and the rest on stop", async () => {
    const leader = unique("leader");
    const left = unique("left");
    const tree = launch(
      `${lifelines.hold(leader)} ${child(left, apart)} ${keep}`
    );
    await lifelines.connected(leader);
    await lifelines.connected(left);
    tree.killLeader();
    await owner.wait(
      owner.observe(tree.exited, "the tree's exit"),
      "LAUNCH_TREE_EXITED"
    );
    await lifelines.closed(leader);
    await lifelines.answers(left);
    await owner.step("LAUNCH_TREE_STOP", () => tree.stop(), {
      cap: treeStopCapMs,
    });
    await lifelines.closed(left);
  });

  it("leaves other trees running", async () => {
    const ours = unique("ours");
    const theirs = unique("theirs");
    const tree = launch(`${child(ours, apart)} ${keep}`);
    const other = launch(`${child(theirs, apart)} ${keep}`);
    await lifelines.connected(ours);
    await lifelines.connected(theirs);
    await owner.step("LAUNCH_TREE_STOP", () => tree.stop(), {
      cap: treeStopCapMs,
    });
    await lifelines.closed(ours);
    await lifelines.answers(theirs);
    await owner.step("LAUNCH_TREE_STOP", () => other.stop(), {
      cap: treeStopCapMs,
    });
    await lifelines.closed(theirs);
  });

  // 트리 안에서 다시 띄운 트리(작업자가 돌리는 시험 등)가 새 세션·새 묶음으로 나가도, 바깥 트리의 stop()이 닿는다.
  it("stops a tree started inside it", async () => {
    const inner = unique("inner");
    const script = path.join(dataDir, `${inner}.mjs`);
    await owner.step("LAUNCH_SCRIPT_WRITE", () =>
      writeFile(
        script,
        `import { realClock } from ${clockModule};
       import { launchTree, prepareSupervisor } from ${launchModule};
       const supervisor = await prepareSupervisor({ clock: realClock });
       if (!supervisor.ok) throw new Error(supervisor.reason);
       launchTree({
         clock: realClock,
         command: [process.execPath, "-e", ${JSON.stringify(`${lifelines.hold(inner)} ${keep}`)}],
         args: [],
         cwd: process.cwd(),
         env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
         stdio: ["ignore", "ignore", "ignore"],
       });
       setInterval(() => {}, 1000);`
      )
    );
    const tree = ownedTree({
      command: [process.execPath, script],
      args: [],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      stdio: ["ignore", "ignore", "ignore"],
      clock: realClock,
    });
    await lifelines.connected(inner);
    await owner.step("LAUNCH_TREE_STOP", () => tree.stop(), {
      cap: treeStopCapMs,
    });
    await lifelines.closed(inner);
  });

  it("reports a program that cannot start, and stops at once", async () => {
    const tree = ownedTree({
      command: [path.join(dataDir, "no-such-program")],
      args: [],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "ignore", "ignore"],
      clock: realClock,
    });
    // 시작 오류는 Node.js의 spawn과 같은 이름(ENOENT)으로 남는다. 실행기가 띄우지 못한 프로그램도 마찬가지다.
    expect(
      await owner.wait(
        owner.observe(tree.started, "the tree's start"),
        "LAUNCH_TREE_STARTED"
      )
    ).toMatchObject({
      kind: "not-started",
      error: failureOf(SpawnStartFailure, { code: "ENOENT" }),
    });
    await owner.step("LAUNCH_TREE_STOP", () => tree.stop(), {
      cap: treeStopCapMs,
    });
  });

  // 서버가 강제로 끝나면 제어 통로가 끊기고 감독 실행기가 자기 트리를 끄고 끝을 확인한다(다음 시작의 복구에 맡기지 않는다).
  // 서버는 이 시험이 띄운 트리의 대표이고, killLeader로 서버만 강제로 끝낸다.
  it("stops the tree when the process that launched it is killed", async () => {
    const leader = unique("leader");
    const stubborn = unique("stubborn");
    const script = path.join(dataDir, `${leader}.mjs`);
    await owner.step("LAUNCH_SCRIPT_WRITE", () =>
      writeFile(
        script,
        `import { realClock } from ${clockModule};
       import { launchTree, prepareSupervisor } from ${launchModule};
       const supervisor = await prepareSupervisor({ clock: realClock });
       if (!supervisor.ok) throw new Error(supervisor.reason);
       launchTree({
         clock: realClock,
         command: [process.execPath, "-e", ${JSON.stringify(`${lifelines.hold(leader)} ${child(stubborn, '{ stdio: "ignore" }', ignoreTerm)} ${ignoreTerm} ${keep}`)}],
         args: [],
         cwd: process.cwd(),
         env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
         stdio: ["ignore", "ignore", "ignore"],
       });
       setInterval(() => {}, 1000);`
      )
    );
    const server = ownedTree({
      command: [process.execPath, script],
      args: [],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      stdio: ["ignore", "ignore", 2],
      clock: realClock,
    });
    await lifelines.connected(leader);
    await lifelines.connected(stubborn);
    server.killLeader();
    await owner.wait(
      owner.observe(server.exited, "the tree's exit"),
      "LAUNCH_TREE_EXITED"
    );
    await lifelines.closed(leader);
    await lifelines.closed(stubborn);
  });

  it("gives the program its input file, puts its output after what the file held, and tells its number", async () => {
    const input = path.join(dataDir, "input");
    const output = path.join(dataDir, "output");
    await owner.step("LAUNCH_SCRIPT_WRITE", () =>
      Promise.all([writeFile(input, "given"), writeFile(output, "before\n")])
    );
    const { file } = owner.acquire(
      () => ({ file: openSync(input, "r") }),
      async (opened) => closeSync(opened.file),
      "the input file"
    );
    const tree = ownedTree({
      command: [
        process.execPath,
        "-e",
        `const fs = process.getBuiltinModule("node:fs"); fs.writeSync(1, fs.readFileSync(0, "utf8") + "\\n"); fs.writeSync(2, String(process.pid));`,
      ],
      args: [],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      stdio: [file, "ignore", "ignore"],
      output,
      clock: realClock,
    });
    const started = await owner.wait(
      owner.observe(tree.started, "the tree's start"),
      "LAUNCH_TREE_STARTED"
    );
    await owner.wait(
      owner.observe(tree.exited, "the tree's exit"),
      "LAUNCH_TREE_EXITED"
    );
    await owner.step("LAUNCH_TREE_STOP", () => tree.stop(), {
      cap: treeStopCapMs,
    });
    const written = await owner.step("LAUNCH_MARKER_READ", () =>
      readFile(output, "utf8")
    );
    const [held, given, pid] = written.split("\n");
    expect([held, given]).toEqual(["before", "given"]);
    expect(started).toEqual({ kind: "running", leaderPid: Number(pid) });
  });

  it("does not start a program whose output file cannot be opened", async () => {
    const ran = path.join(dataDir, "ran");
    const tree = ownedTree({
      command: [
        process.execPath,
        "-e",
        `process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(ran)}, "");`,
      ],
      args: [],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      stdio: ["ignore", "ignore", "ignore"],
      output: dataDir,
      clock: realClock,
    });
    expect(
      await owner.wait(
        owner.observe(tree.started, "the tree's start"),
        "LAUNCH_TREE_STARTED"
      )
    ).toMatchObject({
      kind: "not-started",
      failure: { code: "SUPERVISOR_FAILED" },
    });
    // 떴다가 거절된 프로그램이면 끝을 본 뒤에 표식이 남아 있다.
    await owner.step("LAUNCH_TREE_STOP", () => tree.stop(), {
      cap: treeStopCapMs,
    });
    expect(
      await owner.step("LAUNCH_MARKER_READ", async () => entryState(ran))
    ).toBe("absent");
  });

  // 대표는 처음 받은 신호를 적고 끝난다. 트리 전체에 가는 SIGTERM이 먼저 왔다면 그것이 적힌다.
  describe(
    "of a program stopped by an interrupt",
    needs("signal-handling"),
    () => {
      const interruptFirst = {
        lostGraceMs: treeStopCapMs,
        windowsPipe: { prefix: "\\\\.\\pipe\\unused_", byte: 2 },
      };
      const told = (name: string) => path.join(dataDir, `${name}.signal`);
      const tellsSignal = (name: string) =>
        `for (const each of ["SIGINT", "SIGTERM"]) process.on(each, () => { process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(told(name))}, each); process.exit(0); }); ${lifelines.hold(name)} ${keep}`;
      const signalTold = (name: string) =>
        owner.step("LAUNCH_MARKER_READ", () => readFile(told(name), "utf8"));

      it("sends the interrupt first when asked to stop", async () => {
        const leader = unique("leader");
        const tree = ownedTree({
          command: [process.execPath, "-e", tellsSignal(leader)],
          args: [],
          cwd: process.cwd(),
          env: { PATH: process.env.PATH },
          stdio: ["ignore", "ignore", "ignore"],
          interruptFirst,
          clock: realClock,
        });
        await lifelines.connected(leader);
        await owner.step("LAUNCH_TREE_STOP", () => tree.stop(), {
          cap: treeStopCapMs,
        });
        expect(await signalTold(leader)).toBe("SIGINT");
      });

      it("sends the interrupt first when the process that launched it is killed", async () => {
        const leader = unique("leader");
        const script = path.join(dataDir, `${leader}.mjs`);
        await owner.step("LAUNCH_SCRIPT_WRITE", () =>
          writeFile(
            script,
            `import { realClock } from ${clockModule};
       import { launchTree, prepareSupervisor } from ${launchModule};
           const supervisor = await prepareSupervisor({ clock: realClock });
           if (!supervisor.ok) throw new Error(supervisor.reason);
           launchTree({
             clock: realClock,
             command: [process.execPath, "-e", ${JSON.stringify(tellsSignal(leader))}],
             args: [],
             cwd: process.cwd(),
             env: { PATH: process.env.PATH },
             stdio: ["ignore", "ignore", "ignore"],
             interruptFirst: ${JSON.stringify(interruptFirst)},
           });
           setInterval(() => {}, 1000);`
          )
        );
        const server = ownedTree({
          command: [process.execPath, script],
          args: [],
          cwd: process.cwd(),
          env: { PATH: process.env.PATH },
          stdio: ["ignore", "ignore", 2],
          clock: realClock,
        });
        await lifelines.connected(leader);
        server.killLeader();
        await lifelines.closed(leader);
        expect(await signalTold(leader)).toBe("SIGINT");
      });
    }
  );

  // 서버가 죽으면 서버 쪽 정리는 돌지 못한다. 트리 밖으로 나가 이 실행 시도의 표식만 지닌 프로그램도 감독 실행기가 표식으로 찾아 끈다.
  describe("by its marker", needs("posix-tree-cleanup"), () => {
    it(
      "stops what carries the run's marker outside the tree when the process that launched it is killed",
      needs("ending-found-programs"),
      async () => {
        const leader = unique("leader");
        const outside = unique("outside");
        const markerFile = path.join(dataDir, `${leader}.marker`);
        const script = path.join(dataDir, `${leader}.mjs`);
        // 대표의 표식 가운데 번호가 가장 큰 것이 이 실행 시도의 것이다(앞 번호는 바깥 트리, 여기서는 서버를 띄운 트리의 것).
        const writeOwnMarker = `{ const marks = Object.entries(process.env).filter(([name]) => /^BABOJUBOT_PROCESS_LEASE(_\\d+)?$/.test(name)).sort(([a], [b]) => Number(a.split("_").at(-1)) - Number(b.split("_").at(-1)) || a.length - b.length); process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(markerFile)}, marks.at(-1)[1]); }`;
        await owner.step("LAUNCH_SCRIPT_WRITE", () =>
          writeFile(
            script,
            `import { realClock } from ${clockModule};
       import { launchTree, prepareSupervisor } from ${launchModule};
         const supervisor = await prepareSupervisor({ clock: realClock });
         if (!supervisor.ok) throw new Error(supervisor.reason);
         launchTree({
           clock: realClock,
           command: [process.execPath, "-e", ${JSON.stringify(`${writeOwnMarker} ${lifelines.hold(leader)} ${keep}`)}],
           args: [],
           cwd: process.cwd(),
           env: { PATH: process.env.PATH },
           stdio: ["ignore", "ignore", "ignore"],
         });
         setInterval(() => {}, 1000);`
          )
        );
        const server = ownedTree({
          command: [process.execPath, script],
          args: [],
          cwd: process.cwd(),
          env: { PATH: process.env.PATH },
          stdio: ["ignore", "ignore", 2],
          clock: realClock,
        });
        await lifelines.connected(leader);
        const marker = await owner.step("LAUNCH_MARKER_READ", () =>
          readFile(markerFile, "utf8")
        );
        owner.ownChild(() =>
          spawn(
            process.execPath,
            ["-e", `${lifelines.hold(outside)} ${ignoreTerm} ${keep}`],
            {
              detached: true,
              stdio: "ignore",
              env: { PATH: process.env.PATH, BABOJUBOT_PROCESS_LEASE: marker },
            }
          )
        );
        await lifelines.connected(outside);
        server.killLeader();
        await owner.wait(
          owner.observe(server.exited, "the tree's exit"),
          "LAUNCH_TREE_EXITED"
        );
        await lifelines.closed(leader);
        await lifelines.closed(outside);
      }
    );
  });

  // 실행기 자신은 표식을 지니지 않는다: 그래야 표식 정리가 트리를 끄는 중인 실행기에 신호를 보내지 않는다. Windows는 표식 정리가 없다.
  it(
    "keeps the run's marker off its supervisor",
    needs("posix-tree-cleanup"),
    async () => {
      const leader = unique("leader");
      const pidFile = path.join(dataDir, `${leader}.pid`);
      const tree = launch(
        `process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${lifelines.hold(leader)} ${keep}`
      );
      await lifelines.connected(leader);
      const marked = (pid: number) => carriesLease(pid, tree.lease);
      expect(
        marked(
          reportedPid(
            await owner.step("LAUNCH_PID_READ", () =>
              readFile(pidFile, "utf8")
            ),
            `the pid file of ${leader}`
          )
        )
      ).toBe(true);
      expect(marked(present(tree.pid, "the supervisor's process number"))).toBe(
        false
      );
    }
  );

  // 실행기는 물려준 표준 입력·출력·오류의 자기 사본을 쥐지 않으므로 프로그램이 끝나면 실행기가 살아 있어도 출력이 닫힌다. 닫힘을 시간으로 기다리지 않는다.
  it("closes the output when the program ends, while its supervisor still runs", async () => {
    const tree = ownedTree({
      command: [
        process.execPath,
        "-e",
        `process.stdout.write("tail"); process.stderr.write("err");`,
      ],
      args: [],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      stdio: ["ignore", "pipe", "pipe"],
      clock: realClock,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const stdout = present(tree.stdout, "the program's output");
    const stderr = present(tree.stderr, "the program's error output");
    stdout.on("data", (chunk: Buffer) => out.push(chunk));
    stderr.on("data", (chunk: Buffer) => err.push(chunk));
    const stdoutClosed = owner.observe(stdout, "close");
    const stderrClosed = owner.observe(stderr, "close");
    await Promise.all([
      owner.wait(stdoutClosed, "LAUNCH_STDOUT_CLOSE"),
      owner.wait(stderrClosed, "LAUNCH_STDERR_CLOSE"),
    ]);
    expect(Buffer.concat(out).toString()).toBe("tail");
    expect(Buffer.concat(err).toString()).toBe("err");
    expect(
      await owner.wait(
        owner.observe(tree.exited, "the tree's exit"),
        "LAUNCH_TREE_EXITED"
      )
    ).toMatchObject({ code: 0 });
    await owner.step("LAUNCH_TREE_STOP", () => tree.stop(), {
      cap: treeStopCapMs,
    });
  });
});

// 다른 프로세스는 그것이 놓였는지로 이 트리를 끄는 일이 남았는지 본다. 대표가 끝난 것은 그 일이 끝난 것이 아니다.
describe("what a supervisor holds until its tree is stopped", () => {
  const ran = () => path.join(dataDir, "ran");
  const program = () => ({
    command: [
      process.execPath,
      "-e",
      `process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(ran())}, "");`,
    ] as [string, ...string[]],
    args: [],
    cwd: process.cwd(),
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  const exited = (tree: ReturnType<typeof launchTree>) =>
    owner.wait(
      owner.observe(tree.exited, "the tree's exit"),
      "LAUNCH_TREE_EXITED"
    );
  const stopped = (tree: ReturnType<typeof launchTree>) =>
    owner.step("LAUNCH_TREE_STOP", () => tree.stop(), { cap: treeStopCapMs });
  const opened = (file: string, flags: string | number, what: string) =>
    owner.acquire(
      () => ({ fd: openSync(file, flags) }),
      async ({ fd }) => closeSync(fd),
      what
    );

  /** 이름 있는 통로. `held`는 그 쓰는 쪽을 쥔 프로세스가 지금 있는지다: 있으면 EAGAIN이고 없으면 0을 읽는다. */
  async function pipe() {
    const file = path.join(dataDir, "pipe");
    await makeFifo(owner, file);
    const reader = opened(
      file,
      constants.O_RDONLY | constants.O_NONBLOCK,
      "the reading end"
    );
    return {
      file,
      held: () => {
        try {
          return readSync(reader.fd, Buffer.alloc(1)) !== 0;
        } catch (error) {
          if (hasErrorCode("EAGAIN")(error)) return true;
          throw error;
        }
      },
    };
  }

  it("is the program's input when asked", needs("fifo"), async () => {
    const { file, held } = await pipe();
    const given = opened(file, "r+", "the writing end given to the program");
    const tree = ownedTree({
      ...program(),
      heldUntilStop: "input",
      fifo: given.fd,
      clock: realClock,
    });
    await owner.end(given);
    expect(await exited(tree)).toEqual({ code: 0, signal: null });
    expect(held()).toBe(true);
    await stopped(tree);
    expect(held()).toBe(false);
  });

  it("is not an input it was only told to pass on", needs("fifo"), async () => {
    const { file, held } = await pipe();
    const given = opened(file, "r+", "the writing end given to the program");
    const tree = ownedTree({
      ...program(),
      stdio: [given.fd, "ignore", "ignore"],
      clock: realClock,
    });
    await owner.end(given);
    expect(await exited(tree)).toEqual({ code: 0, signal: null });
    expect(held()).toBe(false);
    await stopped(tree);
  });

  it(
    "is the program's output file on Windows",
    needs("windows-job"),
    async () => {
      const output = path.join(dataDir, "output");
      const aside = `${output}.aside`;
      const tree = ownedTree({
        ...program(),
        heldUntilStop: "output",
        output,
        clock: realClock,
      });
      expect(await exited(tree)).toEqual({ code: 0, signal: null });
      expect(
        await owner.rejection(
          owner.acquire(
            () => rename(output, aside),
            "ends by itself",
            "the refused rename"
          ),
          "LAUNCH_SCRIPT_WRITE"
        )
      ).toMatchObject({ code: "EBUSY" });
      await stopped(tree);
      await owner.step("LAUNCH_SCRIPT_WRITE", () => rename(output, aside));
    }
  );

  /** 청한 것을 쥐지 못하면 프로그램을 띄우지 않는다. `ask`는 그 답이 오기 전에 부른다. */
  async function refusesToStart(
    io: { fifo: number } | "the other system's",
    refused: HoldRefusal,
    ask: (tree: SupervisedTree) => void = () => {}
  ) {
    const tree = ownedTree({
      ...program(),
      ...(io !== "the other system's"
        ? { heldUntilStop: "input", fifo: io.fifo }
        : process.platform === "win32"
          ? {
              heldUntilStop: "input",
              fifo: opened(process.execPath, "r", "a file").fd,
            }
          : { heldUntilStop: "output", output: path.join(dataDir, "output") }),
      clock: realClock,
    });
    ask(tree);
    expect(
      await owner.wait(
        owner.observe(tree.started, "the tree's start"),
        "LAUNCH_TREE_STARTED"
      )
    ).toMatchObject({
      kind: "not-started",
      failure: { code: "STREAM_NOT_HELD", refused },
    });
    await stopped(tree);
    expect(entryState(ran())).toBe("absent");
  }

  it("must be what this system can hold, or nothing starts", () =>
    refusesToStart("the other system's", "HOLD_UNSUPPORTED"));

  it("tells why nothing started though the supervisor closed as it refused", () =>
    brokenPipes.run(
      { kind: "closed-at-refusal" },
      () => refusesToStart("the other system's", "HOLD_UNSUPPORTED"),
      owner
    ));

  it.each(["interrupt", "killLeader"] as const)(
    "tells why nothing started though %s was asked before the answer",
    (ask) =>
      brokenPipes.run(
        { kind: "closed-at-refusal" },
        () =>
          refusesToStart("the other system's", "HOLD_UNSUPPORTED", (tree) =>
            tree[ask]()
          ),
        owner
      )
  );

  it(
    "must be an input that is a pipe, or nothing starts",
    needs("fifo"),
    async () => {
      const file = path.join(dataDir, "plain");
      await owner.step("LAUNCH_SCRIPT_WRITE", () => writeFile(file, ""));
      await refusesToStart(
        { fifo: opened(file, "r+", "a plain file").fd },
        "HOLD_NOT_A_PIPE"
      );
    }
  );

  it(
    "must be an input's writing end, or nothing starts",
    needs("fifo"),
    async () => {
      const { file } = await pipe();
      const reading = opened(
        file,
        constants.O_RDONLY | constants.O_NONBLOCK,
        "a reading end"
      );
      await refusesToStart({ fifo: reading.fd }, "HOLD_NOT_WRITABLE");
    }
  );
});

describe("the pipes of a launched tree", () => {
  const options = {
    command: [process.execPath, "-e", ""] as [string, ...string[]],
    args: [],
    cwd: process.cwd(),
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  };
  const shapes: { stdio: TreeStdio; open: boolean[] }[] = [
    { stdio: "pipe", open: [true, true, true] },
    { stdio: ["ignore", "pipe", "pipe"], open: [false, true, true] },
    { stdio: ["ignore", "pipe", "ignore"], open: [false, true, false] },
  ];

  it.each(shapes)("opens only what $stdio asked for", async (shape) => {
    const tree = ownedTree({
      ...options,
      stdio: shape.stdio,
      clock: realClock,
    });
    expect(
      [tree.stdin, tree.stdout, tree.stderr].map((pipe) => pipe !== null)
    ).toEqual(shape.open);
    await owner.step("LAUNCH_TREE_STOP", () => tree.stop(), {
      cap: treeStopCapMs,
    });
  });

  // Node는 이때 오류를 던지지 않고 통로 없는 자식과 오류 이벤트를 준다.
  it.each(shapes)(
    "reports a program that did not start when no pipe could be opened for $stdio",
    async (shape) => {
      const tree = brokenPipes.run(
        { kind: "none-opened" },
        () => ownedTree({ ...options, stdio: shape.stdio, clock: realClock }),
        owner
      );
      expect(
        await owner.wait(
          owner.observe(tree.started, "the tree's start"),
          "LAUNCH_TREE_STARTED"
        )
      ).toMatchObject({
        kind: "not-started",
        failure: { code: "SUPERVISOR_SPAWN_FAILED", failure: "EMFILE" },
      });
      expect(
        [tree.stdin, tree.stdout, tree.stderr].map((pipe) => pipe !== null)
      ).toEqual(shape.open);
      await owner.step("LAUNCH_TREE_STOP", () => tree.stop(), {
        cap: treeStopCapMs,
      });
    }
  );

  it("ends a supervisor it cannot talk to, and does not call its tree ended", async () => {
    const tree = brokenPipes.run(
      { kind: "no-control" },
      () =>
        owner.acquire(
          () => launchTree({ ...options, stdio: "pipe", clock: realClock }),
          async (launched, deadline) => {
            await deadline.within(
              settled(launched.stop()),
              "LAUNCH_TREE_RELEASE"
            );
          },
          "a tree without its control channel",
          { releaseCap: treeStopCapMs }
        ),
      owner
    );
    expect(
      await owner.wait(
        owner.observe(tree.started, "the tree's start"),
        "LAUNCH_TREE_STARTED"
      )
    ).toMatchObject({
      kind: "start-unknown",
      failure: { code: "SUPERVISOR_ENDED" },
    });
    expect(
      await owner.rejection(
        owner.acquire(
          () => tree.stop(),
          "ends by itself",
          "the stop of a tree without its control channel",
          { cap: treeStopCapMs }
        ),
        "LAUNCH_TREE_STOP"
      )
    ).toMatchObject({
      code: "TREE_END_UNCONFIRMED",
      controlFailure: "TREE_PIPE_UNAVAILABLE",
    });
  });
});

const unreadableTargets = new URL(
  "../test-fixtures/unreadable-targets.ts",
  import.meta.url
).href;
/** 감독 실행기 준비는 프로세스 전체의 상태라, 준비하지 않았거나 다른 실행기를 준비한 프로세스는 따로 띄워 본다. */
function separately(
  module: string,
  {
    env = process.env,
    preload,
  }: { env?: NodeJS.ProcessEnv; preload?: string } = {}
) {
  return execFileSync(
    process.execPath,
    [
      ...(preload === undefined ? [] : ["--import", preload]),
      "--input-type=module",
      "-e",
      module,
    ],
    {
      encoding: "utf8",
      timeout: preparingCapMs,
      killSignal: "SIGKILL",
      env,
    }
  )
    .trim()
    .split("\n");
}
/** 따로 띄운 프로세스가 한 줄에 하나씩 JSON으로 알린 것 모두. */
const answersOf = (...given: Parameters<typeof separately>) =>
  separately(...given).map((line): unknown => JSON.parse(line));
/** 거절은 그 class 이름과 구조 필드(\`detail\`)를 JSON 한 줄로 알린다. */
const tryLaunch = `try {
  launchTree({ clock: realClock, command: [process.execPath, "-e", ""], args: [], cwd: process.cwd(), env: {}, stdio: "pipe" });
  console.log(JSON.stringify("started"));
} catch (error) {
  console.log(JSON.stringify({ name: error.name, detail: error.detail }));
}`;
/** 감독 실행기를 쓸 수 없어 실행을 거절했다는 알림: 그 문제(\`problem\`)는 준비가 돌려준 것과 같다. */
const unavailable = (problem: SupervisorProblem) => ({
  name: "TreeLaunchRefused",
  detail: {
    code: "SUPERVISOR_UNAVAILABLE",
    problem,
    reason: expect.any(String),
  },
});
/** 준비가 돌려준 실패: 사람이 읽는 이유와 그 문제의 구조. 던져진 것이 있었으면 원래 오류(`cause`)도 함께 온다. */
const notPrepared = (problem: SupervisorProblem): unknown =>
  expect.objectContaining({
    ok: false,
    reason: expect.any(String),
    problem,
  });

describe("launchTree without a supervisor", () => {
  it("refuses to start when no supervisor was prepared", () => {
    const answers = answersOf(`import { realClock } from ${clockModule};
       import { launchTree } from ${launchModule};
        ${tryLaunch}`);
    expect(answers).toEqual([unavailable({ code: "NOT_PREPARED" })]);
  });

  // 실행기 파일이 없으면(빌드하지 않음, 설치에서 빠짐) 준비는 던지지 않고 그 이유를 돌려주며, 실행은 그 이유로 거절한다.
  it("names a supervisor program that is not there, and refuses with that reason", () => {
    const missing = path.join(dataDir, "no-such-supervisor");
    const answers = answersOf(
      `import { realClock } from ${clockModule};
       import { launchTree, prepareSupervisor } from ${launchModule};
       console.log(JSON.stringify(await prepareSupervisor({ clock: realClock, file: ${JSON.stringify(missing)} })));
       ${tryLaunch}`
    );
    const problem: SupervisorProblem = { code: "NOT_FOUND", file: missing };
    expect(answers).toEqual([notPrepared(problem), unavailable(problem)]);
  });

  // 부르는 프로그램이 따로 준비하지 않아도 쓰는 쪽이 준비한다.
  it("prepares the supervisor for a caller that asks for one", () => {
    const answers = answersOf(
      `import { realClock } from ${clockModule};
       import { ensureSupervisor, launchTree } from ${launchModule};
       await ensureSupervisor(realClock);
       const tree = launchTree({ clock: realClock, command: [process.execPath, "-e", ""], args: [], cwd: process.cwd(), env: process.env, stdio: "pipe" });
       const exit = await tree.exited;
       await tree.stop();
       console.log(JSON.stringify(exit));`
    );
    expect(answers).toEqual([{ code: 0, signal: null }]);
  });

  it(
    "keeps the original error of a preparation that failed as the cause of its refusal",
    needs("posix-shell"),
    async () => {
      const file = path.join(dataDir, "not-executable-supervisor");
      await owner.step("LAUNCH_SCRIPT_WRITE", () =>
        writeFile(file, "#!/bin/sh\n", { mode: 0o600 })
      );
      const answers = answersOf(
        `import { realClock } from ${clockModule};
       import { prepareSupervisor, requireSupervisor } from ${launchModule};
         await prepareSupervisor({ clock: realClock, file: ${JSON.stringify(file)} });
         try {
           requireSupervisor();
         } catch (error) {
           console.log(JSON.stringify({ code: error.code, cause: error.cause?.code }));
         }`
      );
      expect(answers).toEqual([
        {
          code: "SUPERVISOR_UNAVAILABLE",
          cause: "EACCES",
        },
      ]);
    }
  );

  /** 가짜 실행기가 제어 통로에 메시지 하나(netstring 하나)를 쓰는 셸 명령. 통로를 읽지 않는 가짜만 쓴다. */
  const say = (text: string) =>
    `printf '%s' '${Buffer.byteLength(text)}:${text},' >&3`;
  const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
  /** 셸 스크립트로 만든 가짜 실행기. 넷째 핸들(제어 통로)에 쓰기만 한다. */
  async function fakeSupervisor(name: string, body: string) {
    const file = path.join(dataDir, name);
    await owner.step("LAUNCH_SCRIPT_WRITE", () =>
      writeFile(file, `#!/bin/sh\n${body}`)
    );
    await owner.step("LAUNCH_SCRIPT_MODE", () => chmod(file, 0o755));
    return file;
  }
  /** 통로를 읽고 답하는 가짜 실행기: 공용 가짜를 그 설정으로 띄운다(셸은 넷째 핸들을 그대로 두고 그 프로그램으로 바뀐다). */
  const answeringSupervisor = (name: string, config: FakeSupervisor) =>
    fakeSupervisor(
      name,
      `exec ${quote(process.execPath)} ${quote(fakeSupervisorProgram)} ${quote(JSON.stringify(config))}\n`
    );
  /** 셸이 띄울, 연결을 쥐는 Node 프로그램. */
  async function shellHolder(label: string) {
    const name = unique(label);
    const file = path.join(dataDir, `${name}.cjs`);
    const held = lifelineHolder(lifelines, name);
    await owner.step("LAUNCH_SCRIPT_WRITE", () =>
      writeFile(file, `${held.code} ${keep}`)
    );
    // 시험이 동기 실행(`separately`)으로 막혀 있는 동안 온 연결은 그 뒤에야 처리된다. 정리는 먼저 연결을 기다린다(`lifelineHolder`).
    owner.own((deadline) => held.end(deadline), "the shell holder");
    return `${quote(process.execPath)} ${quote(file)}`;
  }
  /** 시작을 알리지 못한 시험 실행: 띄웠는지 모르므로 끄기도 끝을 확인하지 못한다. 약속을 어긴 까닭은 양쪽에 남는다. */
  const startUnknown = (start: StartUnknown): SupervisorProblem => ({
    code: "TRIAL_STOP_FAILED",
    after: { stage: "START_UNKNOWN", start },
    stop: {
      code: "TREE_END_UNCONFIRMED",
      // 약속을 어긴 실행기는 서버가 강제로 끝내고, 말없이 끝난 가짜는 0으로 끝난다.
      ...(start.code === "PROTOCOL_BROKEN"
        ? {
            protocolBreak: start.protocol,
            supervisorExit: { code: null, signal: "SIGKILL" },
          }
        : { supervisorExit: { code: 0, signal: null } }),
    },
  });
  const tryPrepare = (file: string) =>
    answersOf(`import { realClock } from ${clockModule};
       import { launchTree, prepareSupervisor } from ${launchModule};
       console.log(JSON.stringify(await prepareSupervisor({ clock: realClock, file: ${JSON.stringify(file)} })));`);

  // 약속 판을 알리고 끝 답을 흉내 내도, 프로그램을 띄웠다는 답(`ok`) 없이 프로그램의 끝을 알리는 파일은 실행기로 쓰지 않는다.
  it(
    "refuses a file that answers like a supervisor but starts nothing",
    needs("posix-shell"),
    async () => {
      const file = await answeringSupervisor("mimic-supervisor", {
        answers: ["exit 7"],
        ending: {
          kind: "when-stopped",
          replies: ["ended"],
          exitCode: 0,
        },
      });
      const answers = tryPrepare(file);
      expect(answers).toEqual([
        notPrepared(
          startUnknown({
            code: "PROTOCOL_BROKEN",
            protocol: {
              code: "OUT_OF_PHASE",
              phase: "starting",
              message: "exit 7",
            },
          })
        ),
      ]);
    }
  );

  // 잘못 만든 실행기가 제어 통로를 자손에게 넘기고 끝나 통로가 닫히지 않아도 준비는 시한 안에 원인과 함께 실패한다.
  it(
    "gives up a trial at its time limit when a child keeps the control channel open",
    needs("posix-shell"),
    async () => {
      const holder = await shellHolder("channel-holder");
      const file = await fakeSupervisor(
        "leaky-supervisor",
        `${say(`babojubot-supervisor ${supervisorProtocol} - -`)}\n${holder} &\nexit 0\n`
      );
      const answers = tryPrepare(file);
      // 실행기 자신은 이미 끝나 그 끝은 확인된다.
      expect(answers).toEqual([
        notPrepared({
          code: "TRIAL_TIMEOUT",
          limitMs: trialLimitMs,
          endConfirmed: true,
          waiting: { for: "START" },
        }),
      ]);
    }
  );

  // 시작한 시험 프로그램이 끝을 알리지 않으면 시한 초과가 무엇을 기다렸는지 남긴다.
  it(
    "gives up a trial at its time limit while it waits for the program's end",
    needs("posix-shell"),
    async () => {
      const file = await answeringSupervisor("endless-supervisor", {
        answers: ["ok PID"],
        ending: {
          kind: "when-stopped",
          replies: ["ended"],
          exitCode: 0,
        },
      });
      const answers = tryPrepare(file);
      expect(answers).toEqual([
        notPrepared({
          code: "TRIAL_TIMEOUT",
          limitMs: trialLimitMs,
          endConfirmed: true,
          waiting: { for: "EXIT" },
        }),
      ]);
    }
  );

  // 시한 뒤 실행기를 끝내는 일이 기다리던 것을 바꾸므로, 시한 때 기다리던 끄기와 그 전에 본 것이 남는지 본다.
  it(
    "gives up a trial at its time limit while it waits for the answer to its stop",
    needs("posix-shell"),
    async () => {
      const file = await answeringSupervisor("unstoppable-supervisor", {
        answers: ["ok PID", "exit 7"],
        ending: { kind: "stop-unanswered" },
      });
      const answers = tryPrepare(file);
      expect(answers).toEqual([
        notPrepared({
          code: "TRIAL_TIMEOUT",
          limitMs: trialLimitMs,
          endConfirmed: true,
          waiting: { for: "STOP", after: { stage: "PASSED" } },
        }),
      ]);
    }
  );

  // 실행기의 끝을 확인하지 못하면 "시한 초과"와 "끝 확인 실패"를 둘 다 알려야 한다.
  it(
    "confirms the supervisor's end after the trial's time limit, and says when it cannot",
    needs("posix-shell"),
    async () => {
      // 실행기의 자식과, 끝나지 않는 실행기 자신(셸이 그 프로그램으로 바뀐다). 둘 다 연결을 쥐어 정리가 신원을 보고 끈다.
      const descendant = await shellHolder("stuck-supervisor-child");
      const supervisor = await shellHolder("stuck-supervisor");
      const file = await fakeSupervisor(
        "stuck-supervisor",
        `${say(`babojubot-supervisor ${supervisorProtocol} - -`)}\n${descendant} &\nexec ${supervisor}\n`
      );
      owner.acquire(
        () => undefined,
        async (_made, deadline) => {
          expect(
            await deadline.within(
              prepareSupervisor({ clock: realClock }),
              "LAUNCH_SUPERVISOR_RESTORE"
            )
          ).toMatchObject({ ok: true });
        },
        "preparing the supervisor again",
        { releaseCap: preparingCapMs }
      );
      const arming = { refused: 0 };
      expect(
        await owner.step(
          "LAUNCH_SUPERVISOR_CONFIRM",
          () =>
            unkillable.run(
              arming,
              () => prepareSupervisor({ file, clock: realClock }),
              owner
            ),
          { cap: preparingCapMs }
        )
      ).toEqual(
        notPrepared({
          code: "TRIAL_TIMEOUT",
          limitMs: trialLimitMs,
          endConfirmed: false,
          waiting: { for: "START" },
        })
      );
      expect(arming.refused).toBeGreaterThan(0);
    }
  );

  // 물려받은 표식을 그대로 넘기면 새 실행 시도의 표식이 빠진 채 프로그램이 돌아 표식 정리가 그 자손을 놓친다.
  it("refuses to pass on an inherited marker that this product did not make", () => {
    const answers = answersOf(
      `import { realClock } from ${clockModule};
       import { launchTree, prepareSupervisor } from ${launchModule};
       const supervisor = await prepareSupervisor({ clock: realClock });
       if (!supervisor.ok) throw new Error(supervisor.reason);
       ${tryLaunch}`,
      { env: { ...process.env, BABOJUBOT_PROCESS_LEASE: "outer\nstart" } }
    );
    expect(answers).toEqual([
      {
        name: "TreeLaunchRefused",
        detail: {
          code: "FOREIGN_MARKER",
          variable: "BABOJUBOT_PROCESS_LEASE",
          reason: expect.any(String),
        },
      },
    ]);
  });

  // 다른 판의 실행기(예전에 빌드한 것, 다른 판의 패키지)는 약속이 달라 쓰지 않는다. 실행기가 첫 줄로 알리는 약속 판으로 가린다.
  // 그 판만 알리는 가짜 실행기는 셸 스크립트로 만든다(Windows에는 넷째 핸들에 쓰는 셸 스크립트가 없다).
  it(
    "refuses a supervisor that speaks another protocol",
    needs("posix-shell"),
    async () => {
      const other = path.join(dataDir, "other-supervisor");
      await owner.step("LAUNCH_SCRIPT_WRITE", () =>
        writeFile(
          other,
          `#!/bin/sh\necho "babojubot-supervisor 99" >&3\nexec cat <&3 >/dev/null\n`
        )
      );
      await owner.step("LAUNCH_SCRIPT_MODE", () => chmod(other, 0o755));
      const answers = answersOf(
        `import { realClock } from ${clockModule};
       import { launchTree, prepareSupervisor } from ${launchModule};
         console.log(JSON.stringify(await prepareSupervisor({ clock: realClock, file: ${JSON.stringify(other)} })));
         ${tryLaunch}`
      );
      const problem = startUnknown({
        code: "PROTOCOL_BROKEN",
        protocol: { code: "OTHER_PROTOCOL", protocol: 99 },
      });
      expect(answers).toEqual([notPrepared(problem), unavailable(problem)]);
    }
  );

  // 같은 판이라도 첫 메시지에 시작 시각과 부팅 식별자의 칸이 없는 실행기는 준비에서 거절한다. 기록이 그 값 없이 남지 않게 한다.
  it(
    "refuses a supervisor of this protocol whose first message does not name its start and boot",
    needs("posix-shell"),
    async () => {
      const old = await answeringSupervisor("old-supervisor", unnamedStart);
      const answers = answersOf(
        `import { realClock } from ${clockModule};
       import { launchTree, prepareSupervisor } from ${launchModule};
         console.log(JSON.stringify(await prepareSupervisor({ clock: realClock, file: ${JSON.stringify(old)} })));
         ${tryLaunch}`
      );
      const problem = startUnknown({
        code: "PROTOCOL_BROKEN",
        protocol: {
          code: "UNKNOWN_MESSAGE",
          message: unnamedStart.hello,
        },
      });
      expect(answers).toEqual([notPrepared(problem), unavailable(problem)]);
    }
  );

  // 시작을 알리지 못한 시험 실행은 그 까닭(틀 위반·UTF-8 아님)을 남긴다.
  it.each([
    {
      script: `printf '05:hello,' >&3\nexec cat <&3 >/dev/null`,
      start: {
        code: "PROTOCOL_BROKEN",
        protocol: { code: "MALFORMED", malformed: "LEADING_ZERO" },
      },
    },
    {
      script: `printf '1:\\377,' >&3\nexec cat <&3 >/dev/null`,
      start: {
        code: "PROTOCOL_BROKEN",
        protocol: { code: "MALFORMED", malformed: "NOT_UTF8" },
      },
    },
  ] as const)(
    "names why a trial's start is unknown: $start.code",
    needs("posix-shell"),
    async ({ script, start }) => {
      const file = await fakeSupervisor(unique("unstarted"), script);
      const answers = tryPrepare(file);
      expect(answers).toEqual([notPrepared(startUnknown(start))]);
    }
  );

  // 트리가 끝난 것은 끝난 것이다. 끄는 길에서 실패한 일은 버리지 않고 진단으로 남긴다.
  it(
    "takes an end that names failed steps as an end, and reports the steps",
    needs("posix-shell"),
    async () => {
      const file = await answeringSupervisor("refused-signal-supervisor", {
        answers: ["ok PID", "exit 7"],
        ending: {
          kind: "when-stopped",
          replies: [
            "ended SIGNAL_REFUSED,LOOK_FAILED: the program could not be signalled; the processes could not be listed",
          ],
          exitCode: 0,
        },
      });
      const lines = separately(`import { realClock } from ${clockModule};
       import { prepareSupervisor } from ${launchModule};
         console.warn = console.log;
         console.log(JSON.stringify(await prepareSupervisor({ clock: realClock, file: ${JSON.stringify(file)} })));`);
      const prepared = present(lines.pop(), "the answer of the preparation");
      expect(JSON.parse(prepared)).toMatchObject({ ok: true, file });
      expect(diagnosticsIn(lines.join("\n"))).toEqual([
        {
          event: "process.tree-ended-after-failures",
          fields: { failed: ["SIGNAL_REFUSED", "LOOK_FAILED"] },
        },
      ]);
    }
  );

  // 시험 프로그램은 스스로 끝났고 아무것도 띄우지 않는다. 확인하지 못한 프로그램은 그것과 상관없으므로 모든 실행을 막는 까닭이 되지 않는다.
  it(
    "takes a passed trial as passed when programs of the user could not be checked",
    needs("posix-shell"),
    async () => {
      const file = await answeringSupervisor("unchecked-supervisor", {
        answers: ["ok PID", "exit 7"],
        ending: {
          kind: "when-stopped",
          replies: ["left UNCHECKED 1: 1 could not be checked"],
          exitCode: 1,
        },
      });
      const answers = tryPrepare(file);
      expect(answers).toEqual([{ ok: true, file }]);
    }
  );

  it(
    "names a trial whose supervisor ended before it reported",
    needs("posix-shell"),
    async () => {
      const file = await answeringSupervisor("wordless-supervisor", {
        answers: [],
        ending: { kind: "after-answering" },
      });
      const answers = tryPrepare(file);
      expect(answers).toEqual([
        notPrepared(startUnknown({ code: "SUPERVISOR_ENDED" })),
      ]);
    }
  );

  it(
    "names a supervisor that could not be spawned",
    needs("execute-permission"),
    async () => {
      const file = path.join(dataDir, unique("not-executable"));
      await owner.step("LAUNCH_SCRIPT_WRITE", () =>
        writeFile(file, "#!/bin/sh\n")
      );
      const answers = tryPrepare(file);
      expect(answers).toEqual([
        notPrepared({
          code: "TRIAL_NOT_STARTED",
          start: { code: "SUPERVISOR_SPAWN_FAILED", failure: "EACCES" },
        }),
      ]);
    }
  );

  // 실행기가 시작을 거절하거나 프로그램을 띄우지 못했으면 그 까닭을, 시험 실행이 약속한 7로 끝나지 않으면 그 끝을,
  // 그 뒤 끄기가 실패하면 끄기 전에 본 것과 끄기 실패의 종류를 남긴다.
  it.each([
    {
      shape: "a refused start",
      answers: ["failed: no job object"],
      problem: {
        code: "TRIAL_NOT_STARTED",
        start: { code: "SUPERVISOR_FAILED" },
      },
    },
    {
      shape: "a program it could not start",
      answers: ["not-started ENOENT: no such file"],
      problem: {
        code: "TRIAL_NOT_STARTED",
        start: { code: "NOT_STARTED", errno: "ENOENT" },
      },
    },
    {
      shape: "an exit other than 7",
      answers: ["ok PID", "exit 3"],
      stopReply: "ended",
      problem: { code: "TRIAL_EXIT", exit: { code: 3, signal: null } },
    },
    {
      shape: "programs left after an exit other than 7",
      answers: ["ok PID", "exit 3"],
      stopReply: "left TREE_NOT_ENDED 1 0 0: 1 (the tree did not end)",
      problem: {
        code: "TRIAL_STOP_FAILED",
        after: { stage: "EXIT", exit: { code: 3, signal: null } },
        stop: {
          code: "TREE_LEFT",
          leftReason: "TREE_NOT_ENDED",
          programs: { group: 1, outside: 0, listed: [] },
          unchecked: 0,
        },
      },
    },
    {
      shape: "a failing supervisor exit after an exit other than 7",
      answers: ["ok PID", "exit 3"],
      stopReply: 'ended MESSAGE_REFUSED: the message "halt" is not allowed',
      // 가짜가 스스로 실패할 때의 끝(1·86)과 다른 값이라야 이 줄이 그 실패로 통과하지 않는다.
      stopExit: 4,
      problem: {
        code: "TRIAL_STOP_FAILED",
        after: { stage: "EXIT", exit: { code: 3, signal: null } },
        stop: {
          code: "SUPERVISOR_EXIT",
          failed: ["MESSAGE_REFUSED"],
          supervisorExit: { code: 4, signal: null },
        },
      },
    },
    {
      shape: "programs left after a passed trial",
      answers: ["ok PID", "exit 7"],
      stopReply: "left TREE_NOT_ENDED 1 0 0: 1 (the tree did not end)",
      problem: {
        code: "TRIAL_STOP_FAILED",
        after: { stage: "PASSED" },
        stop: {
          code: "TREE_LEFT",
          leftReason: "TREE_NOT_ENDED",
          programs: { group: 1, outside: 0, listed: [] },
          unchecked: 0,
        },
      },
    },
  ] satisfies {
    shape: string;
    answers: string[];
    stopReply?: string;
    stopExit?: number;
    problem: SupervisorProblem;
  }[])(
    "names a trial that ended with $shape: $problem.code",
    needs("posix-shell"),
    async ({ answers, stopReply, stopExit, problem }) => {
      const file = await answeringSupervisor(unique("answering-supervisor"), {
        answers,
        ending:
          stopReply === undefined
            ? { kind: "after-answering" }
            : {
                kind: "when-stopped",
                replies: [stopReply],
                exitCode: stopExit ?? 0,
              },
      });
      expect(tryPrepare(file)).toEqual([notPrepared(problem)]);
    }
  );

  // 빌드가 없는 체제에서는 파일을 찾지 않고 그 체제를 남긴다. 준비는 이 체제 값으로 같은 판정을 쓴다.
  it("names a system that has no supervisor build", () => {
    expect(supervisorBuild({ platform: "aix", arch: process.arch })).toEqual({
      reason: expect.any(String),
      problem: { code: "NO_BUILD", platform: "aix", arch: process.arch },
    });
  });

  // 빌드가 어디 있는지 정하는 파일을 읽지 못해도 던지지 않는다: 던지면 서버가 뜨지 못한다.
  it("names what kept it from telling where the supervisor's build is", () => {
    const answers = answersOf(
      `const { realClock } = await import(${clockModule});
       const { prepareSupervisor } = await import(${supervisorModule});
       console.log(JSON.stringify(await prepareSupervisor({ clock: realClock })));`,
      { preload: unreadableTargets }
    );
    expect(answers).toEqual([
      notPrepared({ code: "PREPARE_THREW", failure: "SyntaxError" }),
    ]);
  });

  // 준비하지 않은 프로세스의 정리 요청은 거절되고, 그 까닭은 실행 거절과 같은 구조로 남는다.
  it("refuses a cleanup when no supervisor was prepared", () => {
    const answers = answersOf(
      `import { realClock } from ${clockModule};
       import { cleanThroughSupervisor } from ${supervisorModule};
       try {
         await cleanThroughSupervisor({ clock: realClock, lease: "marker", recorded: { pid: 2, start: "1" } });
         console.log(JSON.stringify("cleaned"));
       } catch (error) {
         console.log(JSON.stringify({ name: error.name, code: error.code, supervisorProblem: error.supervisorProblem }));
       }`
    );
    expect(answers).toEqual([
      {
        name: "TreeStopFailure",
        code: "SUPERVISOR_UNAVAILABLE",
        supervisorProblem: { code: "NOT_PREPARED" },
      },
    ]);
  });
});

describe("runTree", () => {
  // 실행은 시험의 소유자가 얻고, 본문은 실행의 상한과 그 뒤 끝(`treeRunEndCapMs`)을 더한 만큼 기다린다. 본문이 먼저 실패하면 정리가 실행을 끄고
  // 그 끝을 확인한다. runTree 자신의 계약 시험이라 `ownedTreeRun`(실패를 던지는 공용 입구) 대신 원시 입구로 날 결과(`stopped` 등)를 본다.
  const run = (
    script: string,
    {
      overflow = "stop",
      clock = realClock,
    }: { overflow?: "stop" | "truncate"; clock?: Clock } = {},
    limitMs = treeRunLimitMs
  ) =>
    owner.within(
      acquireRun(
        owner,
        (signal) =>
          runTree({
            command: [process.execPath, "-e", script],
            args: [],
            cwd: process.cwd(),
            env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
            limitMs,
            signal,
            maxOutputBytes: 1024,
            overflow,
            clock,
          }),
        "a tree run",
        { cap: limitMs + treeRunEndCapMs, endMs: treeRunEndCapMs }
      ),
      "LAUNCH_TREE_RUN_END"
    );

  // 대표는 남길 자식이 연결을 쥔 것을 그 자식의 신호로 본 뒤에 끝난다: 시간으로 기다리면 느린 실행기에서 자식이 연결하기 전에 트리 끄기로 끝난다.
  it("returns the output and exit code, and stops what the program left", async () => {
    const left = unique("left");
    const held = `${lifelines.hold(left, 'process.stdout.write("held\\n");')} ${keep}`;
    const result = await run(
      `const c = process.getBuiltinModule("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(held)}], { stdio: ["ignore", "pipe", "ignore"] });
const lines = require("node:readline").createInterface({ input: c.stdout });
lines.on("line", (line) => {
  if (line !== "held") process.exit(23);
  lines.close();
  process.stdout.write("done", () => process.exit(4));
});`
    );
    expect(result).toMatchObject({ started: true, code: 4 });
    expect(result.started && result.stdout.toString()).toBe("done");
    await lifelines.closed(left);
  });

  // 상한은 받은 시계로 잰다: 트리가 돌고 있음을 본 뒤 시계를 상한만큼 옮긴다.
  it("stops the tree at its limit", async () => {
    const leader = unique("leader");
    const stubborn = unique("stubborn");
    const clock = manualClock();
    const running = awaitedLater(
      run(
        `${lifelines.hold(leader)} ${child(stubborn, apart, ignoreTerm)} ${ignoreTerm} ${keep}`,
        { clock }
      )
    );
    await lifelines.connected(leader);
    await lifelines.connected(stubborn);
    await owner.step("LAUNCH_TREE_LIMIT_SET", () =>
      clock.whenScheduled(treeRunLimitMs)
    );
    clock.advance(treeRunLimitMs);
    expect(await running).toMatchObject({ started: true, stopped: "limit" });
    await lifelines.closed(leader);
    await lifelines.closed(stubborn);
  });

  it.each([
    ["at the limit", 1024, 1024, { stdout: false, stderr: false }],
    ["over it in the output", 1025, 1024, { stdout: true, stderr: false }],
    ["over it in the errors", 1024, 1025, { stdout: false, stderr: true }],
    ["over it in both", 4096, 4096, { stdout: true, stderr: true }],
  ])(
    "tells which stream went over its limit when it lets the program finish: %s",
    async (_name, out, err, excess) => {
      const result = await run(
        `process.stdout.write("x".repeat(${out})); process.stderr.write("y".repeat(${err})); process.exitCode = 3;`,
        { overflow: "truncate" }
      );
      expect(result).toMatchObject({ started: true, code: 3, excess });
      expect(result.started && [result.stdout, result.stderr]).toEqual([
        Buffer.alloc(1024, "x"),
        Buffer.alloc(1024, "y"),
      ]);
    }
  );

  it("stops the tree when the output goes over its limit", async () => {
    const result = await run(`process.stdout.write("x".repeat(4096)); ${keep}`);
    expect(result).toMatchObject({
      started: true,
      stopped: "output",
      excess: { stdout: true, stderr: false },
    });
    expect(result.started && result.stdout.length).toBe(1024);
  });
});
