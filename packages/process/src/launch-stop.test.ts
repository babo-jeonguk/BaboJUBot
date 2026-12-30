import { realClock } from "./clock.ts";
import { failureOf } from "./failure-of-support.ts";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { callArming } from "./call-arming-support.ts";
import {
  acquireRun,
  awaitedLater,
  lifelineHolder,
  treeRunEndMs,
  treeStopMs,
} from "./test-cleanup.ts";
import {
  fakeSupervisorProgram,
  type FakeSupervisor,
} from "./fake-supervisor-support.ts";
import {
  launchTree,
  OutputOpenAfterEnd,
  runForAnswer,
  runTree,
  type LeftRun,
  type TreeRun,
  type TreeRunOptions,
} from "./launch.ts";
import {
  endLimitMs,
  supervisorProtocol,
  TreeStopFailure,
  type TreeLaunch,
  type TreeStopCode,
} from "./supervised.ts";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "./lifeline-support.ts";
import { testFolders } from "./test-folders.ts";
import { reportAfter, stageTierMs } from "./test-tiers.ts";
import { manualClock } from "./test-support.ts";
import { needs } from "./vitest-needs-support.ts";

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
    /** 답한 실행기의 끝을 기다리는 상한이 시계에 걸리기까지. */
    LAUNCH_STOP_SETTLING: Record<string, never>;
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
  /** 진짜 감독 실행기 대신 띄울 것: 띄울 명령을 받아 만든 공용 가짜 실행기의 설정, 또는 약속을 말하지 않는 프로그램 파일. */
  supervisor:
    ((command: readonly string[]) => FakeSupervisor) | { silent: string };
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
      const { supervisor } = fault;
      return {
        kind: "launch" as const,
        launch: {
          file: process.execPath,
          args:
            "silent" in supervisor
              ? [supervisor.silent]
              : [
                  fakeSupervisorProgram,
                  JSON.stringify(supervisor([...command, ...rest])),
                ],
          options: {},
        },
      };
    },
  };
});

const owner = testFolders({ tier: "process" });
/** 제품 상한을 감싸는 기다림의 상한: 그 제품 상한에 티어 모듈의 여유를 더해, 멈춘 길에서 제품의 실패가 먼저 난다. */
const treeStopCapMs = reportAfter(treeStopMs);
const treeRunEndCapMs = reportAfter(treeRunEndMs);
/** 스스로 끝나지 않는 대표의 실행을 끊는 상한. 이 안에 끝나야 하는 정상 길에는 쓰지 않는다. */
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

/** 대역 때문에 시험이 끄지 못한 프로그램은 정리가 그 연결로 끝낸다. */
function holder(label: string, body = keep) {
  const held = heldProgram(label, body);
  owner.own(held.end, held.name);
  return held;
}

/** `holder`와 같은 프로그램이지만 그 정리(`end`)를 맡기지 않고 돌려준다: 그 끝을 확인하는 단계로 다른 획득에 넘길 때 쓴다. */
function heldProgram(label: string, body = keep) {
  const name = unique(label);
  const held = lifelineHolder(lifelines, name);
  return { name, script: `${held.code} ${body}`, end: held.end };
}

/**
 * 끄기 요청에는 `replies`(기본은 그룹이 끝나지 않았다는 답)로 답하고 아무것도 끄지 않으며 프로그램의 끝도 알리지 않는 가짜 실행기.
 * 받은 SIGTERM과 스스로 끝난 코드를 `endLog`에 남긴다(서버가 실행기에 TERM을 보냈는지, 강제로 끝냈는지 본다).
 */
const stubbornSupervisor =
  ({
    replies = [
      "left-program group 41 node",
      "left-program outside 52",
      "left TREE_NOT_ENDED 1 1 2: 2 (the tree did not end)",
    ],
    exitCode = 1,
    gate,
    endLog,
  }: {
    replies?: readonly [string, ...string[]];
    exitCode?: number;
    gate?: { port: number; name: string };
    endLog?: string;
  } = {}) =>
  (command: readonly string[]): FakeSupervisor => ({
    leader: { command, stdout: "ignore", detached: true, reportsExit: false },
    answers: ["ok PID"],
    ending: { kind: "when-stopped", replies, exitCode, ...(gate && { gate }) },
    ...(endLog === undefined ? {} : { endLog }),
  });

/** 끄기 요청에 트리가 끝났다고 답하지만 대표가 남긴 것은 끄지 않는 가짜 실행기: 대표의 출력을 물려받은 채 남은 프로그램이 트리 밖에서 출력을 쥔 누군가를 대신한다. */
const leakySupervisor = (command: readonly string[]): FakeSupervisor => ({
  leader: { command, stdout: "inherit", detached: false, reportsExit: true },
  answers: ["ok PID"],
  ending: {
    kind: "when-stopped",
    replies: ["ended"],
    exitCode: 0,
  },
});

/** 끄기에 트리가 남았다고 답한 실행기가 `gate`에서 멈춰 있고, 서버는 그 끝을 시험의 시계로 기다린다. */
async function answeredScene() {
  const leader = holder("leader");
  const { port, name } = lifelines.holdEach(unique("supervisor"));
  const folder = await owner.within(
    owner.make("babojubot-launch-stop-ends-"),
    "LAUNCH_STOP_FOLDER"
  );
  const endLog = path.join(folder, "ends");
  await owner.step("LAUNCH_STOP_WRITE", () => writeFile(endLog, ""));
  const command: [string, ...string[]] = [
    process.execPath,
    "-e",
    leader.script,
  ];
  const fault: SupervisorFault = {
    supervisor: stubbornSupervisor({ gate: { port, name }, endLog }),
    replaced: [],
  };
  const clock = manualClock();
  const tree = launchFaulted(
    fault,
    {
      command,
      args: [],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "ignore", "ignore"],
      clock,
    },
    "TREE_LEFT"
  );
  await lifelines.connected(leader.name);
  const stopping = awaitedLater(refusedStop(tree));
  const gate = `${name}#1`;
  await lifelines.connected(gate);
  await owner.step("LAUNCH_STOP_SETTLING", () =>
    clock.whenOnlyScheduled(endLimitMs)
  );
  expect(fault.replaced).toEqual([command]);
  return { stopping, clock, gate, ends: () => readFileSync(endLog, "utf8") };
}

/** `stubbornSupervisor`의 기본 답이 서버에 남기는 실패. */
const treeLeft = {
  code: "TREE_LEFT",
  left: "2 (the tree did not end)",
  leftReason: "TREE_NOT_ENDED",
  programs: {
    group: 1,
    outside: 1,
    listed: [
      { place: "group", pid: 41, name: "node" },
      { place: "outside", pid: 52 },
    ],
  },
  unchecked: 2,
} as const;

/** 약속을 말하지 않는 프로그램을 실행기 자리에 둔다. */
async function silentSupervisor(body: string) {
  const folder = await owner.within(
    owner.make("babojubot-fake-supervisor-"),
    "LAUNCH_STOP_FOLDER"
  );
  const file = path.join(folder, "supervisor.cjs");
  await owner.step("LAUNCH_STOP_WRITE", () => writeFile(file, body));
  return file;
}

/** 정리의 끄기는 그 장면이 만드는 답(`expectStop`)으로만 끝날 수 있다: 그 답이면 실행기는 정리됐고 프로그램의 끝은 `holder`의 정리가 그 뒤에 확인한다. */
function leavingTree(
  launch: () => ReturnType<typeof launchTree>,
  expectStop: TreeStopCode
) {
  return owner.acquire(
    launch,
    async (tree, deadline) => {
      try {
        await deadline.within(tree.stop(), "LAUNCH_STOP_TREE_RELEASE");
      } catch (error) {
        if (error instanceof TreeStopFailure && error.code === expectStop)
          return;
        throw error;
      }
    },
    "a tree whose stop leaves something",
    { releaseCap: treeStopCapMs }
  );
}
const launchFaulted = (
  fault: SupervisorFault,
  options: TreeLaunch,
  expectStop: TreeStopCode
) =>
  leavingTree(
    () => supervisorCalls.run(fault, () => launchTree(options), owner),
    expectStop
  );

describe(
  "stopping a tree on Linux and macOS",
  needs("posix-tree-cleanup"),
  () => {
    // 실행기가 트리를 끄지 못했다고 답하면 서버는 그 실패로 끝내고 번호로 따로 찾아 신호하지 않는다. 남은 것은 기록에 남아 다음 시작의 복구가 정리한다.
    it("fails with the supervisor's answer and signals nothing by number itself", async () => {
      const leader = holder("leader");
      const moved = holder("moved");
      const command: [string, ...string[]] = [
        process.execPath,
        "-e",
        `${leader.script} require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(moved.script)}], { stdio: "ignore", detached: true });`,
      ];
      const fault: SupervisorFault = {
        supervisor: stubbornSupervisor(),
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
          clock: realClock,
        },
        "TREE_LEFT"
      );
      await lifelines.connected(leader.name);
      await lifelines.connected(moved.name);
      // 진단은 문구가 아니라 원인 코드와 실행기의 답(그대로)으로 남는다.
      const reason = await refusedStop(tree);
      expect(reason).toEqual(failureOf(TreeStopFailure, treeLeft));
      await lifelines.answers(moved.name);
      await lifelines.answers(leader.name);
      expect(fault.replaced).toEqual([command]);
    });

    // 트리의 끝을 확인하지 못했다고 답한 실행기가 스스로 끝나는지는 상한까지 기다린다: 그 사이에는 TERM도 강제 종료도 보내지 않는다.
    it("lets a supervisor that answered the stop end by itself", async () => {
      const { stopping, clock, gate, ends } = await answeredScene();
      lifelines.stop(gate);
      expect(await stopping).toEqual(failureOf(TreeStopFailure, treeLeft));
      expect(ends()).toBe("exit 1\n");
      expect(clock.scheduled()).toEqual([]);
    });

    it("ends a supervisor by force once it stays past the limit after its answer", async () => {
      const { stopping, clock, gate, ends } = await answeredScene();
      clock.advance(endLimitMs);
      expect(await stopping).toEqual(failureOf(TreeStopFailure, treeLeft));
      await lifelines.closed(gate);
      expect(ends()).toBe("");
      expect(clock.scheduled()).toEqual([]);
    });

    // 끝 답이 프로그램의 끝보다 먼저 오거나, 읽지 못하는 답(모르는 이유)이 오면 끝을 확인하지 않는다.
    it.each([
      {
        reply: "ended",
        exitCode: 0,
        protocolBreak: {
          code: "OUT_OF_PHASE",
          phase: "stopping",
          message: "ended",
        },
      },
      {
        // 정리에만 있는 답이라, 제 트리를 끈 답으로 받지 않는다.
        reply: "supervisor-gone",
        exitCode: 0,
        protocolBreak: {
          code: "OUT_OF_PHASE",
          phase: "stopping",
          message: "supervisor-gone",
        },
      },
      {
        reply: "left SOMETHING_NEW: 1 (the tree did not end)",
        exitCode: 1,
        protocolBreak: {
          code: "UNKNOWN_MESSAGE",
          message: "left SOMETHING_NEW: 1 (the tree did not end)",
        },
      },
    ] as const)(
      "refuses the end reply $reply",
      async ({ reply, exitCode, protocolBreak }) => {
        const leader = holder("leader");
        const command: [string, ...string[]] = [
          process.execPath,
          "-e",
          leader.script,
        ];
        const fault: SupervisorFault = {
          supervisor: stubbornSupervisor({ replies: [reply], exitCode }),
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
            clock: realClock,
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
      const leader = holder("leader");
      const command: [string, ...string[]] = [
        process.execPath,
        "-e",
        leader.script,
      ];
      const fault: SupervisorFault = {
        supervisor: stubbornSupervisor({ exitCode: 5 }),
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
          clock: realClock,
        },
        "TREE_LEFT"
      );
      await lifelines.connected(leader.name);
      const reason = await refusedStop(tree);
      expect(reason).toEqual(failureOf(TreeStopFailure, treeLeft));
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
      const leader = heldProgram("stuck-run");
      const command: [string, ...string[]] = [
        process.execPath,
        "-e",
        leader.script,
      ];
      const fault: SupervisorFault = {
        supervisor: stubbornSupervisor(),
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
                  clock: realClock,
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
      expect(reason).toEqual(failureOf(TreeStopFailure, treeLeft));
      expect(fault.replaced).toEqual([command]);
    });

    /** 대표가 `answer`를 쓰고 스스로 끝난 뒤 끄기에 `replies`로 답하는 실행 하나. */
    async function leavingRun(
      replies: readonly [string, ...string[]],
      start: (
        options: TreeRunOptions,
        onLeft: (left: LeftRun) => void
      ) => Promise<TreeRun>
    ) {
      const name = unique("answering");
      const leader = lifelineHolder(
        lifelines,
        name,
        'process.getBuiltinModule("node:fs").writeSync(1, "answer"); process.exit(0);'
      );
      const command: [string, ...string[]] = [
        process.execPath,
        "-e",
        leader.code,
      ];
      const fault: SupervisorFault = {
        supervisor: (program) => ({
          hello: `babojubot-supervisor ${supervisorProtocol} 77 -`,
          leader: {
            command: program,
            stdout: "inherit",
            detached: false,
            reportsExit: true,
          },
          answers: ["ok PID"],
          ending: { kind: "when-stopped", replies, exitCode: 1 },
        }),
        replaced: [],
      };
      const left: LeftRun[] = [];
      const run = acquireRun(
        owner,
        (signal) =>
          supervisorCalls.run(
            fault,
            () =>
              start(
                {
                  command,
                  args: [],
                  cwd: process.cwd(),
                  env: { PATH: process.env.PATH },
                  limitMs: stageTierMs.step,
                  signal,
                  maxOutputBytes: 1024,
                  overflow: "stop",
                  clock: realClock,
                },
                (found) => left.push(found)
              ),
            owner
          ),
        "a tree run",
        {
          cap: stageTierMs.step + treeRunEndCapMs,
          endMs: treeRunEndCapMs,
          endConfirmedBy: leader.end,
        }
      );
      return { run, left };
    }
    const outsideOnly = [
      "left-program outside 52 node",
      "left TREE_NOT_ENDED 0 1 0: 1 outside its group",
    ] as const;
    const groupLeft = [
      "left-program group 41 node",
      "left TREE_NOT_ENDED 1 0 0: 1 in its group",
    ] as const;
    const uncheckedOnly = ["left UNCHECKED 2: 2 could not be checked"] as const;

    it.each([
      ["programs outside its group", outsideOnly, "TREE_NOT_ENDED"],
      ["programs that could not be checked", uncheckedOnly, "UNCHECKED"],
    ] as const)(
      "gives a query its answer and tells of what is left when only %s are left",
      async (_what, replies, leftReason) => {
        const { run, left } = await leavingRun(replies, runForAnswer);
        const answer = await owner.within(run, "LAUNCH_STOP_RUN_OUTPUT");
        expect(answer).toMatchObject({ started: true, code: 0 });
        expect(answer.started && answer.stdout.toString()).toBe("answer");
        expect(
          left.map(({ lease, supervisor, failure }) => ({
            lease,
            supervisor,
            failure,
          }))
        ).toEqual([
          {
            lease: expect.any(String),
            supervisor: { pid: expect.any(Number), start: "77" },
            failure: failureOf(TreeStopFailure, {
              code: "TREE_LEFT",
              leftReason,
            }),
          },
        ]);
      }
    );

    it("gives a query no answer while its program's group still runs, and tells of what is left", async () => {
      const { run, left } = await leavingRun(groupLeft, runForAnswer);
      const failure = await owner.rejection(run, "LAUNCH_STOP_RUN_OUTPUT");
      expect(failure).toEqual(
        failureOf(TreeStopFailure, { leftReason: "TREE_NOT_ENDED" })
      );
      expect(left.map((each) => each.failure)).toEqual([failure]);
    });

    it("fails a run that needs its programs' end even when only programs outside its group are left", async () => {
      const { run } = await leavingRun(outsideOnly, runTree);
      expect(await owner.rejection(run, "LAUNCH_STOP_RUN_OUTPUT")).toEqual(
        failureOf(TreeStopFailure, { leftReason: "TREE_NOT_ENDED" })
      );
    });

    // `OutputOpenAfterEnd`는 트리의 끝을 확인한 뒤에만 난다(`runTree`의 계약). 대표가 남긴 프로그램이 출력을 쥔 채 트리 밖의 누군가를 대신한다.
    it("rejects an output left open only after the tree's end was confirmed", async () => {
      const outside = holder("outside-output");
      const leaderName = unique("leaky-leader");
      // 대표는 연결을 쥔 뒤(그 끝이 보이게) 출력을 물려준 프로그램을 띄우고 바로 끝난다.
      const leader = lifelineHolder(
        lifelines,
        leaderName,
        `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(outside.script)}], { stdio: ["ignore", "inherit", "ignore"], detached: true }).unref(); process.exit(0);`
      );
      const command: [string, ...string[]] = [
        process.execPath,
        "-e",
        leader.code,
      ];
      const fault: SupervisorFault = {
        supervisor: leakySupervisor,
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
                  limitMs: stageTierMs.step,
                  signal,
                  maxOutputBytes: 1024,
                  overflow: "stop",
                  clock: realClock,
                }),
              owner
            ),
          "a tree run",
          {
            cap: stageTierMs.step + treeRunEndCapMs,
            endMs: treeRunEndCapMs,
            endConfirmedBy: leader.end,
          }
        ),
        "LAUNCH_STOP_RUN_OUTPUT"
      );
      expect(failure).toEqual(
        failureOf(OutputOpenAfterEnd, { ms: endLimitMs })
      );
      await lifelines.endedWhenAsked(leaderName);
      await lifelines.answers(outside.name);
      expect(fault.replaced).toEqual([command]);
    });
  }
);

// Linux의 감독 실행기는 트리의 고아를 거두는 부모(subreaper)다. 그룹을 끈 뒤 새 세션으로 나간 자손도 자기 자식이 되므로 직접 끄고
// 끝까지 확인한다. 거두지 않은 자식이라 그 번호는 다른 프로세스에 가지 않는다. macOS에는 subreaper가 없어 표식으로 찾기만 한다(아래).
describe("stopping a tree on Linux", needs("orphan-adoption"), () => {
  it("ends what left for a new session through the supervisor alone", async () => {
    const leader = holder("leader");
    const moved = holder(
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
          clock: realClock,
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

// macOS의 번호는 신호하기 직전에 남에게 갈 수 있어, 표식으로만 찾은 프로그램은 끄지 않고 남았다고 답한다. 대표와 그 그룹은 끈다.
describe("stopping a tree on macOS", needs("telling-found-programs"), () => {
  it("ends the leader's group and tells of what left for a new session", async () => {
    const leader = holder("leader");
    const stubborn = holder(
      "stubborn",
      `process.on("SIGTERM", () => {}); ${keep}`
    );
    const moved = holder("moved");
    const spawned = (script: string, detached: boolean) =>
      `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(script)}], { stdio: "ignore", detached: ${detached} });`;
    const tree = leavingTree(
      () =>
        launchTree({
          command: [
            process.execPath,
            "-e",
            `${leader.script} ${spawned(stubborn.script, false)} ${spawned(moved.script, true)}`,
          ],
          args: [],
          cwd: process.cwd(),
          env: { PATH: process.env.PATH },
          stdio: ["ignore", "ignore", "ignore"],
          clock: realClock,
        }),
      "TREE_LEFT"
    );
    await lifelines.connected(leader.name);
    await lifelines.connected(stubborn.name);
    await lifelines.connected(moved.name);
    expect(await refusedStop(tree)).toEqual(
      failureOf(TreeStopFailure, {
        code: "TREE_LEFT",
        leftReason: "TREE_NOT_ENDED",
        programs: {
          group: 0,
          outside: 1,
          listed: [
            {
              place: "outside",
              pid: expect.any(Number),
              name: path.basename(process.execPath),
            },
          ],
        },
      })
    );
    await lifelines.closed(leader.name);
    await lifelines.closed(stubborn.name);
    await lifelines.answers(moved.name);
  });
});

// 시작 응답 전에 멈춘 실행기는 그 프로세스를 끄고 끝을 확인한 뒤, 트리의 끝을 확인하지 못했다는 원인과 함께 실패한다. 세 OS가 같은 길이다.
describe("stopping a tree whose supervisor never reports its start", () => {
  it("ends the supervisor and fails with the cause within its limit", async () => {
    const silent = holder("silent-supervisor");
    const fault: SupervisorFault = {
      supervisor: { silent: await silentSupervisor(silent.script) },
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
        clock: realClock,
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

// 띄운 뒤 알리기 전에 끝난 실행기는 프로그램을 남겼을 수 있다. Windows에서는 그 실행기의 job object가 닫히며 함께 끝나 이 장면이 없다.
describe(
  "stopping a tree whose supervisor ended after launching and before reporting",
  needs("posix-tree-cleanup"),
  () => {
    it.each([
      {
        shape: "ended without a word",
        answers: [],
        ending: { kind: "after-answering" },
      },
      {
        shape: "broke the protocol",
        answers: ["launched"],
        ending: {
          kind: "when-stopped",
          replies: ["ended"],
          exitCode: 0,
        },
      },
    ] as const)(
      "does not take the program as ended when it $shape",
      async ({ answers, ending }) => {
        const program = holder("unreported-leader");
        const tree = launchFaulted(
          {
            supervisor: (command) => ({
              leader: {
                command,
                stdout: "ignore",
                detached: true,
                reportsExit: false,
              },
              answers,
              ending,
            }),
            replaced: [],
          },
          {
            command: [process.execPath],
            args: ["-e", program.script],
            cwd: process.cwd(),
            env: { PATH: process.env.PATH },
            stdio: ["ignore", "ignore", "ignore"],
            clock: realClock,
          },
          "TREE_END_UNCONFIRMED"
        );
        await lifelines.connected(program.name);
        expect(await refusedStop(tree)).toEqual(
          failureOf(TreeStopFailure, { code: "TREE_END_UNCONFIRMED" })
        );
      }
    );
  }
);
