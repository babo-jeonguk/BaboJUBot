import {
  only,
  present,
  TestEvidenceFailure,
} from "@babojubot/contracts/testing";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { realClock, TreeStopFailure, unconfirmedEnd } from "@babojubot/process";
import { removeFolder } from "@babojubot/process/remove-folder";
import { cleanupList } from "./cleanup-list.ts";
import { acceptLeftRun } from "./left-runs.ts";
import { makeFolder } from "./owned-folder.ts";
import {
  collectRunFolders,
  runsLeft,
  runRecord,
  recoverProviderProcesses,
} from "./recovery.ts";
import {
  cleanThroughSupervisor,
  leaseVariable,
  supervisorBoot,
} from "@babojubot/process/recovery";
import { needs, neverAborted, testFolders } from "@babojubot/process/testing";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "@babojubot/process/lifelines";
import { lifelineHolder, reportAfter } from "@babojubot/process/test-cleanup";
import {
  entryState,
  lineMatching,
  watchDiagnostics,
  OutputLines,
  stageTierMs,
  processStartTicks,
} from "@babojubot/process/test-support";
import { recoveryMs } from "./end-limits-support.ts";
import { uncheckedLeft } from "./tree-stop-failures-support.ts";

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
    /** 대표 프로그램이 끝나기까지. */
    RECOVERY_LEADER_END: Record<string, never>;
    /** 표식이 있는 프로그램이 끝나기까지. */
    RECOVERY_MARKED_END: Record<string, never>;
    /** 실행을 기록한 서버의 프로그램이 준비 줄을 알리기까지. */
    RECOVERY_SERVER_READY: Record<string, never>;
    /** 서버를 잃은 실행기가 끝나기까지. */
    RECOVERY_SUPERVISOR_ENDS: Record<string, never>;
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
    throw new TestEvidenceFailure({
      code: "SETUP_FAILED",
      what: `the finished process (it ended with ${child.exitCode ?? child.signalCode})`,
    });
  return present(child.pid, "the finished process's number");
}

/**
 * 기록의 시작 시각은 정리 요청의 실행 시작(`since`)으로도 쓰여, 과거 값이어야 그 전부터 있던 숨은 프로그램을 "확인하지 못함"으로 세지 않는다.
 * Linux는 `/proc`의 부팅 뒤 clock tick이고 읽지 못하면 던진다: 다른 단위로 대신하면 실행 시작이 미래가 되어 판정이 꺼진다.
 * macOS는 epoch 뒤 마이크로초, Windows는 100나노초 FILETIME이다.
 */
function testStart(): string {
  switch (process.platform) {
    case "linux": {
      return String(
        present(
          processStartTicks(process.pid),
          "this test process's start in /proc"
        )
      );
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
      throw new TestEvidenceFailure({
        code: "SETUP_FAILED",
        what: `a start time on ${process.platform}`,
      });
  }
}

type CleanRequest = Parameters<typeof cleanThroughSupervisor>[0];
// 감독 실행기의 표식 정리 실패를 주입하고 정리를 청한 표식을 기록한다. 대역은 불린 순간(첫 `await` 전)의 기록 칸에만 쓴다.
// 시험이 시한을 넘겨 본문이 afterEach 뒤에도 돌면, 그 뒤에 불린 호출은 다음 시험의 기록 칸을 잡는다.
// 정리 실패(`fails`)는 그 시험이 기록에 쓴 무작위 표식을 실은 요청만 고르므로 다른 시험의 늦은 요청은 걸리지 않는다.
const lease = vi.hoisted(() => ({
  fails: undefined as
    | { lease: string; failedAt: string[]; failure?: TreeStopFailure }
    | undefined,
  /** 그 표식의 정리에 이 답을 낸다. */
  answers: undefined as
    { lease: string; answer: "ended" | "supervisor-gone" } | undefined,
  stopped: [] as unknown[],
  requests: [] as CleanRequest[],
  /** 정리의 답을 이 약속 뒤로 미룬다. 받는 값은 지금까지 온 정리 요청의 수다. */
  arrived: undefined as ((count: number) => Promise<void>) | undefined,
  /** 실행기가 아직 부팅을 알리지 않은 때로 답한다. */
  bootUntold: false,
}));
vi.mock("@babojubot/process/recovery", async (original) => {
  const real = await original<typeof import("@babojubot/process/recovery")>();
  return {
    ...real,
    supervisorBoot: () =>
      lease.bootUntold ? undefined : real.supervisorBoot(),
    cleanThroughSupervisor: async (request: CleanRequest) => {
      const { requests, stopped, fails, answers, arrived } = lease;
      requests.push(request);
      await arrived?.(requests.length);
      stopped.push(request.lease);
      if (fails !== undefined && request.lease === fails.lease) {
        fails.failedAt.push(request.lease);
        throw (
          fails.failure ??
          new TreeStopFailure(
            "SUPERVISOR_UNAVAILABLE",
            "the supervisor's cleanup failed"
          )
        );
      }
      if (request.lease === answers?.lease) return answers.answer;
      return real.cleanThroughSupervisor(request);
    },
  };
});
const removal = vi.hoisted(() => ({
  /** 있으면 그 폴더의 지우기가 이 오류로 실패한다. */
  refused: undefined as { folder: string; error: Error } | undefined,
}));
vi.mock("@babojubot/process/remove-folder", async (original) => {
  const real =
    await original<typeof import("@babojubot/process/remove-folder")>();
  const refusing: typeof real.removeFolder = async (folder, options) => {
    if (folder === removal.refused?.folder) throw removal.refused.error;
    await real.removeFolder(folder, options);
  };
  return { ...real, removeFolder: refusing };
});

const folders = testFolders({ tier: "process" });
// 남은 구성원은 그 연결로 끝낸다(`leavingMember`). 거둔 대표의 번호(그룹 번호)로는 신호하지도 판정하지도 않는다.
beforeEach(() => {
  folders.restore(() => {
    lease.fails = undefined;
    lease.answers = undefined;
    removal.refused = undefined;
    lease.stopped = [];
    lease.requests = [];
    lease.arrived = undefined;
    lease.bootUntold = false;
  }, "the recovery double reset");
});
// 구성원이 살아 있는 동안 그룹 번호는 다른 그룹에 쓰이지 않는다.
const recover = (dataDir: string) =>
  folders.step(
    "RECOVERY_RUN",
    () => recoverProviderProcesses(dataDir, realClock),
    {
      cap: reportAfter(recoveryMs),
    }
  );
let members = 0;
/** `leader`는 구성원을 자기 그룹에 띄우고, 구성원이 연결을 쥐었다고 알린 뒤 끝나는 대표의 문장이다. */
function leavingMember(lifelines: TieredLifelineWatch) {
  const name = `member-${++members}`;
  const member = lifelineHolder(
    lifelines,
    name,
    'require("node:fs").writeSync(3, "connected\\n");'
  );
  folders.own(member.end, name);
  return {
    name,
    leader: `const m = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`${member.code} setInterval(() => {}, 1000);`)}], { stdio: ["ignore", "ignore", "ignore", "pipe"] }); m.stdio[3].once("data", () => process.exit(0));`,
  };
}
/** 대표가 끝나고 연결을 쥔 구성원만 남은 새 세션 그룹이다. */
async function leftGroup(lifelines: TieredLifelineWatch) {
  const member = leavingMember(lifelines);
  const leader = folders.ownChild(() =>
    spawn(process.execPath, ["-e", member.leader], {
      detached: true,
      stdio: "ignore",
    })
  );
  await folders.wait(folders.observe(leader, "close"), "RECOVERY_LEADER_END");
  return {
    group: present(leader.pid, "the leader's number"),
    name: member.name,
  };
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
const list = (directory: string) =>
  folders.step("RECOVERY_IO", () => readdir(directory));
const makeDir = (directory: string) =>
  folders.step("RECOVERY_IO", () => mkdir(directory, { recursive: true }));
const writeJson = (file: string, record: Record<string, unknown>) =>
  write(file, JSON.stringify(record));
const anotherBoot = "00000000-0000-4000-8000-000000000000";
const quietWarnings = () => watchDiagnostics(folders, "warn");
/** 다른 부팅에서 남은 것은 이미 없다. 이 부팅을 아는 체제에서는 그 기록을 아무것도 묻지 않고 지운다(`askedOf`). */
async function writeEndedRecord(directory: string) {
  const value = crypto.randomUUID();
  await writeJson(path.join(directory, `${value}.json`), {
    pid: await finishedPid(),
    start: testStart(),
    boot: anotherBoot,
    lease: value,
  });
  return value;
}
/** `writeEndedRecord`의 기록 때문에 실행기에 청하는 정리. 부팅을 모르는 체제(Windows)는 다른 부팅의 것임을 알 수 없어 한 번 묻는다. */
const askedOf = (ended: string) =>
  supervisorBoot() === undefined ? [ended] : [];
const askedLeases = () => lease.requests.map((request) => request.lease);
const kept = (record: string, cause: string) => ({
  event: "recovery.record-kept",
  fields: { provider: "claude", record },
  cause,
});

// 실행기는 자기 그룹에 혼자다(프로그램은 자기 그룹에 띄운다). 실행기가 끝난 뒤 그 번호의 그룹에 있는 것은 번호가 다시 주어진 남이다.
it(
  "leaves a group alone that has the number of a supervisor that is gone",
  needs("process-groups"),
  async () => {
    const lifelines = await acquireLifelines(folders);
    const { root, directory } = await records();
    const left = await leftGroup(lifelines);
    await recordFor(directory, left.group, crypto.randomUUID());
    await recover(root);
    await lifelines.answers(left.name);
    expect(await list(directory)).toEqual([]);
  }
);

/** 기록이 가리키지만 복구가 건드리지 않을 새 세션의 프로그램. */
async function bystander() {
  const lifelines = await acquireLifelines(folders);
  const program = lifelines.hold("bystander");
  const child = folders.ownChild(() =>
    spawn(process.execPath, ["-e", program], {
      detached: true,
      stdio: "ignore",
    })
  );
  await lifelines.connected("bystander");
  return {
    pid: present(child.pid, "the bystander's number"),
    answers: () => lifelines.answers("bystander"),
  };
}

// Windows에서는 사라진 실행기의 트리가 아직 끝나는 중일 수 있고, 그 끝은 다시 물어도 볼 수 없다.
it("forgets a run whose supervisor is gone, and leaves a folder it cannot remove yet to the next start", async () => {
  const { root, directory } = await records();
  const folder = makeFolder({
    home: path.dirname(directory),
    parent: root,
    name: "babojubot-attempt",
    container: false,
    clock: realClock,
  });
  folder.abandon();
  const value = crypto.randomUUID();
  await writeJson(path.join(directory, `${value}.json`), {
    pid: await finishedPid(),
    start: testStart(),
    boot: supervisorBoot(),
    lease: value,
    folders: [folder.record],
  });
  lease.answers = { lease: value, answer: "supervisor-gone" };
  removal.refused = {
    folder: folder.path,
    error: Object.assign(new Error("injected: busy"), { code: "EBUSY" }),
  };
  const start = async () => {
    await recover(root);
    await folders.step("RECOVERY_RUN", () =>
      collectRunFolders(root, "confirmed", realClock)
    );
  };
  const warned = quietWarnings();
  await start();
  expect(await list(directory)).toEqual([`${folder.record}.folder`]);
  expect(entryState(folder.path)).toBe("present");
  expect(warned.seen()).toEqual([
    {
      event: "recovery.folder-kept",
      fields: {
        provider: "claude",
        record: folder.record,
        why: "failed",
        containers: "confirmed",
      },
      cause: "EBUSY",
    },
  ]);

  removal.refused = undefined;
  await start();
  expect(await list(directory)).toEqual([]);
  expect(entryState(folder.path)).toBe("absent");
  expect(askedLeases()).toEqual([value]);
});

// 시작 시각은 언제 물어도 같으므로 비교에 여유를 두지 않는다.
it("leaves a process whose start differs from the recorded one", async () => {
  const { root, directory } = await records();
  const child = await bystander();

  await writeJson(
    path.join(directory, `${child.pid}.json`),
    // 이 시험 프로세스의 시작 시각이라 자식의 것과 다르다(자식은 그 뒤에 시작했다).
    {
      pid: child.pid,
      lease: "lease",
      boot: supervisorBoot(),
      start: testStart(),
    }
  );
  await recover(root);
  await child.answers();
  expect(await list(directory)).toEqual([]);
});

// 번호만으로는 그 프로세스가 우리 실행기였는지, 그 번호가 다시 주어졌는지 모른다. 표식이나 정확한 시작 시각이 없는 기록으로는 아무것도
// 묻지 않고 남긴다. `started`는 이전 판이 남긴 초 단위 시작 시각이라 같은 초 안에 다시 주어진 번호를 가리지 못한다.
it.each<[string, Record<string, unknown>]>([
  ["nothing but its number", {}],
  ["no start", { lease: "lease" }],
  ["a start kept only to the second", { lease: "lease", started: 1.7e12 }],
  ["no marker", { start: "1700000000123456" }],
])("keeps a record that holds %s", async (_shape, fields) => {
  await keepsRecordsWith(fields);
});

// 부팅 식별자가 없는 체제(Windows)의 온전한 기록은 이 모양이다.
it(
  "keeps a record that holds no boot",
  needs("posix-tree-cleanup"),
  async () => {
    await keepsRecordsWith({
      lease: "lease",
      start: "1700000000123456",
      boot: undefined,
    });
  }
);

async function keepsRecordsWith(fields: Record<string, unknown>) {
  const warned = quietWarnings();
  const { root, directory } = await records();
  const child = await bystander();
  const files = [`${child.pid}.json`, `${await finishedPid()}.json`].sort();
  for (const file of files)
    await writeJson(path.join(directory, file), {
      pid: Number.parseInt(file, 10),
      boot: supervisorBoot(),
      ...fields,
    });
  await recover(root);
  expect(lease.requests).toEqual([]);
  await child.answers();
  expect((await list(directory)).sort()).toEqual(files);
  expect(warned.seen()).toEqual(
    files.map((file) => kept(file, "RECORD_WITHOUT_IDENTITY"))
  );
}

/**
 * 이 시험과 다른 서버가 실행 하나를 띄우고 기록한다. `lose`는 그 서버를 강제로 끝낸다. 프로그램은 SIGTERM을 받을 때마다 `terms`에 한 줄을 적고 끝나지 않는다:
 * 그 실행기는 유예가 지나야 끝난다.
 */
async function recordingServer(lifelines: TieredLifelineWatch) {
  const { root } = await records();
  const home = path.join(root, "providers/claude");
  const terms = path.join(root, "terms");
  const program = "recorded-program";
  const termed = "recorded-program-termed";
  const held = lifelineHolder(lifelines, program, 'console.log("ready");');
  folders.own(held.end, program);
  const script = `process.on("SIGTERM", () => process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(terms)}, "TERM\\n")); process.once("SIGTERM", () => ${lifelines.hold(termed)}); ${held.code} setInterval(() => {}, 1000);`;
  const serverFile = path.join(root, "server.mjs");
  await write(
    serverFile,
    `import { launchTree, prepareSupervisor, realClock } from ${JSON.stringify(import.meta.resolve("@babojubot/process"))};
     import { runRecord } from ${JSON.stringify(new URL("./recovery.ts", import.meta.url).href)};
     const supervisor = await prepareSupervisor({ clock: realClock });
     if (!supervisor.ok) throw supervisor;
     const home = ${JSON.stringify(home)};
     const tree = launchTree({
       clock: realClock,
       command: [process.execPath, "-e", ${JSON.stringify(script)}],
       args: [],
       cwd: process.cwd(),
       env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
       stdio: ["ignore", "pipe", "ignore"],
       record: runRecord(home, [], realClock),
     });
     tree.stdout.pipe(process.stdout);`
  );
  const server = folders.ownChild(() =>
    spawn(process.execPath, [serverFile], {
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        SystemRoot: process.env.SystemRoot,
      },
    })
  );
  const lines = new OutputLines(server);
  await folders.wait(
    folders.observe(lines, "line", { until: lineMatching("ready") }),
    "RECOVERY_SERVER_READY",
    { unless: folders.observe(lines, "end"), cap: stageTierMs.boot }
  );
  lines.close();
  await lifelines.connected(program);
  const directory = path.join(home, "processes");
  const name = only(await list(directory), "the run's record");
  const saved = z
    .object({ pid: z.number(), start: z.string(), lease: z.string() })
    .parse(
      JSON.parse(
        await folders.step("RECOVERY_IO", () =>
          readFile(path.join(directory, name), "utf8")
        )
      )
    );
  return {
    saved,
    root,
    directory,
    terms: () => folders.step("RECOVERY_IO", () => readFile(terms, "utf8")),
    termed: () => lifelines.connected(termed),
    lose: () => server.kill("SIGKILL"),
    answers: () => lifelines.answers(program),
    ended: () => lifelines.closed(program),
    endedWhenAsked: () => lifelines.endedWhenAsked(program),
  };
}

// 그 서버가 살아 있어 실행기는 스스로 끝나지 않는다: 복구가 실행기와 그 트리를 끈다. Windows는 실행기를 끄면 그 묶음이 닫혀 트리가 끝난다.
it(
  "stops a process another server recorded",
  needs("ending-found-programs"),
  async () => {
    const run = await recordingServer(await acquireLifelines(folders));
    await recover(run.root);
    await run.ended();
    expect(await list(run.directory)).toEqual([]);
  }
);

// macOS의 번호로는 멈춘 실행기에 안전하게 신호할 수 없다. 제 트리를 끝낼 상한까지 끝나지 않으면 남은 것으로 알리고 기록을 남긴다.
it(
  "tells of a recorded supervisor that does not end, and leaves it and its tree running",
  needs("telling-found-programs"),
  async () => {
    const warned = quietWarnings();
    const run = await recordingServer(await acquireLifelines(folders));
    await recover(run.root);
    await run.answers();
    expect(await list(run.directory)).toEqual([`${run.saved.lease}.json`]);
    const [told] = warned.seen();
    expect(programsNotice(run.saved.pid)).toMatchObject({ total: 2 });
    expect(told).toMatchObject({
      event: "recovery.record-unconfirmed",
      cause: "TREE_LEFT",
      fields: {
        problem: {
          programs: {
            group: 0,
            outside: 2,
            listed: expect.arrayContaining([
              expect.objectContaining({ pid: run.saved.pid }),
            ]),
          },
        },
      },
    });
  }
);

// Windows의 실행기는 서버와 함께 끝나 제 트리를 따로 끄지 않는다.
describe(
  "a supervisor that outlives its server",
  needs("posix-tree-cleanup"),
  () => {
    it("removes its record once its tree has ended", async () => {
      const run = await recordingServer(await acquireLifelines(folders));
      run.lose();
      const { saved } = run;
      // 이 정리는 그 실행기의 끝을 기다리기만 하고 기록은 건드리지 않는다.
      await folders.step("RECOVERY_SUPERVISOR_ENDS", () =>
        cleanThroughSupervisor({
          lease: saved.lease,
          recorded: { pid: saved.pid, start: saved.start },
          clock: realClock,
        })
      );
      await run.ended();
      expect(await list(run.directory)).toEqual([]);
    });

    it("is waited for, not signalled, while it ends its tree", async () => {
      const run = await recordingServer(await acquireLifelines(folders));
      run.lose();
      await run.termed();
      // 물을 때 그 실행기는 아직 이 프로그램을 끝내는 중이다. 기다리지 않은 복구는 자기 실행기로 TERM을 하나 더 보낸다.
      let asked = 0;
      lease.arrived = async () => {
        await run.answers();
        asked += 1;
      };
      await recover(run.root);
      expect(asked).toBe(1);
      await run.endedWhenAsked();
      expect(await run.terms()).toBe("TERM\n");
      expect(await list(run.directory)).toEqual([]);
    });
  }
);

// 기록은 서버 밖의 프로그램도 고칠 수 있다. 이름과 맞지 않는 기록으로는 아무것도 끝내지 않는다.
it("does not act on a record that does not match its name", async () => {
  const warned = quietWarnings();
  const { root, directory } = await records();
  const child = await bystander();

  await writeJson(path.join(directory, "123.json"), {
    pid: child.pid,
    start: testStart(),
    boot: supervisorBoot(),
    lease: "lease",
  });
  await recover(root);
  expect(lease.requests).toEqual([]);
  await child.answers();
  expect(await list(directory)).toEqual(["123.json"]);
  expect(warned.seen()).toEqual([kept("123.json", "RECORD_UNREADABLE")]);
});

it("recovers every connection folder, including named ones", async () => {
  const root = await folders.within(
    folders.make("babojubot-recovery-"),
    "RECOVERY_FOLDER"
  );
  const directory = path.join(root, "providers/claude-work/processes");
  await makeDir(directory);
  const ended = await writeEndedRecord(directory);
  await recover(root);
  expect(askedLeases()).toEqual(askedOf(ended));
  expect(await list(directory)).toEqual([]);
});

// 서버가 강제로 끝난 뒤 에이전트까지 죽으면 대표와 그룹은 사라지고 새 세션의 명령만 남는다.
/** 표식은 exec 뒤에 보이므로 준비 줄을 낸 뒤에 돌려준다. */
const marked = async (value: string, script?: string) => {
  const lifelines = await acquireLifelines(folders);
  const held = lifelines.hold("marked", script);
  const child = folders.ownChild(() =>
    spawn(process.execPath, ["-e", held], {
      detached: true,
      stdio: "ignore",
      env: { PATH: process.env.PATH, [leaseVariable]: value },
    })
  );
  const ended = folders.observe(child, "close");
  await lifelines.connected("marked");
  return {
    pid: present(child.pid, "the marked program's number"),
    child,
    answers: () => lifelines.answers("marked"),
    closed: () => folders.wait(ended, "RECOVERY_MARKED_END"),
  };
};
async function recordFor(directory: string, pid: number, value: string) {
  await writeJson(path.join(directory, `${value}.json`), {
    pid,
    start: testStart(),
    boot: supervisorBoot(),
    lease: value,
  });
}

describe(
  "programs that carry the run marker",
  needs("posix-tree-cleanup"),
  () => {
    it(
      "are stopped in another session after the leader and its group are gone",
      needs("ending-found-programs"),
      async () => {
        const { root, directory } = await records();
        const value = crypto.randomUUID();
        const leftover = await marked(value);
        const ignored = await marked(crypto.randomUUID());
        const finished = await finishedPid();
        await recordFor(directory, finished, value);
        await recover(root);
        await leftover.closed();
        await ignored.answers();
        expect(await list(directory)).toEqual([]);
      }
    );

    // /proc가 없으면 대표만 끝나고 남은 그룹이 우리 것인지 번호만으로는 모른다.
    it(
      "are stopped with the leftover group they are in",
      needs("ending-found-programs"),
      async () => {
        const lifelines = await acquireLifelines(folders);
        const { root, directory } = await records();
        const value = crypto.randomUUID();
        // 구성원은 대표의 표식(환경)을 물려받는다.
        const member = leavingMember(lifelines);
        const leader = await marked(value, member.leader);
        await leader.closed();
        await recordFor(directory, leader.pid, value);
        await recover(root);
        // 남은 구성원이 꺼졌는지는 그 구성원이 쥔 연결의 닫힘으로 본다(거둔 대표의 그룹 번호로 보지 않는다).
        await lifelines.closed(member.name);
        expect(await list(directory)).toEqual([]);
      }
    );

    // 기록은 남은 것이 끝났음을 확인할 때까지 남는다. 사람이 끄고 나면 다음 복구가 지운다.
    it(
      "are told of and left running, with the record, until they have ended",
      needs("telling-found-programs"),
      async () => {
        const warned = quietWarnings();
        const { root, directory } = await records();
        const value = crypto.randomUUID();
        const leftover = await marked(value);
        const finished = await finishedPid();
        await recordFor(directory, finished, value);
        await recover(root);
        await leftover.answers();
        expect(await list(directory)).toEqual([`${value}.json`]);
        expect(programsNotice(leftover.pid)).toMatchObject({ total: 1 });
        expect(warned.seen()).toEqual([
          {
            event: "recovery.record-unconfirmed",
            fields: {
              provider: "claude",
              record: `${value}.json`,
              problem: expect.objectContaining({
                code: "TREE_LEFT",
                leftReason: "TREE_NOT_ENDED",
                programs: {
                  group: 0,
                  outside: 1,
                  listed: [
                    {
                      place: "outside",
                      pid: leftover.pid,
                      name: path.basename(process.execPath),
                    },
                  ],
                },
              }),
            },
            cause: "TREE_LEFT",
          },
        ]);
        leftover.child.kill("SIGKILL");
        await leftover.closed();
        await recover(root);
        expect(await list(directory)).toEqual([]);
      }
    );
  }
);

it(
  "keeps the record when programs with the run marker could not be looked up",
  needs("posix-tree-cleanup"),
  async () => {
    const warn = watchDiagnostics(folders, "warn");
    const { root, directory } = await records();
    const finished = await finishedPid();
    const marker = crypto.randomUUID();
    await recordFor(directory, finished, marker);
    const fails = { lease: marker, failedAt: [] as string[] };
    lease.fails = fails;
    await recover(root);
    expect(fails.failedAt).toEqual([marker]);
    expect(await list(directory)).toEqual([`${marker}.json`]);
    expect(warn.seen()).toEqual([
      {
        event: "recovery.record-unconfirmed",
        fields: {
          provider: "claude",
          record: `${marker}.json`,
          problem: { code: "SUPERVISOR_UNAVAILABLE" },
        },
        cause: "SUPERVISOR_UNAVAILABLE",
      },
    ]);
  }
);

// 깨진 기록이 가리키던 실행은 아직 돌 수 있다. 지우면 그것을 다시 찾을 길이 없으므로 아무것도 묻지 않고 남기고, 다른 기록은 이어서 다룬다.
it.each<[string, (record: Record<string, unknown>) => string]>([
  ["is cut off", (record) => JSON.stringify(record).slice(0, -5)],
  ["is null", () => "null"],
  ["is a list", () => "[1]"],
  [
    "has a number that is text",
    (record) =>
      JSON.stringify({ ...record, pid: `${String(record.pid)}; echo hello` }),
  ],
  [
    "has a marker that is not text",
    (record) => JSON.stringify({ ...record, lease: 5 }),
  ],
  [
    "has a start that is not text",
    (record) => JSON.stringify({ ...record, start: 5 }),
  ],
  [
    "has a start that is not a whole number",
    (record) => JSON.stringify({ ...record, start: "1.5" }),
  ],
  [
    "has a boot id that is not text",
    (record) => JSON.stringify({ ...record, boot: 5 }),
  ],
  [
    "has a boot id of another form",
    (record) => JSON.stringify({ ...record, boot: "yesterday" }),
  ],
])("keeps a record that %s and goes on", async (_shape, broken) => {
  const warned = quietWarnings();
  const { root, directory } = await records();
  const value = crypto.randomUUID();
  const name = `${value}.json`;
  await write(
    path.join(directory, name),
    broken({
      pid: await finishedPid(),
      start: testStart(),
      boot: supervisorBoot(),
      lease: value,
    })
  );
  const whole = await writeEndedRecord(directory);
  await recover(root);
  expect(askedLeases()).toEqual(askedOf(whole));
  expect(await list(directory)).toEqual([name]);
  expect(warned.seen()).toEqual([kept(name, "RECORD_UNREADABLE")]);
});

it("keeps a record whose file cannot be read", async () => {
  const warned = quietWarnings();
  const { root, directory } = await records();
  await makeDir(path.join(directory, "123.json"));
  await recover(root);
  expect(await list(directory)).toEqual(["123.json"]);
  expect(warned.seen()).toEqual([kept("123.json", "EISDIR")]);
});

/** 목록은 이 시험 프로세스에 하나라, 이 시험이 만든 것만 가려 본다. */
const recordNotices = (root: string) =>
  cleanupList
    .notices()
    .filter((notice) => notice.kind === "record")
    .filter((notice) => notice.path.startsWith(root));
const programsNotice = (pid: number) =>
  cleanupList
    .notices()
    .find(
      (notice) =>
        notice.kind === "programs" &&
        notice.programs.some((program) => program.pid === pid)
    );
const recheck = () =>
  folders.step("RECOVERY_RUN", () => cleanupList.recheck(), {
    cap: reportAfter(recoveryMs),
  });
const remove = (file: string) =>
  folders.step("RECOVERY_IO", () => removeFolder(file, { clock: realClock }));
const leaves = (pid: number, name?: string) =>
  new TreeStopFailure("TREE_LEFT", "a program did not end", {
    leftReason: "TREE_NOT_ENDED",
    programs: {
      group: 0,
      outside: 20,
      listed: [{ place: "outside", pid, ...(name !== undefined && { name }) }],
    },
    unchecked: 0,
  });

describe("what recovery could not settle", () => {
  it.each<
    [string, "invalid" | "inaccessible", (file: string) => Promise<unknown>]
  >([
    ["is broken", "invalid", (file) => write(file, "{")],
    ["cannot be read", "inaccessible", (file) => makeDir(file)],
  ])(
    "is told of when a record %s, until the record is gone",
    async (_what, problem, leave) => {
      quietWarnings();
      const { root, directory } = await records();
      const file = path.join(directory, "123.json");
      await leave(file);
      await recover(root);
      const told = recordNotices(root);
      expect(told).toEqual([
        { id: expect.any(String), kind: "record", path: file, problem },
      ]);
      expect((await recheck()).unconfirmed).not.toContain(
        only(told, "the notice of the record").id
      );
      expect(recordNotices(root)).toEqual(told);
      await remove(file);
      await recheck();
      expect(recordNotices(root)).toEqual([]);
    }
  );

  it.each([
    ["the provider folder", ["providers"], ["codex", "processes"]],
    ["a connection's record folder", ["providers", "codex", "processes"], []],
  ])(
    "is told of when %s cannot be listed, until its records were looked at",
    async (_what, place, inside) => {
      quietWarnings();
      const root = await folders.within(
        folders.make("babojubot-recovery-"),
        "RECOVERY_FOLDER"
      );
      const unread = path.join(root, ...place);
      await makeDir(path.dirname(unread));
      await write(unread, "");
      await recover(root);
      expect(recordNotices(root)).toEqual([
        {
          id: expect.any(String),
          kind: "record",
          path: unread,
          problem: "inaccessible",
        },
      ]);
      await remove(unread);
      const directory = path.join(unread, ...inside);
      await makeDir(directory);
      const ended = await writeEndedRecord(directory);
      const broken = path.join(directory, "123.json");
      await write(broken, "{");
      lease.requests = [];
      await recheck();
      expect(askedLeases()).toEqual(askedOf(ended));
      expect(recordNotices(root)).toEqual([
        {
          id: expect.any(String),
          kind: "record",
          path: broken,
          problem: "invalid",
        },
      ]);
      expect(await list(directory)).toEqual(["123.json"]);
    }
  );

  // 다시 확인은 표식을 가진 프로그램을 끈다. 도는 실행의 기록을 지난 실행의 것으로 읽으면 그 실행을 끈다.
  it("never takes the record of a run this server started for one of an earlier run", async () => {
    quietWarnings();
    const { root, directory } = await records();
    const value = crypto.randomUUID();
    const running = await marked(value);
    const { pid } = running;
    const file = path.join(directory, `${value}.json`);
    await write(file, "{");
    const other = path.join(root, "providers/codex/processes");
    await makeDir(path.dirname(other));
    await write(other, "");
    await recover(root);
    expect(recordNotices(root)).toHaveLength(2);
    await remove(other);
    const run = {
      pid,
      lease: value,
      start: testStart(),
      boot: supervisorBoot(),
    };
    runRecord(path.join(root, "providers/claude"), [], realClock).save(run);
    // 실행기가 시작 시각을 읽지 못했다.
    runRecord(path.join(root, "providers/codex"), [], realClock).save({
      ...run,
      start: undefined,
    });
    await recheck();
    expect(recordNotices(root)).toEqual([]);
    expect(lease.requests).toEqual([]);
    await running.answers();
    for (const folder of [directory, other])
      expect(await list(folder)).toEqual([`${value}.json`]);
  });

  it("is told of as programs until their end is confirmed, and then the record goes", async () => {
    quietWarnings();
    const { root, directory } = await records();
    const pid = await finishedPid();
    const marker = crypto.randomUUID();
    await recordFor(directory, pid, marker);
    const fails = {
      lease: marker,
      failedAt: [] as string[],
      failure: undefined as TreeStopFailure | undefined,
    };
    lease.fails = fails;
    await recover(root);
    expect(programsNotice(process.pid)).toBeUndefined();

    fails.failure = leaves(process.pid, "node");
    await recheck();
    const told = present(
      programsNotice(process.pid),
      "the notice of the program that is left"
    );
    expect(told).toEqual({
      id: expect.any(String),
      kind: "programs",
      total: 20,
      programs: [{ pid: process.pid, name: "node" }],
    });

    fails.failure = undefined;
    expect((await recheck()).unconfirmed).toContain(told.id);
    expect(programsNotice(process.pid)).toEqual(told);
    expect(await list(directory)).toEqual([`${marker}.json`]);

    lease.fails = undefined;
    await recheck();
    expect(programsNotice(process.pid)).toBeUndefined();
    expect(await list(directory)).toEqual([]);
  });

  /** 끄기가 거절된 실행이다. 도는 실행으로는 만들 수 없다. */
  const leftRun = async (
    { pid, lease: value }: { pid: number; lease: string },
    failure: TreeStopFailure
  ) =>
    present(
      await unconfirmedEnd({
        pid,
        lease: value,
        supervisorStart: Promise.resolve(testStart()),
        stop: () => Promise.reject(failure),
      }),
      "the unconfirmed end of the run"
    );

  /** 트리 말고는 모두 끝난 실행. */
  const recorded = (home: string) => ({ home, restEnded: () => true });

  it("is one notice for a run this server left, and only that run's record goes with it", async () => {
    quietWarnings();
    const { root, directory } = await records();
    const home = path.join(root, "providers/claude");
    const programs = [
      await marked(crypto.randomUUID()),
      await marked(crypto.randomUUID()),
    ];
    const runs = programs.map(({ pid }) => ({
      pid,
      lease: crypto.randomUUID(),
      start: testStart(),
      boot: supervisorBoot(),
    }));
    for (const run of runs) {
      runRecord(home, [], realClock).save(run);
      acceptLeftRun(
        await leftRun(run, leaves(run.pid)),
        realClock,
        recorded(home)
      );
      acceptLeftRun(
        await leftRun(run, leaves(run.pid)),
        realClock,
        recorded(home)
      );
    }
    const mine = () =>
      cleanupList
        .notices()
        .filter(
          (notice) =>
            notice.kind === "programs" &&
            notice.programs.some(({ pid }) => runs.some((r) => r.pid === pid))
        );
    expect(mine()).toHaveLength(2);
    // 둘째 실행의 번호가 다시 주어져 도는 실행이 그 번호로 적었다.
    const reused = {
      ...present(runs[1], "the second run"),
      lease: crypto.randomUUID(),
    };
    runRecord(home, [], realClock).save(reused);
    await recheck();
    expect(mine()).toEqual([]);
    expect(askedLeases()).toEqual(runs.map((run) => run.lease));
    expect(await list(directory)).toEqual([`${reused.lease}.json`]);
  });

  // 실행은 출력·컨테이너·프레임까지 끝나야 기록을 지운다. 트리의 끝은 그 가운데 하나다.
  it("keeps the record and the folder of a run this server left while the rest of its end was not seen", async () => {
    const { root, directory } = await records();
    const home = path.join(root, "providers/claude");
    const folder = makeFolder({
      home,
      parent: root,
      name: "babojubot-attempt",
      container: false,
      clock: realClock,
    });
    const run = {
      pid: await finishedPid(),
      lease: crypto.randomUUID(),
      start: testStart(),
      boot: supervisorBoot(),
    };
    runRecord(home, [folder], realClock).save(run);
    folder.abandon();
    const left = await leftRun(run, leaves(process.pid));
    let restEnded = false;
    acceptLeftRun(left, realClock, { home, restEnded: () => restEnded });
    await recheck();
    expect(programsNotice(process.pid)).toBeUndefined();
    expect((await list(directory)).sort()).toEqual(
      [`${run.lease}.json`, `${folder.record}.folder`].sort()
    );
    expect(entryState(folder.path)).toBe("present");

    // 같은 실행이 나머지까지 끝난 뒤에는 기록과 폴더가 함께 없어진다.
    restEnded = true;
    acceptLeftRun(left, realClock, { home, restEnded: () => restEnded });
    await recheck();
    expect(await list(directory)).toEqual([]);
    expect(entryState(folder.path)).toBe("absent");
  });

  it("is not told of when nothing is known to be this product's", async () => {
    const before = cleanupList.notices();
    acceptLeftRun(
      await leftRun(
        { pid: process.pid, lease: crypto.randomUUID() },
        uncheckedLeft()
      ),
      realClock
    );
    expect(cleanupList.notices()).toEqual(before);
  });

  // 확인할 수 없는 프로그램은 늘 있을 수 있어, 우리 것으로 확인된 것이 없으면 사람이 할 일이 없다.
  it.each<[string, boolean]>([
    ["an earlier run", false],
    ["a run this server started", true],
  ])(
    "is no longer told of once only programs not known to be this product's stay, and is still checked: %s",
    async (_whose, startedHere) => {
      const warned = quietWarnings();
      const { root, directory } = await records();
      const run = { pid: await finishedPid(), lease: crypto.randomUUID() };
      const fails = {
        lease: run.lease,
        failedAt: [] as string[],
        failure: leaves(process.pid),
      };
      lease.fails = fails;
      await recordFor(directory, run.pid, run.lease);
      if (startedHere)
        acceptLeftRun(
          await leftRun(run, fails.failure),
          realClock,
          recorded(path.join(root, "providers/claude"))
        );
      else await recover(root);
      const told = present(
        programsNotice(process.pid),
        "the notice of the program that is left"
      );

      fails.failure = uncheckedLeft();
      const before = warned.seen().length;
      expect((await recheck()).unconfirmed).not.toContain(told.id);
      expect(programsNotice(process.pid)).toBeUndefined();
      expect(warned.seen().slice(before)).toEqual([
        {
          event: "recovery.only-unknown-left",
          fields: {
            problem: {
              code: "TREE_LEFT",
              leftReason: "UNCHECKED",
              unchecked: 1,
            },
          },
          cause: "TREE_LEFT",
        },
      ]);
      expect(await list(directory)).toEqual([`${run.lease}.json`]);

      lease.fails = undefined;
      await recheck();
      expect(await list(directory)).toEqual([]);
    }
  );

  // 실행기가 준비되지 않은 채 시작했으면 부팅도 모른다. 준비된 뒤의 다시 확인은 그 기록이 다른 부팅의 것임을 안다.
  it(
    "is judged from its record again, with the boot learned since",
    needs("posix-tree-cleanup"),
    async () => {
      quietWarnings();
      const { root, directory } = await records();
      const value = await writeEndedRecord(directory);
      lease.bootUntold = true;
      lease.fails = { lease: value, failedAt: [] };
      await recover(root);
      expect(lease.fails.failedAt).toEqual([value]);
      expect(await list(directory)).toEqual([`${value}.json`]);
      lease.bootUntold = false;
      await recheck();
      expect(lease.fails.failedAt).toEqual([value]);
      expect(await list(directory)).toEqual([]);
    }
  );
});

it("cleans what several records left side by side", async () => {
  const { root, directory } = await records();
  const names = [await finishedPid(), await finishedPid()];
  for (const pid of names) await recordFor(directory, pid, crypto.randomUUID());
  const both = folders.gate();
  lease.arrived = async (count) => {
    if (count === names.length) both.open();
    await both.wait(neverAborted);
  };
  await recover(root);
  expect(await list(directory)).toEqual([]);
});

it(
  "reads a record of an earlier version, which its number names and which holds fields not used now",
  needs("posix-tree-cleanup"),
  async () => {
    const { root, directory } = await records();
    const finished = await finishedPid();
    const value = crypto.randomUUID();
    await writeJson(path.join(directory, `${finished}.json`), {
      pid: finished,
      start: testStart(),
      group: finished,
      state: "S",
      boot: supervisorBoot(),
      lease: value,
    });
    await recover(root);
    expect(lease.stopped).toEqual([value]);
    expect(await list(directory)).toEqual([]);
  }
);

it("stays quiet when there is no provider record folder", async () => {
  const warn = watchDiagnostics(folders, "warn");
  const root = await folders.within(
    folders.make("babojubot-recovery-"),
    "RECOVERY_FOLDER"
  );

  await recover(root);

  expect(warn.seen()).toEqual([]);
});

it("warns with the failure code and goes on when the provider record folder cannot be listed", async () => {
  const warn = watchDiagnostics(folders, "warn");
  const root = await folders.within(
    folders.make("babojubot-recovery-"),
    "RECOVERY_FOLDER"
  );
  // 목록을 읽을 수 없는 자리: 폴더 자리에 파일이 있다(ENOTDIR). 없음과 다른 오류다.
  await write(path.join(root, "providers"), "");

  await recover(root);

  expect(warn.seen()).toEqual([
    { event: "recovery.records-unlisted", cause: "ENOTDIR" },
  ]);
});

it("warns with the failure code and goes on when one connection's record folder cannot be listed", async () => {
  const warn = watchDiagnostics(folders, "warn");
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
      boot: anotherBoot,
      lease: "x",
    });
  }

  await recover(root);

  expect(warn.seen()).toEqual([
    {
      event: "recovery.provider-records-unread",
      fields: { provider: "codex" },
      cause: "ENOTDIR",
    },
  ]);
  for (const directory of others) expect(await list(directory)).toEqual([]);
});

// 복구와 같은 자리·같은 판정으로 남은 기록의 번호만 돌려주되, 복구와 달리 읽지 못한 것을 넘기지 않고 던진다.
// 부르는 쪽(chaos 장면 정리 등)은 "기록 없음"을 끝난 증거로 쓰므로, 빈 목록으로 접으면 확인하지 못한 것을 끝난 것으로 센다.
it("lists the supervisor numbers of the process records of every connection", async () => {
  const root = await folders.within(
    folders.make("babojubot-records-"),
    "RECOVERY_FOLDER"
  );
  const recordsOf = (connection: string) =>
    path.join(root, "providers", connection, "processes");
  await makeDir(recordsOf("codex"));
  await makeDir(recordsOf("opencode"));
  // 연결 폴더만 있고 기록 폴더가 없는 연결은 기록이 없다.
  await makeDir(path.join(root, "providers", "claude"));
  await recordFor(recordsOf("codex"), 123, "one");
  // 앞 판의 기록은 번호가 이름이다.
  await writeJson(path.join(recordsOf("opencode"), "456.json"), { pid: 456 });
  // 쓰다 만 임시 파일은 기록이 아니다.
  await write(path.join(recordsOf("codex"), "one.json.tmp"), "{}");

  expect(
    await folders.step("RECOVERY_LIST", async () => runsLeft(root))
  ).toEqual({ state: "left", pids: [123, 456], folders: 0 });
});

it("does not call the runs clear while a process record cannot be read", async () => {
  const { root, directory } = await records();
  await write(path.join(directory, "one.json"), "{");
  expect(
    await folders.step("RECOVERY_LIST", async () => runsLeft(root))
  ).toMatchObject({
    state: "unconfirmed",
    cause: { code: "RECORD_UNREADABLE" },
  });
});

it("calls the runs clear when the data folder has no provider folder", async () => {
  const root = await folders.within(
    folders.make("babojubot-records-"),
    "RECOVERY_FOLDER"
  );

  expect(
    await folders.step("RECOVERY_LIST", async () => runsLeft(root))
  ).toEqual({ state: "clear" });
});

it.each([
  ["the provider folder", ["providers"]],
  ["a connection's record folder", ["providers", "codex", "processes"]],
])(
  "does not call the runs clear when %s cannot be listed",
  async (_what, place) => {
    const root = await folders.within(
      folders.make("babojubot-records-"),
      "RECOVERY_FOLDER"
    );
    await makeDir(path.join(root, ...place.slice(0, -1)));
    // 목록을 읽을 수 없는 자리: 폴더 자리에 파일이 있다(ENOTDIR). 없음과 다른 오류다.
    await write(path.join(root, ...place), "");

    expect(
      await folders.step("RECOVERY_LIST", async () => runsLeft(root))
    ).toMatchObject({
      state: "unconfirmed",
      cause: { code: "ENOTDIR", path: path.join(root, ...place) },
    });
  }
);
