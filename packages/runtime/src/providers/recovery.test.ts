import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import {
  attemptEach,
  combinedFailure,
  InvariantBroken,
} from "@babojubot/contracts";
import {
  launchTree,
  reportAfter,
  treeStopMs,
  TreeStopFailure,
} from "@babojubot/process";
import {
  processRecordPids,
  recordProcess,
  recordedTreeCleanupMs,
  recoverProviderProcesses,
  recoveryMs,
} from "./recovery.ts";
import { leaseVariable, processStartTicks } from "@babojubot/process/recovery";
import {
  exited,
  failureOf,
  ownedSpy,
  testFolders,
} from "@babojubot/process/testing";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "@babojubot/process/lifelines";
import {
  awaitedLater,
  killUnlessGone,
  lifelineHolder,
  ownedTreeRun,
} from "@babojubot/process/test-cleanup";
import {
  groupExited,
  lineMatching,
  loggedDiagnostics,
  OutputLines,
  reportedPid,
} from "@babojubot/process/test-support";
import { stageTierMs } from "@babojubot/process/test-tiers";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** recovery 시험 폴더가 만들어지기까지. */
    RECOVERY_FOLDER: Record<string, never>;
    /** recovery 시험의 파일 읽기·쓰기·목록. */
    RECOVERY_IO: Record<string, never>;
    /** 맡긴 복구 실행이 끝나기까지. */
    RECOVERY_RUN: Record<string, never>;
    /** 맡긴 기록 열거가 끝나기까지. */
    RECOVERY_LIST: Record<string, never>;
    /** 끝난 번호를 얻으려 띄운 프로그램이 닫히기까지. */
    RECOVERY_PID_EXIT: Record<string, never>;
    /** 기록된 자식 프로세스가 띄워지기까지. */
    RECOVERY_CHILD_SPAWN: Record<string, never>;
    /** 거둔 프로세스 그룹이 사라지기까지. */
    RECOVERY_GROUP_GONE: Record<string, never>;
    /** 대표 프로그램이 끝나기까지. */
    RECOVERY_LEADER_END: Record<string, never>;
    /** 표식이 있는 프로그램이 준비 줄을 알리기까지. */
    RECOVERY_MARKED_READY: Record<string, never>;
    /** 표식이 있는 프로그램이 끝나기까지. */
    RECOVERY_MARKED_END: Record<string, never>;
    /** 기록한 트리가 시작하기까지. */
    RECOVERY_TREE_START: Record<string, never>;
    /** 기록한 트리를 끄기까지. */
    RECOVERY_TREE_STOP: Record<string, never>;
    /** 감독 실행기가 시작 시각을 알리기까지. */
    RECOVERY_SUPERVISOR_START: Record<string, never>;
  }
}

/** 고정 번호는 다른 시스템에서 살아 있을 수 있어 Node를 한 번 띄워 그 끝난 번호를 쓴다. */
async function finishedPid(): Promise<number> {
  const child = folders.ownChild(() =>
    spawn(process.execPath, ["-e", ""], {
      stdio: "ignore",
    })
  );
  await folders.wait(folders.observe(child, "close"), "RECOVERY_PID_EXIT");
  if (child.exitCode !== 0)
    throw new Error(
      `the finished process ended with ${child.exitCode ?? child.signalCode}`
    );
  return child.pid!;
}

/**
 * 기록의 시작 시각은 정리 요청의 실행 시작(`since`)으로도 쓰여, 과거 값이어야 그 전부터 있던 숨은 프로그램을 "확인하지 못함"으로 세지 않는다.
 * Linux는 `/proc`의 부팅 뒤 clock tick이고 읽지 못하면 던진다: 다른 단위로 대신하면 실행 시작이 미래가 되어 판정이 꺼진다.
 * macOS는 epoch 뒤 마이크로초, Windows는 100나노초 FILETIME이다.
 */
function testStart(): string {
  switch (process.platform) {
    case "linux": {
      const ticks = processStartTicks(process.pid);
      if (ticks === undefined)
        throw new Error(
          "this test process's start could not be read from /proc"
        );
      return String(ticks);
    }
    case "darwin":
      return String(Math.floor(performance.timeOrigin * 1000));
    case "win32":
      // 1601년부터의 100나노초. 2^53을 넘으므로 BigInt로 센다.
      return String(
        (BigInt(Math.floor(performance.timeOrigin)) + 11_644_473_600_000n) *
          10_000n
      );
    default:
      throw new Error(`no start unit is known on ${process.platform}`);
  }
}

// 감독 실행기의 표식 정리 실패를 주입하고 정리를 청한 표식을 기록한다. 대역은 불린 순간(첫 `await` 전)의 기록 칸에만 쓴다.
// 시험이 시한을 넘겨 본문이 afterEach 뒤에도 돌면, 그 뒤에 불린 호출은 다음 시험의 기록 칸을 잡는다.
// 정리 실패(`fails`)는 그 시험이 기록에 쓴 무작위 표식을 실은 요청만 고르므로 다른 시험의 늦은 요청은 걸리지 않는다.
const lease = vi.hoisted(() => ({
  fails: undefined as { lease: string; failedAt: string[] } | undefined,
  stopped: [] as unknown[],
  /** 실제 실행기 정리가 성공한(남은 것 없음을 실행기가 확인한) 요청. */
  cleaned: [] as {
    lease?: string;
    recorded?: { pid: number; start: string };
  }[],
  requests: [] as { recorded?: unknown }[],
}));
vi.mock("@babojubot/process/recovery", async (original) => {
  const real = await original<typeof import("@babojubot/process/recovery")>();
  return {
    ...real,
    cleanThroughSupervisor: async (
      request: Parameters<typeof real.cleanThroughSupervisor>[0]
    ) => {
      const { requests, stopped, cleaned, fails } = lease;
      requests.push(request);
      if (request.lease !== undefined) stopped.push(request.lease);
      if (fails !== undefined && request.lease === fails.lease) {
        fails.failedAt.push(request.lease);
        throw new TreeStopFailure(
          "SUPERVISOR_UNAVAILABLE",
          "the supervisor's cleanup failed"
        );
      }
      const result = await real.cleanThroughSupervisor(request);
      cleaned.push(request);
      return result;
    },
  };
});

const folders = testFolders({ tier: "process" });
// 남은 구성원은 연결이 열려 있음을 본 직후에만 그 번호로 끄고(`leavingMember`), 거둔 대표의 번호(그룹 번호)로는 신호하지도 판정하지도 않는다.
beforeEach(() => {
  folders.restore(() => {
    lease.fails = undefined;
    lease.stopped = [];
    lease.cleaned = [];
    lease.requests = [];
  }, "the recovery double reset");
});
// 구성원이 살아 있는 동안 그룹 번호는 다른 그룹에 쓰이지 않는다.
/** `records`는 복구가 차례로 다룰 기록 파일 수(읽지 못하는 것 포함)다. */
const recover = (
  records: number,
  ...args: Parameters<typeof recoverProviderProcesses>
) =>
  folders.step("RECOVERY_RUN", () => recoverProviderProcesses(...args), {
    cap: reportAfter(recoveryMs(records)),
  });
let members = 0;
/** `leader`는 구성원을 자기 그룹에 띄우고, 구성원이 연결을 쥐었다고 알린 뒤 끝나는 대표의 문장이다. */
async function leavingMember(lifelines: TieredLifelineWatch) {
  const folder = await folders.within(
    folders.make("babojubot-member-"),
    "RECOVERY_FOLDER"
  );
  const name = `member-${++members}`;
  const pidFile = path.join(folder, "pid");
  const member = lifelineHolder(
    lifelines,
    name,
    pidFile,
    'require("node:fs").writeSync(3, "connected\\n");'
  );
  folders.own(member.end, name);
  return {
    name,
    end: async () => {
      const pid = reportedPid(
        await folders.step("RECOVERY_IO", () => readFile(pidFile, "utf8")),
        `the pid file of ${name}`
      );
      killUnlessGone(pid);
      await lifelines.closed(name);
    },
    leader: `const m = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`${member.code} setInterval(() => {}, 1000);`)}], { stdio: ["ignore", "ignore", "ignore", "pipe"] }); m.stdio[3].once("data", () => process.exit(0));`,
  };
}
/** 대표가 끝나고 연결을 쥔 구성원만 남은 새 세션 그룹이다. */
async function leftGroup(lifelines: TieredLifelineWatch) {
  const member = await leavingMember(lifelines);
  const leader = folders.ownChild(() =>
    spawn(process.execPath, ["-e", member.leader], {
      detached: true,
      stdio: "ignore",
    })
  );
  await folders.wait(folders.observe(leader, "close"), "RECOVERY_LEADER_END");
  return { group: leader.pid!, name: member.name, end: member.end };
}
async function records() {
  const root = await folders.within(
    folders.make("babojubot-recovery-"),
    "RECOVERY_FOLDER"
  );
  const directory = path.join(root, "providers/claude/processes");
  await makeDir(directory);
  return { root, directory };
}
const write = (file: string, text: string) =>
  folders.step("RECOVERY_IO", () => writeFile(file, text));
const readText = (file: string) =>
  folders.step("RECOVERY_IO", () => readFile(file, "utf8"));
const list = (directory: string) =>
  folders.step("RECOVERY_IO", () => readdir(directory));
const makeDir = (directory: string) =>
  folders.step("RECOVERY_IO", () => mkdir(directory, { recursive: true }));
const writeJson = (file: string, record: Record<string, unknown>) =>
  write(file, JSON.stringify(record));
async function spawned(child: ChildProcess) {
  await folders.wait(folders.observe(child, "spawn"), "RECOVERY_CHILD_SPAWN");
  return child;
}
// 실제 복구와 파일 확인은 기다림 밖에서 한 번만 한다: 이 기다림은 거둬지는지(그룹이 사라지는지)만 본다. 사라짐에는 사건이 없어 단계 안에서 묻는다.
const recheckGone = (group: number) =>
  folders.step("RECOVERY_GROUP_GONE", (signal) => groupExited(group, signal), {
    cancel: { endMs: stageTierMs.step },
  });

// 기록한 트리의 정리는 그 기록들의 복구를 기다린 뒤 트리를 끈다: 보고 여유는 그 합에 한 번만 붙는다.
it("bounds the cleanup of a recorded tree by the recovery of its records and one tree stop", () => {
  for (const records of [0, 1, 3])
    expect(recordedTreeCleanupMs(records)).toBe(
      recoveryMs(records) + treeStopMs
    );
  for (const records of [-1, 0.5, Number.POSITIVE_INFINITY, Number.NaN])
    expect(() => recordedTreeCleanupMs(records)).toThrow(
      failureOf(InvariantBroken, { code: "INVARIANT_BROKEN" })
    );
});

it("skips a record that cannot be read and still handles the others", async () => {
  const { root, directory } = await records();
  await write(path.join(directory, "123.json"), '{"pid":12');
  const finished = await finishedPid();
  await writeJson(path.join(directory, `${finished}.json`), {
    pid: finished,
    start: testStart(),
    group: finished,
    boot: "another-boot",
    lease: "x",
  });
  expect(await recover(2, root)).toBeUndefined();
  expect(await list(directory)).toEqual([]);
});

it("starts even when a record can be neither read nor removed", async () => {
  const { root, directory } = await records();
  await makeDir(path.join(directory, "123.json"));
  expect(await recover(1, root)).toBeUndefined();
  expect(await list(directory)).toEqual(["123.json"]);
});

const quietWarnings = () =>
  ownedSpy(folders, () => vi.spyOn(console, "warn")).mockImplementation(
    () => {}
  );
const kept = (record: string, cause: string) => ({
  event: "recovery.record-kept",
  fields: { provider: "claude", record },
  cause,
});

it.runIf(process.platform === "linux")(
  "leaves a process group it cannot identify alone and still starts",
  async () => {
    const warned = quietWarnings();
    const lifelines = await acquireLifelines(folders);
    const { root, directory } = await records();
    const left = await leftGroup(lifelines);
    const { group } = left;
    const boot = await readText("/proc/sys/kernel/random/boot_id");
    await writeJson(path.join(directory, `${group}.json`), {
      pid: group,
      start: testStart(),
      group,
      boot: boot.trim(),
      lease: "not-the-real-lease",
    });
    expect(await recover(1, root)).toBeUndefined();
    expect(lifelines.open(left.name)).toBe(true);
    // 끝났음을 확인하지 못했으니 기록을 남겨 다음 시작 때 다시 본다.
    expect(await list(directory)).toEqual([`${group}.json`]);
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      kept(`${group}.json`, "ORPHAN_GROUP_UNAUTHENTICATED"),
    ]);
    await left.end();
    await recheckGone(group);
    expect(await recover(1, root)).toBeUndefined();
    expect(await list(directory)).toEqual([]);
  }
);

// /proc가 없는 경로는 프로세스 시작 시각으로 판단하므로 Linux에서도 시험할 수 있다. 다른 OS는 자기 경로를 시험한다.
const withoutProc = process.platform === "linux" ? "darwin" : process.platform;
/** Node가 끝을 보기 전에는 거두어지지 않아 그 번호는 아직 그 자식이다. 거두어지기 전의 좀비도 끝난 것으로 본다. */
const gone = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null || exited(child.pid!);

// 시작 시각은 언제 물어도 같으므로 비교에 여유를 두지 않는다.
it("leaves a process whose start differs from the recorded one", async () => {
  const { root, directory } = await records();
  const child = await spawned(
    folders.ownChild(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: "ignore",
      })
    )
  );

  await writeJson(
    path.join(directory, `${child.pid}.json`),
    // 이 시험 프로세스의 시작 시각이라 자식의 것과 다르다(자식은 그 뒤에 시작했다).
    {
      pid: child.pid,
      lease: "lease",
      start: testStart(),
    }
  );
  await recover(1, root, { platform: withoutProc });
  expect(gone(child)).toBe(false);
  expect(await list(directory)).toEqual([]);
});

// 이전 판이 남긴 초 단위 시작 시각(`ps -o lstart`)은 같은 초 안에 번호가 다시 주어진 남일 수 있어 신원으로 쓰지 않는다.
// 그 번호를 정리 요청에 넣지 않고(신호 없음) 기록을 남겨 경고한다.
it.skipIf(process.platform === "win32")(
  "does not take a recorded start kept only to the second as the process's identity",
  async () => {
    const warned = quietWarnings();
    const { root, directory } = await records();
    const child = await spawned(
      folders.ownChild(() =>
        spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          detached: true,
          stdio: "ignore",
        })
      )
    );
    const file = `${child.pid}.json`;
    // 이전 서버가 남긴 모양 그대로 ps의 초 단위 시작 시각을 밀리초로 쓴다.
    // ps가 실패하거나 시각을 읽지 못하면 여기서 멈춰, 틀린 기록이 다른 단언에서 원인 없이 실패하지 않게 한다.
    const ps = await ownedTreeRun(
      folders,
      {
        command: ["ps"],
        args: ["-o", "lstart=", "-p", String(child.pid)],
        cwd: process.cwd(),
        env: { ...process.env, LC_ALL: "C" },
        limitMs: stageTierMs.step,
      },
      "the ps start time"
    );
    expect({
      code: ps.code,
      signal: ps.signal,
      stderr: ps.stderr,
    }).toEqual({ code: 0, signal: null, stderr: "" });
    const lstart = ps.stdout;
    const started = Date.parse(lstart.trim());
    expect(
      started,
      `ps -o lstart= -p ${child.pid} gave no readable start: ${JSON.stringify(lstart)}`
    ).not.toBeNaN();
    await writeJson(path.join(directory, file), {
      pid: child.pid,
      lease: crypto.randomUUID(),
      started,
    });
    await recover(1, root, { platform: withoutProc });
    expect(lease.requests.map((request) => request.recorded)).toEqual([
      undefined,
    ]);
    expect(gone(child)).toBe(false);
    expect(await list(directory)).toEqual([file]);
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      kept(file, "RECORDED_START_TOO_COARSE"),
    ]);
  }
);

it.skipIf(process.platform === "win32")(
  "keeps the record of a group whose leader ended, when only its number says it is ours",
  async () => {
    const warned = quietWarnings();
    const lifelines = await acquireLifelines(folders);
    const { root, directory } = await records();
    const left = await leftGroup(lifelines);
    await writeJson(path.join(directory, `${left.group}.json`), {
      pid: left.group,
    });
    await recover(1, root, { platform: withoutProc });
    expect(lifelines.open(left.name)).toBe(true);
    expect(await list(directory)).toEqual([`${left.group}.json`]);
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      kept(`${left.group}.json`, "REMAINING_GROUP_UNIDENTIFIED"),
    ]);
  }
);

// 시작 시각을 남기기 전에 서버가 죽은 기록이라 우리 것인지 모른다.
it("keeps a record without a start and leaves the process alone", async () => {
  const warned = quietWarnings();
  const { root, directory } = await records();
  const child = await spawned(
    folders.ownChild(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: "ignore",
      })
    )
  );
  const file = `${child.pid}.json`;

  await writeJson(path.join(directory, file), {
    pid: child.pid,
    lease: "lease",
  });
  await recover(1, root, { platform: withoutProc });
  expect(gone(child)).toBe(false);
  expect(await list(directory)).toEqual([file]);
  expect(loggedDiagnostics(warned.mock.calls)).toEqual([
    kept(file, "REMAINING_PROCESS_UNIDENTIFIED"),
  ]);
});

// 이 시스템의 실제 경로: 복구가 감독 실행기에 정리를 청해 실행기(기록한 프로세스)와 표식을 가진 프로그램을 끈다.
// Windows는 실행기를 끄면 그 묶음이 닫혀 트리가 끝난다.
it("stops a process it recorded itself", async () => {
  const { root } = await records();
  const home = path.join(root, "providers/claude");
  // 시험이 어디서 끝나든 트리를 끄되, 복구의 실행기 정리가 이 트리의 실행기에 성공했으면 부르지 않는다: 밖에서 끝난 실행기에 stop()을 부르면 던진다.
  // 그 정리의 성공은 실행기와, Linux·macOS에서는 표식을 가진 프로그램(대표 포함)이 남지 않았음을 확인한 것이다. `tree.exited`는 끝의 증거가 아니다.
  // 복구 판정을 Promise로 남겨 복구와 stop()이 같은 실행기를 함께 끄지 않는다. 복구가 실패했거나 확인되지 않았으면 stop()이 끝을 확인하고, 그것도 실패하면 폴더를 남긴다.
  const recovery: { recovered?: Promise<boolean> } = {};
  const tree = folders.acquire(
    () =>
      launchTree({
        command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        args: [],
        cwd: process.cwd(),
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        stdio: ["ignore", "ignore", "ignore"],
      }),
    async (launched, deadline) => {
      const stop = () => deadline.within(launched.stop(), "RECOVERY_TREE_STOP");
      const recovered = await deadline
        .within(recovery.recovered ?? Promise.resolve(false), "RECOVERY_RUN")
        .catch(async (error: unknown) => {
          throw combinedFailure(
            [error, ...(await attemptEach([stop]))],
            "복구를 기다리다 실패했고 기록된 트리 정리에도 실패했다",
            { cause: error }
          );
        });
      if (!recovered) await stop();
    },
    "the recorded tree",
    // 놓기는 진행 중인 복구(기록 하나)의 끝을 받은 뒤 트리를 끈다. 시작(`launchTree`)은 동기라 끝을 확인할 것이 없다.
    { releaseCap: recordedTreeCleanupMs(1) }
  );
  expect(
    (
      await folders.wait(
        folders.observe(tree.started, "the recorded tree's start"),
        "RECOVERY_TREE_START"
      )
    ).kind
  ).toBe("running");
  const file = path.join(home, "processes", `${tree.pid}.json`);
  recordProcess(home, {
    pid: tree.pid!,
    lease: tree.lease,
    supervisorStart: tree.supervisorStart,
  });
  // 기록의 시작 시각은 이미 쓰였다: Linux는 `recordProcess`가 그 자리에서, 그 밖의 OS는 그것이 `tree.supervisorStart`에 먼저 건 이행 반응 안에서 동기로 쓴다.
  // 같은 Promise의 반응은 건 차례로 돈다. 쓰기가 실패해 타이머로 미뤄졌으면 여기서 실패한다.
  const supervisorStart = await folders.wait(
    folders.observe(
      tree.supervisorStart,
      "the supervisor's report of the start"
    ),
    "RECOVERY_SUPERVISOR_START"
  );
  const written = await folders.step("RECOVERY_IO", () =>
    readFile(file, "utf8")
  );
  const record = JSON.parse(written) as { pid?: unknown; start?: unknown };
  expect({ pid: record.pid, start: record.start }).toEqual({
    pid: tree.pid,
    start: supervisorStart,
  });
  // 대상은 요청의 기록한 프로세스가 이 트리의 실행기(번호와 실행기가 알린 시작 시각)인 정리다. 표식 정리가 없는 Windows에서는
  // 실행기를 끄면 묶음이 닫혀 트리가 끝나는 것이 공용 실행(`launchTree`)의 계약이다.
  const cleaned = lease.cleaned;
  const recovered = awaitedLater(
    recover(1, root).then(() =>
      cleaned.some(
        (request) =>
          request.recorded?.pid === tree.pid &&
          request.recorded?.start === supervisorStart &&
          // Linux·macOS에서는 표식 정리가 대표를 포함한 프로그램을 끈다. 실행기만 끈 정리로는 트리의 끝이 아니다.
          (process.platform === "win32" || request.lease === tree.lease)
      )
    )
  );
  recovery.recovered = recovered;
  expect(await recovered).toBe(true);
  expect(
    await folders.step("RECOVERY_IO", () => readdir(path.dirname(file)))
  ).toEqual([]);
});

// 기록은 서버 밖의 프로그램도 고칠 수 있다. 이름과 맞지 않거나 번호가 아닌 기록으로는 아무것도 끝내지 않는다.
it("does not act on a record that does not match its name", async () => {
  const { root, directory } = await records();
  const child = await spawned(
    folders.ownChild(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: "ignore",
      })
    )
  );

  await writeJson(path.join(directory, "123.json"), {
    pid: child.pid,
    lease: "lease",
  });
  await writeJson(path.join(directory, "124.json"), {
    pid: "124; echo hello",
    lease: "lease",
  });
  await recover(2, root, { platform: withoutProc });
  expect(gone(child)).toBe(false);
  expect(await list(directory)).toEqual([]);
});

it.skipIf(process.platform === "win32")(
  "keeps the record while children outlive their leader on systems without /proc",
  async () => {
    const lifelines = await acquireLifelines(folders);
    const { root, directory } = await records();
    const left = await leftGroup(lifelines);
    const { group } = left;
    await writeJson(path.join(directory, `${group}.json`), {
      pid: group,
      lease: "lease",
    });
    await recover(1, root, { platform: withoutProc });
    expect(lifelines.open(left.name)).toBe(true);
    expect(await list(directory)).toEqual([`${group}.json`]);
    await left.end();
    await recheckGone(group);
    expect(await recover(1, root, { platform: withoutProc })).toBeUndefined();
    expect(await list(directory)).toEqual([]);
  }
);

it("keeps the record of a live process whose start cannot be read", async () => {
  const { root, directory } = await records();
  const child = await spawned(
    folders.ownChild(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      })
    )
  );
  const file = `${child.pid}.json`;
  folders.own(async () => {
    vi.unstubAllEnvs();
  }, "restoring the environment");
  await writeJson(
    path.join(directory, file),
    // 시작 시각은 이 시험의 뜻과 상관없다. 지금 시각으로 두어, 정리를 청받은 실행기가 그 뒤에 생긴 이 컴퓨터의 다른 프로그램을
    // "확인하지 못함"으로 세지 않게 한다(1970년이면 거의 모든 프로그램이 그 뒤에 생겼다).
    { pid: child.pid, lease: "lease", started: Date.now() }
  );
  vi.stubEnv("PATH", "");
  await recover(1, root, { platform: withoutProc });
  vi.unstubAllEnvs();
  expect(gone(child)).toBe(false);
  expect(await list(directory)).toEqual([file]);
  await folders.end(child);
  await recover(1, root, { platform: withoutProc });
  expect(await list(directory)).toEqual([]);
});

it("recovers every connection folder, including named ones", async () => {
  const root = await folders.within(
    folders.make("babojubot-recovery-"),
    "RECOVERY_FOLDER"
  );
  const directory = path.join(root, "providers/claude-work/processes");
  await makeDir(directory);
  await write(path.join(directory, "123.json"), "broken");
  await recover(1, root);
  expect(await list(directory)).toEqual([]);
});

// 서버가 강제로 끝난 뒤 에이전트까지 죽으면 대표와 그룹은 사라지고 새 세션의 명령만 남는다.
const platforms = [...new Set([process.platform, withoutProc])].filter(
  (platform) => platform !== "win32"
);
/** 표식은 exec 뒤에 보이므로 준비 줄을 낸 뒤에 돌려준다. */
const marked = async (
  value: string,
  script = "setInterval(() => {}, 1000)"
) => {
  const child = folders.ownChild(() =>
    spawn(process.execPath, ["-e", `console.log("ready"); ${script}`], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: process.env.PATH, [leaseVariable]: value },
    })
  );
  const outLines = new OutputLines(child);
  const ended = folders.observe(child, "close");
  await folders.wait(
    folders.observe(outLines, "line", { until: lineMatching("ready") }),
    "RECOVERY_MARKED_READY"
  );
  return {
    child,
    closed: async () =>
      (await folders.wait(ended, "RECOVERY_MARKED_END"))[0] as number | null,
  };
};
const currentBoot = () =>
  folders.step("RECOVERY_IO", async () =>
    process.platform === "linux"
      ? (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()
      : undefined
  );
async function recordFor(directory: string, pid: number, value: string) {
  await writeJson(path.join(directory, `${pid}.json`), {
    pid,
    start: testStart(),
    group: pid,
    boot: await currentBoot(),
    lease: value,
  });
}

it.each(platforms)(
  "stops a marked program left in another session after the leader and its group are gone (%s)",
  async (platform) => {
    const { root, directory } = await records();
    const value = crypto.randomUUID();
    const leftover = await marked(value);
    const ignored = await marked(crypto.randomUUID());
    const finished = await finishedPid();
    await recordFor(directory, finished, value);
    await recover(1, root, { platform });
    await leftover.closed();
    expect(gone(ignored.child)).toBe(false);
    expect(await list(directory)).toEqual([]);
  }
);

// /proc가 없으면 대표만 끝나고 남은 그룹이 우리 것인지 번호만으로는 모른다.
it.each(platforms)(
  "stops a leftover group whose members carry the run marker (%s)",
  async (platform) => {
    const lifelines = await acquireLifelines(folders);
    const { root, directory } = await records();
    const value = crypto.randomUUID();
    // 구성원은 대표의 표식(환경)을 물려받는다.
    const member = await leavingMember(lifelines);
    const leader = await marked(value, member.leader);
    await leader.closed();
    const group = leader.child.pid!;
    await recordFor(directory, group, value);
    await recover(1, root, { platform });
    // 남은 구성원이 꺼졌는지는 그 구성원이 쥔 연결의 닫힘으로 본다(거둔 대표의 그룹 번호로 보지 않는다).
    await lifelines.closed(member.name);
    expect(await list(directory)).toEqual([]);
  }
);

it.skipIf(process.platform === "win32")(
  "keeps the record when programs with the run marker could not be looked up",
  async () => {
    const warn = ownedSpy(folders, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    const { root, directory } = await records();
    const finished = await finishedPid();
    const marker = crypto.randomUUID();
    await recordFor(directory, finished, marker);
    const fails = { lease: marker, failedAt: [] as string[] };
    lease.fails = fails;
    await recover(1, root);
    expect(fails.failedAt).toEqual([marker]);
    expect(await list(directory)).toEqual([`${finished}.json`]);
    expect(loggedDiagnostics(warn.mock.calls)).toEqual([
      kept(`${finished}.json`, "SUPERVISOR_UNAVAILABLE"),
    ]);
  }
);

// 형식이 깨진 기록은 어떤 프로세스도 가리키지 않으므로 그 값으로 프로그램을 찾지 않고 기록만 지운다.
it.each([
  ["a run marker that is not text", { lease: 5 }],
  ["a leader start that is not text", { start: 5 }],
  ["a boot id that is not text", { boot: 5 }],
  ["a start time that is not a number", { started: "1" }],
])("does not trust a record with %s", async (_shape, broken) => {
  const { root, directory } = await records();
  const finished = await finishedPid();
  await writeJson(path.join(directory, `${finished}.json`), {
    pid: finished,
    start: testStart(),
    group: finished,
    boot: await currentBoot(),
    lease: crypto.randomUUID(),
    ...broken,
  });
  await recover(1, root);
  expect(lease.stopped).toEqual([]);
  expect(await list(directory)).toEqual([]);
});

it.each([
  ["null", null],
  ["a list", [1]],
  ["text", "record"],
])("removes a record that is %s", async (_shape, content) => {
  const { root, directory } = await records();
  const finished = await finishedPid();
  await write(
    path.join(directory, `${finished}.json`),
    JSON.stringify(content)
  );
  await recover(1, root);
  expect(lease.stopped).toEqual([]);
  expect(await list(directory)).toEqual([]);
});

// 지원하는 예전 형식: /proc가 없는 시스템의 기록에는 시작 시각·부팅 식별자가 없을 수 있고, 표식이 없는 기록도 읽는다.
// Windows는 표식으로 프로그램을 찾아 끄지 않고 감독 실행기의 묶음이 끄므로, 표식 정리를 보는 이 시험을 건너뛴다.
it.skipIf(process.platform === "win32")(
  "still recovers the record shapes it has written before",
  async () => {
    // 시작 시각은 지금 시각으로 둔다(위 시험과 같은 까닭).
    for (const fields of [{}, { started: Date.now() }]) {
      const { root, directory } = await records();
      const finished = await finishedPid();
      const value = crypto.randomUUID();
      await writeJson(path.join(directory, `${finished}.json`), {
        pid: finished,
        lease: value,
        ...fields,
      });
      lease.stopped = [];
      await recover(1, root, { platform: withoutProc });
      expect(lease.stopped).toEqual([value]);
      expect(await list(directory)).toEqual([]);
    }
    const { root, directory } = await records();
    const finished = await finishedPid();
    await writeJson(path.join(directory, `${finished}.json`), {
      pid: finished,
    });
    lease.stopped = [];
    await recover(1, root, { platform: withoutProc });
    expect(lease.stopped).toEqual([]);
    expect(await list(directory)).toEqual([]);
  }
);

// Windows는 표식 정리를 하지 않아 건너뛴다.
it.skipIf(process.platform === "win32")(
  "reads a complete record with the fields it does not use",
  async () => {
    const { root, directory } = await records();
    const finished = await finishedPid();
    const value = crypto.randomUUID();
    await writeJson(path.join(directory, `${finished}.json`), {
      pid: finished,
      start: testStart(),
      group: finished,
      state: "S",
      boot: await currentBoot(),
      lease: value,
    });
    await recover(1, root);
    expect(lease.stopped).toEqual([value]);
    expect(await list(directory)).toEqual([]);
  }
);

// 시작 시각이 없는 Linux 기록은 대표를 확인할 수 없다. 대표도 그룹도 없으면 남은 것이 없으므로 표식만 정리하고 기록을 지운다.
it.skipIf(process.platform !== "linux")(
  "finishes a Linux record without a leader start once nothing is left",
  async () => {
    const { root, directory } = await records();
    const finished = await finishedPid();
    const value = crypto.randomUUID();
    await writeJson(path.join(directory, `${finished}.json`), {
      pid: finished,
      boot: await currentBoot(),
      lease: value,
    });
    await recover(1, root);
    expect(lease.stopped).toEqual([value]);
    expect(await list(directory)).toEqual([]);
  }
);

it("stays quiet when there is no provider record folder", async () => {
  const warn = ownedSpy(folders, () => vi.spyOn(console, "warn"));
  const root = await folders.within(
    folders.make("babojubot-recovery-"),
    "RECOVERY_FOLDER"
  );
  warn.mockClear().mockImplementation(() => {});

  await recover(0, root);

  expect(warn).not.toHaveBeenCalled();
});

it("warns with the failure code and goes on when the provider record folder cannot be listed", async () => {
  const warn = ownedSpy(folders, () => vi.spyOn(console, "warn"));
  const root = await folders.within(
    folders.make("babojubot-recovery-"),
    "RECOVERY_FOLDER"
  );
  // 목록을 읽을 수 없는 자리: 폴더 자리에 파일이 있다(ENOTDIR). 없음과 다른 오류다.
  await write(path.join(root, "providers"), "");
  warn.mockClear().mockImplementation(() => {});

  await recover(0, root);

  expect(loggedDiagnostics(warn.mock.calls)).toEqual([
    { event: "recovery.records-unlisted", cause: "ENOTDIR" },
  ]);
});

it("warns with the failure code and goes on when one connection's record folder cannot be listed", async () => {
  const warn = ownedSpy(folders, () => vi.spyOn(console, "warn"));
  const root = await folders.within(
    folders.make("babojubot-recovery-"),
    "RECOVERY_FOLDER"
  );
  await makeDir(path.join(root, "providers", "codex"));
  await write(path.join(root, "providers", "codex", "processes"), "");
  // 읽지 못한 연결의 앞뒤 연결에 다른 부팅의 기록을 하나씩 둔다: 이어서 가면 둘 다 지운다.
  const others = ["claude", "opencode"].map((provider) =>
    path.join(root, "providers", provider, "processes")
  );
  for (const directory of others) {
    await makeDir(directory);
    const finished = await finishedPid();
    await writeJson(path.join(directory, `${finished}.json`), {
      pid: finished,
      start: testStart(),
      group: finished,
      boot: "another-boot",
      lease: "x",
    });
  }
  warn.mockClear().mockImplementation(() => {});

  await recover(2, root);

  expect(loggedDiagnostics(warn.mock.calls)).toEqual([
    {
      event: "recovery.provider-records-unread",
      fields: { provider: "codex" },
      cause: "ENOTDIR",
    },
  ]);
  for (const directory of others) expect(await list(directory)).toEqual([]);
});

// 복구와 같은 자리·같은 이름 판정으로 남은 기록의 번호만 돌려주되, 복구와 달리 읽지 못한 자리를 넘기지 않고 던진다.
// 부르는 쪽(chaos 장면 정리 등)은 "기록 없음"을 끝난 증거로 쓰므로, 빈 목록으로 접으면 확인하지 못한 것을 끝난 것으로 센다.
it("lists the process records of every connection by their numbers", async () => {
  const root = await folders.within(
    folders.make("babojubot-records-"),
    "RECOVERY_FOLDER"
  );
  await makeDir(path.join(root, "providers", "codex", "processes"));
  await makeDir(path.join(root, "providers", "opencode", "processes"));
  // 연결 폴더만 있고 기록 폴더가 없는 연결은 기록이 없다.
  await makeDir(path.join(root, "providers", "claude"));
  await write(
    path.join(root, "providers", "codex", "processes", "123.json"),
    "{}"
  );
  await write(
    path.join(root, "providers", "opencode", "processes", "456.json"),
    "{}"
  );
  // 기록 이름이 아닌 것(쓰다 만 임시 파일, 숫자가 아닌 이름)은 기록이 아니다.
  await write(
    path.join(root, "providers", "codex", "processes", "123.json.tmp"),
    "{}"
  );
  await write(
    path.join(root, "providers", "codex", "processes", "notes.json"),
    "{}"
  );

  expect(
    (
      await folders.step("RECOVERY_LIST", async () => processRecordPids(root))
    ).toSorted((a, b) => a - b)
  ).toEqual([123, 456]);
});

it("lists no records when the data folder has no provider folder", async () => {
  const root = await folders.within(
    folders.make("babojubot-records-"),
    "RECOVERY_FOLDER"
  );

  expect(
    await folders.step("RECOVERY_LIST", async () => processRecordPids(root))
  ).toEqual([]);
});

it.each([
  ["the provider folder", ["providers"]],
  ["a connection's record folder", ["providers", "codex", "processes"]],
])(
  "throws instead of listing no records when %s cannot be listed",
  async (_what, place) => {
    const root = await folders.within(
      folders.make("babojubot-records-"),
      "RECOVERY_FOLDER"
    );
    await makeDir(path.join(root, ...place.slice(0, -1)));
    // 목록을 읽을 수 없는 자리: 폴더 자리에 파일이 있다(ENOTDIR). 없음과 다른 오류다.
    await write(path.join(root, ...place), "");

    const failed = await folders.rejection(
      folders.acquire(
        async () => processRecordPids(root),
        "ends by itself",
        "listing the process records"
      ),
      "RECOVERY_LIST"
    );
    expect({
      code: (failed as NodeJS.ErrnoException).code,
      path: (failed as NodeJS.ErrnoException).path,
    }).toEqual({ code: "ENOTDIR", path: path.join(root, ...place) });
  }
);
