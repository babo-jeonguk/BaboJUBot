import { TimeoutFailure } from "./within.ts";
import { failureOf } from "./failure-of-support.ts";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { callArming, type TieredArmingOwner } from "./call-arming-support.ts";
import { acquireRun, lifelineHolder } from "./test-cleanup.ts";
import { launchTree, runTree } from "./launch.ts";
import {
  TreeStopFailure,
  type TreeLaunch,
  type TreeStopCode,
} from "./supervised.ts";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "./lifeline-support.ts";
import { testFolders } from "./test-folders.ts";
import {
  outerMarginMs,
  treeRunEndMs,
  treeStopMs,
} from "./tree-limits-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 시험이 실행할 스크립트를 둘 폴더를 만드는 단계. */
    LAUNCH_STOP_FOLDER: Record<string, never>;
    /** 가짜 실행기 프로그램을 쓰는 단계. */
    LAUNCH_STOP_WRITE: Record<string, never>;
    /** 놓기에서 트리를 끄고 끝나기를 기다리는 단계. */
    LAUNCH_STOP_TREE_RELEASE: Record<string, never>;
    /** 본문이 트리를 끄고 그 거절을 받는 단계. */
    LAUNCH_STOP_TREE_STOP: Record<string, never>;
    /** 트리의 대표가 끝나기까지. */
    LAUNCH_STOP_TREE_EXITED: Record<string, never>;
    /** 실행이 제 상한에서 실패하기를 기다리는 단계. */
    LAUNCH_STOP_RUN_LIMIT: Record<string, never>;
    /** 트리 밖이 쥔 출력 때문에 실행이 실패하기를 기다리는 단계. */
    LAUNCH_STOP_RUN_OUTPUT: Record<string, never>;
  }
}

// 실제 감독 실행기로는 그룹을 끄지 못한 답이나 시작 응답 전에 멈춘 실행기를 만들 수 없어, 실행기만 같은 약속으로 답하는 가짜로 바꾸고 나머지는 실제 프로세스로 본다.
// 띄우기는 그 시험만의 경로로 가를 수 없어 `supervisorCalls.run(결함, () => 띄우기, owner)`로 감싸 호출 문맥으로 결함을 고른다.
type SupervisorFault = {
  /** 진짜 감독 실행기 대신 이 Node.js 프로그램을 띄운다. 프로그램은 약속 판과 띄울 명령(JSON), SIGTERM 기록 파일을 인수로 받는다. */
  supervisor: string;
  /** 가짜 실행기가 SIGTERM을 받으면 이 파일에 남긴다. */
  termLog?: string;
  /** 가짜 실행기로 바꾼 띄우기의 명령. 결함이 실제로 그 시험의 트리에서 났는지 시험이 본다. */
  replaced: string[][];
};
const supervisorCalls = callArming<SupervisorFault, TieredArmingOwner>();
vi.mock("./supervisor.ts", async (original) => {
  const real = await original<typeof import("./supervisor.ts")>();
  return {
    ...real,
    supervisorLaunch: (...args: Parameters<typeof real.supervisorLaunch>) => {
      const fault = supervisorCalls.current();
      if (!fault) return real.supervisorLaunch(...args);
      const [command, rest] = args;
      fault.replaced.push([...command]);
      return {
        kind: "launch" as const,
        launch: {
          file: process.execPath,
          args: [
            fault.supervisor,
            String(real.supervisorProtocol),
            JSON.stringify([...command, ...rest]),
            fault.termLog ?? "",
          ],
          options: {},
        },
      };
    },
  };
});

const owner = testFolders({ tier: "process" });
/** 제품 상한을 감싸는 기다림의 상한: 그 제품 상한에 티어 모듈의 여유를 더해, 멈춘 길에서 제품의 실패가 먼저 난다. */
const treeStopCapMs = treeStopMs + outerMarginMs;
const treeRunEndCapMs = treeRunEndMs + outerMarginMs;
/** 실행이 스스로 끝나기를 기다리는 상한. */
const runLimitMs = 500;
// lifelines는 시험마다 그 시험의 소유자가 얻는다: 스위트 범위 소유자를 두지 않는다(스위트 정의의 `owner.suite`).
let lifelines: TieredLifelineWatch;
beforeEach(async () => {
  lifelines = await acquireLifelines(owner);
});
let count = 0;
const unique = (label: string) => `${label}-${++count}`;
const keep = "setInterval(() => {}, 1000);";
/** 실패할 트리 끄기를 그 상한(`treeStopCapMs`) 안에서 받는다. 받은 거절은 정리가 다시 알리지 않는다. */
const refusedStop = (tree: { stop: () => Promise<void> }) =>
  owner.rejection(
    owner.acquire(
      () => tree.stop(),
      "ends by itself",
      "the faulty tree's stop",
      { cap: treeStopCapMs }
    ),
    "LAUNCH_STOP_TREE_STOP"
  );

/** 번호를 먼저 남기고 연결을 쥐어, 연결이 보이면 정리가 그 번호를 읽을 수 있다. 대역 때문에 시험이 끄지 못한 프로그램은 정리가 그 번호로 끈다. */
async function holder(label: string, body = keep) {
  const held = await heldProgram(label, body);
  owner.own(held.end, held.name);
  return held;
}

/** `holder`와 같은 프로그램이지만 그 정리(`end`)를 맡기지 않고 돌려준다: 그 끝을 확인하는 단계로 다른 획득에 넘길 때 쓴다. */
async function heldProgram(label: string, body = keep) {
  const name = unique(label);
  const folder = await owner.within(
    owner.make("babojubot-launch-stop-"),
    "LAUNCH_STOP_FOLDER"
  );
  const pidFile = path.join(folder, "pid");
  const held = lifelineHolder(lifelines, name, pidFile);
  return { name, script: `${held.code} ${body}`, end: held.end };
}

/**
 * 끄기 요청에는 `reply`(기본은 그룹이 끝나지 않았다는 답)로 답하고 아무것도 끄지 않으며 프로그램의 끝도 알리지 않는 가짜 실행기.
 * SIGTERM을 받으면 기록 파일에 남긴다(서버가 관리자인 실행기에 TERM을 보냈는지 본다).
 */
const stubbornSupervisor = (
  linger: number,
  {
    reply = "left TREE_NOT_ENDED: 1 (the process group did not end)",
    code = 1,
  }: { reply?: string; code?: number } = {}
) => `
  const net = require("node:net");
  const fs = require("node:fs");
  const [protocol, commandJson, termLog] = process.argv.slice(2);
  const framed = Number(protocol) >= 3;
  const frame = (text) => framed ? Buffer.byteLength(text) + ":" + text + "," : text + "\\n";
  process.on("SIGTERM", () => { if (termLog) fs.appendFileSync(termLog, "TERM\\n"); });
  const control = new net.Socket({ fd: 3 });
  control.write(frame("babojubot-supervisor " + protocol + (framed ? " -" : "")));
  const env = { ...process.env };
  let started = false;
  const start = () => {
    started = true;
    const [command, ...args] = JSON.parse(commandJson);
    const leader = require("node:child_process").spawn(command, args, { stdio: "ignore", detached: true, env });
    leader.unref();
    control.write(frame("ok " + leader.pid));
  };
  if (Number(protocol) < 2) start();
  let received = Buffer.alloc(0);
  const next = () => {
    if (framed) {
      const colon = received.indexOf(58);
      if (colon < 0) return undefined;
      const length = Number(received.subarray(0, colon).toString());
      if (received.length < colon + length + 2) return undefined;
      const message = received.subarray(colon + 1, colon + 1 + length).toString();
      received = received.subarray(colon + length + 2);
      return message;
    }
    const newline = received.indexOf(10);
    if (newline < 0) return undefined;
    const message = received.subarray(0, newline).toString();
    received = received.subarray(newline + 1);
    return message;
  };
  control.on("data", (chunk) => {
    received = Buffer.concat([received, chunk]);
    for (let message; (message = next()) !== undefined; ) {
      if (message.startsWith("env ")) {
        const pair = message.slice(4);
        env[pair.slice(0, pair.indexOf("="))] = pair.slice(pair.indexOf("=") + 1);
      } else if (message === "start" && !started) start();
      else if (message.startsWith("stop"))
        control.write(frame(${JSON.stringify(reply)}), () => setTimeout(() => process.exit(${code}), ${linger}));
    }
  });
  control.on("end", () => process.exit(1));
`;

/** 끄기 요청에 트리가 끝났다고 답하지만 대표가 남긴 것은 끄지 않는 가짜 실행기: 대표의 출력을 물려받은 채 남은 프로그램이 트리 밖에서 출력을 쥔 누군가를 대신한다. */
const leakySupervisor = `
  const net = require("node:net");
  const [protocol, commandJson] = process.argv.slice(2);
  const frame = (text) => Buffer.byteLength(text) + ":" + text + ",";
  const control = new net.Socket({ fd: 3 });
  control.write(frame("babojubot-supervisor " + protocol + " -"));
  const env = { ...process.env };
  let started = false;
  const start = () => {
    started = true;
    const [command, ...args] = JSON.parse(commandJson);
    const leader = require("node:child_process").spawn(command, args, { stdio: ["ignore", "inherit", "ignore"], env });
    leader.once("exit", (code, signal) => control.write(frame(signal ? "exit-signal " + signal : "exit " + code)));
    control.write(frame("ok " + leader.pid));
  };
  let received = Buffer.alloc(0);
  const next = () => {
    const colon = received.indexOf(58);
    if (colon < 0) return undefined;
    const length = Number(received.subarray(0, colon).toString());
    if (received.length < colon + length + 2) return undefined;
    const message = received.subarray(colon + 1, colon + 1 + length).toString();
    received = received.subarray(colon + length + 2);
    return message;
  };
  control.on("data", (chunk) => {
    received = Buffer.concat([received, chunk]);
    for (let message; (message = next()) !== undefined; ) {
      if (message.startsWith("env ")) {
        const pair = message.slice(4);
        env[pair.slice(0, pair.indexOf("="))] = pair.slice(pair.indexOf("=") + 1);
      } else if (message === "start" && !started) start();
      else if (message.startsWith("stop")) control.write(frame("ended"), () => process.exit(0));
    }
  });
  control.on("end", () => process.exit(1));
`;

async function fakeSupervisor(body: string) {
  const folder = await owner.within(
    owner.make("babojubot-fake-supervisor-"),
    "LAUNCH_STOP_FOLDER"
  );
  const file = path.join(folder, "supervisor.cjs");
  await owner.step("LAUNCH_STOP_WRITE", () => writeFile(file, body));
  return file;
}

/** 정리의 끄기는 그 결함이 만드는 답(`expectStop`)으로만 끝날 수 있다: 그 답이면 실행기는 정리됐고 프로그램의 끝은 `holder`의 정리가 그 뒤에 확인한다. */
function launchFaulted(
  fault: SupervisorFault,
  options: TreeLaunch,
  expectStop: TreeStopCode
) {
  return owner.acquire(
    () => supervisorCalls.run(fault, () => launchTree(options), owner),
    async (tree, deadline) => {
      try {
        await deadline.within(tree.stop(), "LAUNCH_STOP_TREE_RELEASE");
      } catch (error) {
        if (error instanceof TreeStopFailure && error.code === expectStop)
          return;
        throw error;
      }
    },
    "a tree under a faulty supervisor",
    { releaseCap: treeStopCapMs }
  );
}

describe.skipIf(process.platform === "win32")(
  "stopping a tree on Linux and macOS",
  () => {
    // 실행기가 트리를 끄지 못했다고 답하면 서버는 그 실패로 끝내고 번호로 따로 찾아 신호하지 않는다. 남은 것은 기록에 남아 다음 시작의 복구가 정리한다.
    it("fails with the supervisor's answer and signals nothing by number itself", async () => {
      const leader = await holder("leader");
      const moved = await holder("moved");
      const command: [string, ...string[]] = [
        process.execPath,
        "-e",
        `${leader.script} require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(moved.script)}], { stdio: "ignore", detached: true });`,
      ];
      const fault: SupervisorFault = {
        supervisor: await fakeSupervisor(stubbornSupervisor(0)),
        replaced: [],
      };
      const tree = launchFaulted(
        fault,
        {
          command,
          args: [],
          cwd: process.cwd(),
          env: { PATH: process.env.PATH },
          stdio: ["ignore", "ignore", "ignore"],
        },
        "TREE_LEFT"
      );
      await lifelines.connected(leader.name);
      await lifelines.connected(moved.name);
      // 진단은 문구가 아니라 원인 코드와 실행기의 답(그대로)으로 남는다.
      const reason = await refusedStop(tree);
      expect(reason).toEqual(
        failureOf(TreeStopFailure, {
          code: "TREE_LEFT",
          left: "1 (the process group did not end)",
          leftReason: "TREE_NOT_ENDED",
        })
      );
      expect(lifelines.open(moved.name)).toBe(true);
      expect(lifelines.open(leader.name)).toBe(true);
      expect(fault.replaced).toEqual([command]);
    });

    // 실행기가 트리의 끝을 확인하지 못했다고 답하고 아직 끝나지 않았어도 서버의 끄기는 실행기에 TERM을 보내지 않는다(끝을 기다리고 상한을 넘기면 강제로 끝낸다).
    it("never signals the supervisor with SIGTERM while it answers the stop", async () => {
      const leader = await holder("leader");
      const folder = await owner.within(
        owner.make("babojubot-launch-stop-term-"),
        "LAUNCH_STOP_FOLDER"
      );
      const termLog = path.join(folder, "term");
      const command: [string, ...string[]] = [
        process.execPath,
        "-e",
        leader.script,
      ];
      const fault: SupervisorFault = {
        supervisor: await fakeSupervisor(stubbornSupervisor(1500)),
        termLog,
        replaced: [],
      };
      const tree = launchFaulted(
        fault,
        {
          command,
          args: [],
          cwd: process.cwd(),
          env: { PATH: process.env.PATH },
          stdio: ["ignore", "ignore", "ignore"],
        },
        "TREE_LEFT"
      );
      await lifelines.connected(leader.name);
      const reason = await refusedStop(tree);
      expect(reason).toEqual(
        failureOf(TreeStopFailure, {
          code: "TREE_LEFT",
          left: "1 (the process group did not end)",
          leftReason: "TREE_NOT_ENDED",
        })
      );
      expect(fault.replaced).toEqual([command]);
      expect(existsSync(termLog)).toBe(false);
    });

    // 끝 답이 프로그램의 끝보다 먼저 오거나, 읽지 못하는 답(모르는 이유)이 오면 끝을 확인하지 않는다.
    it.each([
      {
        reply: "ended",
        code: 0,
        protocolBreak: {
          code: "OUT_OF_PHASE",
          phase: "stopping",
          message: "ended",
        },
      },
      {
        reply: "left SOMETHING_NEW: 1 (the tree did not end)",
        code: 1,
        protocolBreak: {
          code: "UNKNOWN_MESSAGE",
          message: "left SOMETHING_NEW: 1 (the tree did not end)",
        },
      },
    ] as const)(
      "refuses the end reply $reply",
      async ({ reply, code, protocolBreak }) => {
        const leader = await holder("leader");
        const command: [string, ...string[]] = [
          process.execPath,
          "-e",
          leader.script,
        ];
        const fault: SupervisorFault = {
          supervisor: await fakeSupervisor(
            stubbornSupervisor(0, { reply, code })
          ),
          replaced: [],
        };
        const tree = launchFaulted(
          fault,
          {
            command,
            args: [],
            cwd: process.cwd(),
            env: { PATH: process.env.PATH },
            stdio: ["ignore", "ignore", "ignore"],
          },
          "TREE_END_UNCONFIRMED"
        );
        await lifelines.connected(leader.name);
        const reason = await refusedStop(tree);
        expect(reason).toEqual(
          failureOf(TreeStopFailure, {
            code: "TREE_END_UNCONFIRMED",
            protocolBreak,
          })
        );
        expect(fault.replaced).toEqual([command]);
      }
    );

    it("does not report the supervisor's own exit code as the program's end", async () => {
      const leader = await holder("leader");
      const command: [string, ...string[]] = [
        process.execPath,
        "-e",
        leader.script,
      ];
      const fault: SupervisorFault = {
        supervisor: await fakeSupervisor(stubbornSupervisor(0, { code: 5 })),
        replaced: [],
      };
      const tree = launchFaulted(
        fault,
        {
          command,
          args: [],
          cwd: process.cwd(),
          env: { PATH: process.env.PATH },
          stdio: ["ignore", "ignore", "ignore"],
        },
        "TREE_LEFT"
      );
      await lifelines.connected(leader.name);
      const reason = await refusedStop(tree);
      expect(reason).toEqual(
        failureOf(TreeStopFailure, {
          code: "TREE_LEFT",
          left: "1 (the process group did not end)",
          leftReason: "TREE_NOT_ENDED",
        })
      );
      expect(
        await owner.wait(
          owner.observe(tree.exited, "the tree's exit"),
          "LAUNCH_STOP_TREE_EXITED"
        )
      ).toEqual({ code: null, signal: null });
      expect(fault.replaced).toEqual([command]);
    });

    // 끄기를 시작한 뒤의 끝은 끄기의 결과로 정한다. 대표의 끝만 기다리면 끝나지 않는다.
    it("ends a run at its limit with the stop failure when the leader does not end", async () => {
      // 가짜 실행기는 끄지 않고 "끝나지 않았다"고 답하므로 실행은 끝을 확인하지 못하고 거절한다. 그 프로그램의 끝은 holder의 정리가
      // 확인한다: 그 정리를 실행의 끝을 확인하는 단계로 넘겨, 정리가 실행의 거절 대신 그 확인으로 끝을 정한다(`acquireRun`).
      const leader = await heldProgram("stuck-run");
      const command: [string, ...string[]] = [
        process.execPath,
        "-e",
        leader.script,
      ];
      const fault: SupervisorFault = {
        supervisor: await fakeSupervisor(stubbornSupervisor(0)),
        replaced: [],
      };
      // 실행은 시험의 소유자가 얻는다: 본문이 먼저 실패하면 정리가 실행을 끄고 그 끝을 확인한다. 기대한 거절은 소유자의
      // `rejection`으로 받는다: 그래야 끝을 holder의 정리가 정한다.
      const reason = await owner.rejection(
        acquireRun(
          owner,
          (signal) =>
            supervisorCalls.run(
              fault,
              () =>
                runTree({
                  command,
                  args: [],
                  cwd: process.cwd(),
                  env: { PATH: process.env.PATH },
                  limitMs: runLimitMs,
                  signal,
                  maxOutputBytes: 1024,
                  overflow: "stop",
                }),
              owner
            ),
          "a tree run",
          {
            cap: runLimitMs + treeRunEndCapMs,
            endMs: treeRunEndCapMs,
            endConfirmedBy: leader.end,
          }
        ),
        "LAUNCH_STOP_RUN_LIMIT"
      );
      expect(reason).toEqual(
        failureOf(TreeStopFailure, {
          code: "TREE_LEFT",
          left: "1 (the process group did not end)",
          leftReason: "TREE_NOT_ENDED",
        })
      );
      expect(fault.replaced).toEqual([command]);
    });

    // 트리 끄기의 실패가 아닌 거절은 트리의 끝을 확인한 뒤에만 난다(`runTree`의 계약). 대표가 남긴 프로그램이 출력을 쥔 채 트리 밖의 누군가를 대신한다.
    it("rejects an output left open only after the tree's end was confirmed", async () => {
      const outside = await holder("outside-output");
      const leaderName = unique("leaky-leader");
      const folder = await owner.within(
        owner.make("babojubot-launch-stop-"),
        "LAUNCH_STOP_FOLDER"
      );
      // 대표는 연결을 쥔 뒤(그 끝이 보이게) 출력을 물려준 프로그램을 띄우고 바로 끝난다.
      const leader = lifelineHolder(
        lifelines,
        leaderName,
        path.join(folder, "pid"),
        `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(outside.script)}], { stdio: ["ignore", "inherit", "ignore"], detached: true }).unref(); process.exit(0);`
      );
      const command: [string, ...string[]] = [
        process.execPath,
        "-e",
        leader.code,
      ];
      const fault: SupervisorFault = {
        supervisor: await fakeSupervisor(leakySupervisor),
        replaced: [],
      };
      const failure = await owner.rejection(
        acquireRun(
          owner,
          (signal) =>
            supervisorCalls.run(
              fault,
              () =>
                runTree({
                  command,
                  args: [],
                  cwd: process.cwd(),
                  env: { PATH: process.env.PATH },
                  limitMs: runLimitMs,
                  signal,
                  maxOutputBytes: 1024,
                  overflow: "stop",
                }),
              owner
            ),
          "a tree run",
          {
            cap: runLimitMs + treeRunEndCapMs,
            endMs: treeRunEndCapMs,
            endConfirmedBy: leader.end,
          }
        ),
        "LAUNCH_STOP_RUN_OUTPUT"
      );
      expect(failure).not.toBeInstanceOf(TreeStopFailure);
      expect(failure).toEqual(
        failureOf(TimeoutFailure, {
          what: "the output did not close after the tree ended",
        })
      );
      expect(lifelines.open(leaderName)).toBe(false);
      expect(lifelines.open(outside.name)).toBe(true);
      expect(fault.replaced).toEqual([command]);
    });
  }
);

// Linux의 감독 실행기는 트리의 고아를 거두는 부모(subreaper)다. 그룹을 끈 뒤 새 세션으로 나간 자손도 자기 자식이 되므로 직접 끄고
// 끝까지 확인한다. 거두지 않은 자식이라 그 번호는 다른 프로세스에 가지 않는다. macOS에는 subreaper가 없어 실행기의 표식 정리가 맡는다.
describe.runIf(process.platform === "linux")("stopping a tree on Linux", () => {
  it("ends what left for a new session through the supervisor alone", async () => {
    const leader = await holder("leader");
    const moved = await holder(
      "moved",
      `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`
    );
    // 트리는 띄우기 전에 폴더 정리에 맡긴다(본문이 끄기 전에 실패해도 정리가 같은 끄기의 결과를 받는다).
    const tree = owner.acquire(
      () =>
        launchTree({
          command: [
            process.execPath,
            "-e",
            `${leader.script} require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(moved.script)}], { stdio: "ignore", detached: true });`,
          ],
          args: [],
          cwd: process.cwd(),
          env: { PATH: process.env.PATH },
          stdio: ["ignore", "ignore", "ignore"],
        }),
      (launched, deadline) =>
        deadline.within(launched.stop(), "LAUNCH_STOP_TREE_RELEASE"),
      "a tree",
      { releaseCap: treeStopCapMs }
    );
    await lifelines.connected(leader.name);
    await lifelines.connected(moved.name);
    await owner.step("LAUNCH_STOP_TREE_STOP", () => tree.stop(), {
      cap: treeStopCapMs,
    });
    await lifelines.closed(leader.name);
    await lifelines.closed(moved.name);
  });
});

// 시작 응답 전에 멈춘 실행기는 그 프로세스를 끄고 끝을 확인한 뒤, 트리의 끝을 확인하지 못했다는 원인과 함께 실패한다. 세 OS가 같은 길이다.
describe("stopping a tree whose supervisor never reports its start", () => {
  it("ends the supervisor and fails with the cause within its limit", async () => {
    const silent = await holder("silent-supervisor");
    const fault: SupervisorFault = {
      supervisor: await fakeSupervisor(silent.script),
      replaced: [],
    };
    const tree = launchFaulted(
      fault,
      {
        command: [process.execPath],
        args: [],
        cwd: process.cwd(),
        env: { PATH: process.env.PATH },
        stdio: ["ignore", "ignore", "ignore"],
      },
      "SUPERVISOR_START_UNREPORTED"
    );
    await lifelines.connected(silent.name);
    const reason = await refusedStop(tree);
    expect(reason).toEqual(
      failureOf(TreeStopFailure, { code: "SUPERVISOR_START_UNREPORTED" })
    );
    await lifelines.closed(silent.name);
    expect(fault.replaced).toEqual([[process.execPath]]);
  });
});
