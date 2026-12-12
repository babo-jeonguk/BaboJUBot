import { TimeoutFailure } from "./within.ts";
import { failureOf } from "./failure-of-support.ts";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { callArming } from "./call-arming-support.ts";
import { acquireRun, folderMakeMs, lifelineHolder } from "./test-cleanup.ts";
import { launchTree, runTree } from "./launch.ts";
import {
  TreeStopFailure,
  type TreeLaunch,
  type TreeStopCode,
} from "./supervised.ts";
import { acquireLifelines, type LifelineWatch } from "./lifeline-support.ts";
import { testFolders } from "./test-folders.ts";
import { within } from "./test-support.ts";
import {
  outerMarginMs,
  treeRunEndMs,
  treeStopMs,
} from "./tree-limits-support.ts";

// 실제 감독 실행기로는 그룹을 끄지 못한 답이나 시작 응답 전에 멈춘 실행기를 만들 수 없어, 실행기만 같은 약속으로 답하는 가짜로 바꾸고 나머지는 실제 프로세스로 본다.
// 띄우기는 그 시험만의 경로로 가를 수 없어 `supervisorCalls.run(결함, () => 띄우기, folders)`로 감싸 호출 문맥으로 결함을 고른다.
type SupervisorFault = {
  /** 진짜 감독 실행기 대신 이 Node.js 프로그램을 띄운다. 프로그램은 약속 판과 띄울 명령(JSON), SIGTERM 기록 파일을 인수로 받는다. */
  supervisor: string;
  /** 가짜 실행기가 SIGTERM을 받으면 이 파일에 남긴다. */
  termLog?: string;
  /** 가짜 실행기로 바꾼 띄우기의 명령. 결함이 실제로 그 시험의 트리에서 났는지 시험이 본다. */
  replaced: string[][];
};
const supervisorCalls = callArming<SupervisorFault>();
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

// 놓기와 진행 중인 실행의 확인은 제품 단계 상한의 합(`treeStopMs`, `treeRunEndMs`)보다 긴 기한을 받는다: 짧으면 제대로 끝날 끄기를 정리가 먼저 시한으로 실패시킨다.
const folders = testFolders(afterEach, {
  stopTimeoutMs: treeRunEndMs + outerMarginMs,
});
/** 본문에서 트리를 끄는 시험의 러너 시한: 본문의 기다림 하나 가운데 가장 긴 트리 끄기(`treeStopMs`)보다 길다. */
const treeStopTestMs = treeStopMs + outerMarginMs;
/** 실행이 스스로 끝나기를 기다리는 상한, 실행의 결과를 받는 상한(실행의 상한과 그 뒤 끄기의 상한 합), 그 실행을 기다리는 시험의 러너 시한. */
const runLimitMs = 500;
const runEndMs = runLimitMs + treeRunEndMs;
const runTestMs = runEndMs + outerMarginMs;
// lifelines는 파일의 시험이 함께 쓴다. 파일 소유자가 hook 안에서 얻고 파일이 끝나면 닫는다(모듈을 불러오는 단계에서 얻지 않는다).
const files = testFolders(afterAll);
let lifelines: LifelineWatch;
beforeAll(async () => {
  lifelines = await acquireLifelines(files);
});
let count = 0;
const unique = (label: string) => `${label}-${++count}`;
const keep = "setInterval(() => {}, 1000);";

/** 번호를 먼저 남기고 연결을 쥐어, 연결이 보이면 정리가 그 번호를 읽을 수 있다. 대역 때문에 시험이 끄지 못한 프로그램은 정리가 그 번호로 끈다. */
async function holder(label: string, body = keep) {
  const held = await heldProgram(label, body);
  folders.own(held.end, held.name);
  return held;
}

/** `holder`와 같은 프로그램이지만 그 정리(`end`)를 맡기지 않고 돌려준다: 그 끝을 확인하는 단계로 다른 획득에 넘길 때 쓴다. */
async function heldProgram(label: string, body = keep) {
  const name = unique(label);
  const folder = await folders.within(
    folders.make("babojubot-launch-stop-"),
    folderMakeMs,
    "the held program's folder was not made"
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
    reply = "left: 1 (the process group did not end)",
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
  const folder = await folders.within(
    folders.make("babojubot-fake-supervisor-"),
    folderMakeMs,
    "the fake supervisor folder was not made"
  );
  const file = path.join(folder, "supervisor.cjs");
  await writeFile(file, body);
  return file;
}

/** 정리의 끄기는 그 결함이 만드는 답(`expectStop`)으로만 끝날 수 있다: 그 답이면 실행기는 정리됐고 프로그램의 끝은 `holder`의 정리가 그 뒤에 확인한다. */
function launchFaulted(
  fault: SupervisorFault,
  options: TreeLaunch,
  expectStop: TreeStopCode
) {
  return folders.acquire(
    () => supervisorCalls.run(fault, () => launchTree(options), folders),
    async (tree, deadline) => {
      try {
        await deadline.within(tree.stop(), "the faulted tree to stop");
      } catch (error) {
        if (error instanceof TreeStopFailure && error.code === expectStop)
          return;
        throw error;
      }
    },
    "a tree under a faulty supervisor"
  );
}

describe.skipIf(process.platform === "win32")(
  "stopping a tree on Linux and macOS",
  () => {
    // 실행기가 트리를 끄지 못했다고 답하면 서버는 그 실패로 끝내고 번호로 따로 찾아 신호하지 않는다. 남은 것은 기록에 남아 다음 시작의 복구가 정리한다.
    it(
      "fails with the supervisor's answer and signals nothing by number itself",
      async () => {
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
        await expect(tree.stop()).rejects.toEqual(
          failureOf(TreeStopFailure, {
            code: "TREE_LEFT",
            left: "1 (the process group did not end)",
          })
        );
        expect(lifelines.open(moved.name)).toBe(true);
        expect(lifelines.open(leader.name)).toBe(true);
        expect(fault.replaced).toEqual([command]);
      },
      treeStopTestMs
    );

    // 실행기가 트리의 끝을 확인하지 못했다고 답하고 아직 끝나지 않았어도 서버의 끄기는 실행기에 TERM을 보내지 않는다(끝을 기다리고 상한을 넘기면 강제로 끝낸다).
    it(
      "never signals the supervisor with SIGTERM while it answers the stop",
      async () => {
        const leader = await holder("leader");
        const folder = await folders.within(
          folders.make("babojubot-launch-stop-term-"),
          folderMakeMs,
          "the term log folder was not made"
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
        await expect(tree.stop()).rejects.toEqual(
          failureOf(TreeStopFailure, {
            code: "TREE_LEFT",
            left: "1 (the process group did not end)",
          })
        );
        expect(fault.replaced).toEqual([command]);
        expect(existsSync(termLog)).toBe(false);
      },
      treeStopTestMs
    );

    it(
      "refuses an end reply that comes without the program's end",
      async () => {
        const leader = await holder("leader");
        const command: [string, ...string[]] = [
          process.execPath,
          "-e",
          leader.script,
        ];
        const fault: SupervisorFault = {
          supervisor: await fakeSupervisor(
            stubbornSupervisor(0, { reply: "ended", code: 0 })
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
        await expect(tree.stop()).rejects.toEqual(
          failureOf(TreeStopFailure, {
            code: "TREE_END_UNCONFIRMED",
            protocolFailure: expect.stringContaining("broke the protocol"),
          })
        );
        expect(fault.replaced).toEqual([command]);
      },
      treeStopTestMs
    );

    it(
      "does not report the supervisor's own exit code as the program's end",
      async () => {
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
        await expect(tree.stop()).rejects.toEqual(
          failureOf(TreeStopFailure, {
            code: "TREE_LEFT",
            left: "1 (the process group did not end)",
          })
        );
        expect(
          await within(
            tree.exited,
            10_000,
            "the tree did not report its leader's end"
          )
        ).toEqual({ code: null, signal: null });
        expect(fault.replaced).toEqual([command]);
      },
      treeStopTestMs
    );

    // 끄기를 시작한 뒤의 끝은 끄기의 결과로 정한다. 대표의 끝만 기다리면 끝나지 않는다.
    it(
      "ends a run at its limit with the stop failure when the leader does not end",
      async () => {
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
        expect(
          await folders.rejection(
            acquireRun(
              folders,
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
                  folders
                ),
              "a tree run",
              { endConfirmedBy: leader.end }
            ),
            runEndMs,
            "the tree run did not fail at its limit"
          )
        ).toEqual(
          failureOf(TreeStopFailure, {
            code: "TREE_LEFT",
            left: "1 (the process group did not end)",
          })
        );
        expect(fault.replaced).toEqual([command]);
      },
      runTestMs
    );

    // 트리 끄기의 실패가 아닌 거절은 트리의 끝을 확인한 뒤에만 난다(`runTree`의 계약). 대표가 남긴 프로그램이 출력을 쥔 채 트리 밖의 누군가를 대신한다.
    it(
      "rejects an output left open only after the tree's end was confirmed",
      async () => {
        const outside = await holder("outside-output");
        const leaderName = unique("leaky-leader");
        const folder = await folders.within(
          folders.make("babojubot-launch-stop-"),
          folderMakeMs,
          "the leader's folder was not made"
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
        const failure = await folders.rejection(
          acquireRun(
            folders,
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
                folders
              ),
            "a tree run",
            { endConfirmedBy: leader.end }
          ),
          runEndMs,
          "the tree run did not fail on the output left open"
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
      },
      runTestMs
    );
  }
);

// Linux의 감독 실행기는 트리의 고아를 거두는 부모(subreaper)다. 그룹을 끈 뒤 새 세션으로 나간 자손도 자기 자식이 되므로 직접 끄고
// 끝까지 확인한다. 거두지 않은 자식이라 그 번호는 다른 프로세스에 가지 않는다. macOS에는 subreaper가 없어 실행기의 표식 정리가 맡는다.
describe.runIf(process.platform === "linux")("stopping a tree on Linux", () => {
  it(
    "ends what left for a new session through the supervisor alone",
    async () => {
      const leader = await holder("leader");
      const moved = await holder(
        "moved",
        `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`
      );
      // 트리는 띄우기 전에 폴더 정리에 맡긴다(본문이 끄기 전에 실패해도 정리가 같은 끄기의 결과를 받는다).
      const tree = folders.acquire(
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
          deadline.within(launched.stop(), "the tree to stop"),
        "a tree"
      );
      await lifelines.connected(leader.name);
      await lifelines.connected(moved.name);
      await tree.stop();
      await lifelines.closed(leader.name);
      await lifelines.closed(moved.name);
    },
    treeStopTestMs
  );
});

// 시작 응답 전에 멈춘 실행기는 그 프로세스를 끄고 끝을 확인한 뒤, 트리의 끝을 확인하지 못했다는 원인과 함께 실패한다. 세 OS가 같은 길이다.
describe("stopping a tree whose supervisor never reports its start", () => {
  it(
    "ends the supervisor and fails with the cause within its limit",
    async () => {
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
      await expect(tree.stop()).rejects.toEqual(
        failureOf(TreeStopFailure, { code: "SUPERVISOR_START_UNREPORTED" })
      );
      await lifelines.closed(silent.name);
      expect(fault.replaced).toEqual([[process.execPath]]);
    },
    treeStopTestMs
  );
});
