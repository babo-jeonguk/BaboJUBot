import { ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { chmod, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { launchTree, prepareSupervisor, runTree } from "./launch.ts";
import {
  acquireLifelines,
  lifelineWaitMs,
  type LifelineWatch,
} from "./lifeline-support.ts";
import { supervisorProtocol } from "./supervisor.ts";
import {
  acquireRun,
  childCommandMs,
  folderMakeMs,
  lifelineHolder,
} from "./test-cleanup.ts";
import { testFolders } from "./test-folders.ts";
import {
  outerMarginMs,
  preparingProcessMs,
  treeRunEndMs,
  treeStopMs,
} from "./tree-limits-support.ts";
import { reportedPid, within } from "./test-support.ts";

// 공용 실행(#262): 띄운 트리를 stop()이 모두 끄고 확인한다. 실제 프로세스로 보고, 남았는지는 번호가 아니라 각 프로세스가 쥔 연결로
// 본다(#259). 세 OS 모두 실행 시도마다 감독 실행기로 띄우고(#268), 시험 파일마다 준비한다(launcher-setup-support.ts).
const windows = process.platform === "win32";
const launchModule = JSON.stringify(
  pathToFileURL(path.join(import.meta.dirname, "launch.ts")).href
);
// 연결 감시(lifelines)는 파일의 모든 시험이 함께 쓴다(닫기만 하는 자원이라 지우는 폴더가 없다). 트리는 시험마다 끈다.
const folders = testFolders(afterAll);
/** runTree 시험이 실행에 주는 상한 가운데 가장 긴 것. */
const treeRunLimitMs = 10_000;
/** runTree 하나가 돌려주기까지의 상한: 실행의 상한과 그 뒤 트리 끄기·출력 닫힘의 상한 합(`treeRunEndMs`). */
const treeRunMs = treeRunLimitMs + treeRunEndMs;
/**
 * 시험마다 띄운 트리와 실행의 소유자. 놓기(트리 끄기)와 진행 중인 실행의 확인은 제품 단계 상한의 합(`treeStopMs`, 실행은
 * `treeRunEndMs`)보다 긴 기한을 받는다: 짧으면 제대로 끝날 끄기를 정리가 먼저 시한으로 실패시키고 제품이 낸 원인은 늦은 실패로만
 * 남는다(획득마다의 놓기 기한은 #270 PR 5b). runTree 시험의 본문은 실행을 `treeRunMs`로 기다리므로, 진행 중인 실행의 끝 확인도 그
 * 값을 덮는다(소유자는 끝 확인 시한보다 긴 본문 기다림을 받지 않는다).
 */
const each = testFolders(afterEach, {
  stopTimeoutMs: Math.max(treeRunEndMs + outerMarginMs, treeRunMs),
});
/** 본문에서 트리를 끄는 시험의 러너 시한: 본문의 기다림 하나 가운데 가장 긴 트리 끄기(`treeStopMs`)보다 길다. */
const treeStopTestMs = treeStopMs + outerMarginMs;
/** 실행기를 준비하는 프로세스를 따로 띄우는 시험(`separately`)의 상한과 그 시험의 러너 시한. 동기 호출의 상한이 그 시험의 기다림이다. */
const separatelyMs = preparingProcessMs + outerMarginMs;
const separatelyTestMs = separatelyMs + outerMarginMs;
/**
 * 표식 시험의 러너 시한: 대표의 연결 기다림(`lifelineWaitMs`)과 프로세스 둘의 표식 읽기(macOS는 `ps` 한 번씩, `childCommandMs`), 여유.
 */
const markerTestMs = lifelineWaitMs + 2 * childCommandMs + outerMarginMs;
let lifelines: LifelineWatch;
let dataDir = "";

beforeAll(async () => {
  lifelines = await acquireLifelines(folders);
}, 180_000);
// 시험 스크립트 폴더는 시험마다 그 시험의 트리 소유자가 만든다. 트리를 끈 것을 확인한 뒤에만 지운다.
beforeEach(async () => {
  dataDir = await each.within(
    each.make("babojubot-launch-"),
    folderMakeMs,
    "the launch script folder was not made"
  );
});

const keep = "setInterval(() => {}, 1000);";
const ignoreTerm = 'process.on("SIGTERM", () => {});';
/** 자식 하나를 띄우는 코드. 자식은 연결 `name`을 쥐고 돈다. */
const child = (name: string, options: string, body = "") =>
  `process.getBuiltinModule("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`${lifelines.hold(name)} ${body} ${keep}`)}], ${options});`;
/**
 * 프로세스가 실행 시도 `lease`의 표식(`BABOJUBOT_PROCESS_LEASE[_n]=<lease>`)을 환경에 지니는가. Linux는 `/proc`의 환경 항목(NUL
 * 구분)을 본다. macOS는 `ps -E`의 한 줄(실행 인자 뒤에 환경이 공백으로 이어 붙는다)뿐이라 항목의 경계를 알 수 없으므로, 공백이 없는
 * 표식(이름과 UUID) 하나가 공백 사이에 통째로 있는지만 본다. 그 줄을 항목 목록으로 나누어 돌려주지 않는다(#288 외부 리뷰 3회차
 * STD-4 같은 모양: OS마다 모양이 다른 값을 공백으로 나누지 않는다).
 */
function carriesLease(pid: number, lease: string): boolean {
  const mark = new RegExp(`^BABOJUBOT_PROCESS_LEASE(_\\d+)?=${lease}$`);
  if (process.platform === "linux")
    return readFileSync(`/proc/${pid}/environ`, "latin1")
      .split("\0")
      .some((entry) => mark.test(entry));
  const listing = spawnSync(
    "ps",
    ["-E", "-ww", "-o", "command=", "-p", String(pid)],
    { encoding: "utf8", timeout: childCommandMs, killSignal: "SIGKILL" }
  );
  if (listing.status !== 0)
    throw new Error(`ps could not read process ${pid}: ${listing.stderr}`);
  return new RegExp(
    `(^|\\s)BABOJUBOT_PROCESS_LEASE(_\\d+)?=${lease}(\\s|$)`
  ).test(listing.stdout);
}
let count = 0;
/** 시험마다 겹치지 않는 연결 이름. */
const unique = (label: string) => `${label}-${++count}`;

/** 이 시험이 띄우는 트리. 등록한 뒤 띄우고, 시험마다 소유자가 끈다. */
function ownedTree(options: Parameters<typeof launchTree>[0]) {
  return each.acquire(
    () => launchTree(options),
    (tree, deadline) => deadline.within(tree.stop(), "the tree to stop"),
    "a launched tree"
  );
}

function launch(script: string) {
  return ownedTree({
    command: [process.execPath, "-e", script],
    args: [],
    cwd: process.cwd(),
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    stdio: ["ignore", "ignore", "ignore"],
  });
}

describe("launchTree", () => {
  it(
    "stops the leader and a child that ignores SIGTERM",
    async () => {
      const leader = unique("leader");
      const stubborn = unique("stubborn");
      const tree = launch(
        `${lifelines.hold(leader)} ${child(stubborn, '{ stdio: "ignore" }', ignoreTerm)} ${keep}`
      );
      expect(
        await within(tree.started, 30_000, "the tree did not report its start")
      ).toEqual({ kind: "running" });
      await lifelines.connected(leader);
      await lifelines.connected(stubborn);
      await tree.stop();
      await lifelines.closed(leader);
      await lifelines.closed(stubborn);
    },
    treeStopTestMs
  );

  it(
    "stops a child that left for a new session",
    async () => {
      const leader = unique("leader");
      const moved = unique("moved");
      const tree = launch(
        `${lifelines.hold(leader)} ${child(moved, '{ stdio: "ignore", detached: true }', ignoreTerm)} ${keep}`
      );
      await lifelines.connected(moved);
      await tree.stop();
      await lifelines.closed(leader);
      await lifelines.closed(moved);
    },
    treeStopTestMs
  );

  // 대표가 먼저 끝나도 그 자손은 stop()까지 돈다(모든 시스템이 같다). Windows에서 대표가 끝나며 남긴 자손도 stop()이 끈다.
  // Windows의 Node.js는 detached가 아닌 자식을 자기가 끝날 때 함께 끄므로, 대표보다 오래 남는 자식은 detached로 만든다.
  it(
    "keeps what a leader left until stop, then stops it",
    async () => {
      const left = unique("left");
      const tree = launch(
        `${child(left, '{ stdio: "ignore", detached: true }')} setTimeout(() => process.exit(3), 200);`
      );
      await lifelines.connected(left);
      expect(
        await within(tree.exited, 10_000, "the leader did not exit by itself")
      ).toMatchObject({ code: 3 });
      expect(lifelines.open(left)).toBe(true);
      await tree.stop();
      await lifelines.closed(left);
    },
    treeStopTestMs
  );

  it(
    "ends only the leader on killLeader, and the rest on stop",
    async () => {
      const leader = unique("leader");
      const left = unique("left");
      const tree = launch(
        `${lifelines.hold(leader)} ${child(left, '{ stdio: "ignore", detached: true }')} ${keep}`
      );
      await lifelines.connected(leader);
      await lifelines.connected(left);
      tree.killLeader();
      await within(tree.exited, 10_000, "the killed leader did not exit");
      await lifelines.closed(leader);
      expect(lifelines.open(left)).toBe(true);
      await tree.stop();
      await lifelines.closed(left);
    },
    treeStopTestMs
  );

  it(
    "leaves other trees running",
    async () => {
      const ours = unique("ours");
      const theirs = unique("theirs");
      const tree = launch(
        `${child(ours, '{ stdio: "ignore", detached: true }')} ${keep}`
      );
      const other = launch(
        `${child(theirs, '{ stdio: "ignore", detached: true }')} ${keep}`
      );
      await lifelines.connected(ours);
      await lifelines.connected(theirs);
      await tree.stop();
      await lifelines.closed(ours);
      expect(lifelines.open(theirs)).toBe(true);
      await other.stop();
      await lifelines.closed(theirs);
    },
    treeStopTestMs
  );

  // 트리 안에서 다시 띄운 트리(작업자가 돌리는 시험 등)가 새 세션·새 묶음으로 나가도, 바깥 트리의 stop()이 닿는다.
  it(
    "stops a tree started inside it",
    async () => {
      const inner = unique("inner");
      const script = path.join(dataDir, `${inner}.mjs`);
      await writeFile(
        script,
        `import { launchTree, prepareSupervisor } from ${launchModule};
       const supervisor = await prepareSupervisor();
       if (!supervisor.ok) throw new Error(supervisor.reason);
       launchTree({
         command: [process.execPath, "-e", ${JSON.stringify(`${lifelines.hold(inner)} ${keep}`)}],
         args: [],
         cwd: process.cwd(),
         env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
         stdio: ["ignore", "ignore", "ignore"],
       });
       setInterval(() => {}, 1000);`
      );
      const tree = ownedTree({
        command: [process.execPath, script],
        args: [],
        cwd: process.cwd(),
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        stdio: ["ignore", "ignore", "ignore"],
      });
      await lifelines.connected(inner, 30_000);
      await tree.stop();
      await lifelines.closed(inner);
    },
    treeStopTestMs
  );

  it("reports a program that cannot start, and stops at once", async () => {
    const tree = ownedTree({
      command: [path.join(dataDir, "no-such-program")],
      args: [],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "ignore", "ignore"],
    });
    // 시작 오류는 Node.js의 spawn과 같은 이름(ENOENT)으로 남는다. 실행기가 띄우지 못한 프로그램도 마찬가지다.
    expect(
      await within(tree.started, 30_000, "the tree did not report its start")
    ).toMatchObject({
      kind: "failed",
      error: expect.objectContaining({ code: "ENOENT" }),
    });
    await tree.stop();
  });

  // 서버가 강제로 끝나면 제어 통로가 끊기고, 감독 실행기가 자기 트리(대표와 같은 그룹의 자손, Windows는 묶음 전체)를 끄고 끝을
  // 확인한다(#268). 다음 시작의 복구에 맡기지 않는다. Linux는 그룹 밖으로 나간 고아도, 두 OS 모두 표식을 가진 프로그램도 실행기가
  // 끈다(아래 시험).
  // 서버는 이 시험이 띄운 트리의 대표이고, killLeader로 서버만 강제로 끝낸다.
  it(
    "stops the tree when the process that launched it is killed",
    async () => {
      const leader = unique("leader");
      const stubborn = unique("stubborn");
      const script = path.join(dataDir, `${leader}.mjs`);
      await writeFile(
        script,
        `import { launchTree, prepareSupervisor } from ${launchModule};
       const supervisor = await prepareSupervisor();
       if (!supervisor.ok) throw new Error(supervisor.reason);
       launchTree({
         command: [process.execPath, "-e", ${JSON.stringify(`${lifelines.hold(leader)} ${child(stubborn, '{ stdio: "ignore" }', ignoreTerm)} ${ignoreTerm} ${keep}`)}],
         args: [],
         cwd: process.cwd(),
         env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
         stdio: ["ignore", "ignore", "ignore"],
       });
       setInterval(() => {}, 1000);`
      );
      const server = ownedTree({
        command: [process.execPath, script],
        args: [],
        cwd: process.cwd(),
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        stdio: ["ignore", "ignore", 2],
      });
      await lifelines.connected(leader, 30_000);
      await lifelines.connected(stubborn);
      server.killLeader();
      await within(server.exited, 10_000, "the killed leader did not exit");
      await lifelines.closed(leader);
      await lifelines.closed(stubborn);
    },
    treeStopTestMs
  );

  // #268 PR 2: 서버가 죽으면 서버 쪽 정리는 돌지 못한다. 트리 밖(다른 subreaper 아래, systemd-run 등)으로 나가 이 실행 시도의
  // 표식만 지닌 프로그램도 감독 실행기가 표식으로 찾아 끈다. 시험은 대표가 알린 자기 표식을 지닌 프로그램을 트리 밖에 띄운다.
  it.skipIf(windows)(
    "stops what carries the run's marker outside the tree when the process that launched it is killed",
    async () => {
      const leader = unique("leader");
      const outside = unique("outside");
      const markerFile = path.join(dataDir, `${leader}.marker`);
      const script = path.join(dataDir, `${leader}.mjs`);
      // 대표의 표식 가운데 번호가 가장 큰 것이 이 실행 시도의 것이다(앞 번호는 바깥 트리, 여기서는 서버를 띄운 트리의 것).
      const writeOwnMarker = `{ const marks = Object.entries(process.env).filter(([name]) => /^BABOJUBOT_PROCESS_LEASE(_\\d+)?$/.test(name)).sort(([a], [b]) => Number(a.split("_").at(-1)) - Number(b.split("_").at(-1)) || a.length - b.length); process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(markerFile)}, marks.at(-1)[1]); }`;
      await writeFile(
        script,
        `import { launchTree, prepareSupervisor } from ${launchModule};
         const supervisor = await prepareSupervisor();
         if (!supervisor.ok) throw new Error(supervisor.reason);
         launchTree({
           command: [process.execPath, "-e", ${JSON.stringify(`${writeOwnMarker} ${lifelines.hold(leader)} ${keep}`)}],
           args: [],
           cwd: process.cwd(),
           env: { PATH: process.env.PATH },
           stdio: ["ignore", "ignore", "ignore"],
         });
         setInterval(() => {}, 1000);`
      );
      const server = ownedTree({
        command: [process.execPath, script],
        args: [],
        cwd: process.cwd(),
        env: { PATH: process.env.PATH },
        stdio: ["ignore", "ignore", 2],
      });
      await lifelines.connected(leader, 30_000);
      const marker = await readFile(markerFile, "utf8");
      each.ownChild(() =>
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
      await within(server.exited, 10_000, "the killed leader did not exit");
      await lifelines.closed(leader);
      await lifelines.closed(outside, 30_000);
    },
    treeStopTestMs
  );

  // 감독 실행기는 트리의 관리자다. 실행 시도의 표식은 실행기가 띄우는 프로그램에만 주고 실행기 자신은 지니지 않는다. 그래야 표식
  // 정리가 트리를 끄는 중인 실행기에 신호를 보내지 않는다(#274 외부 리뷰 1회차 STD-1/SPEC-1). Windows는 표식 정리가 없다.
  it.skipIf(windows)(
    "keeps the run's marker off its supervisor",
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
            await readFile(pidFile, "utf8"),
            `the pid file of ${leader}`
          )
        )
      ).toBe(true);
      expect(marked(tree.pid!)).toBe(false);
    },
    markerTestMs
  );

  // 프로그램이 끝나면 그 출력은 감독 실행기가 살아 있는 동안에도 닫힌다. 실행기는 물려준 표준 입력·출력·오류의 자기 사본을 쥐지 않고,
  // 프로그램에는 표준 핸들만 물려준다(#263에서 Windows 출력이 실행기가 끝날 때까지 닫히지 않던 경우). 닫힘을 시간으로 기다리지 않는다.
  it(
    "closes the output when the program ends, while its supervisor still runs",
    async () => {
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
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      tree.stdout!.on("data", (chunk: Buffer) => out.push(chunk));
      tree.stderr!.on("data", (chunk: Buffer) => err.push(chunk));
      await Promise.all([
        within(
          once(tree.stdout!, "close"),
          10_000,
          "the program's stdout did not close"
        ),
        within(
          once(tree.stderr!, "close"),
          10_000,
          "the program's stderr did not close"
        ),
      ]);
      expect(Buffer.concat(out).toString()).toBe("tail");
      expect(Buffer.concat(err).toString()).toBe("err");
      expect(
        await within(tree.exited, 10_000, "the leader did not exit by itself")
      ).toMatchObject({ code: 0 });
      await tree.stop();
    },
    treeStopTestMs
  );
});

/**
 * 이 시험 프로세스와 따로 돈 Node.js 프로그램(모듈)의 표준 출력 줄. 감독 실행기 준비는 프로세스 전체의 상태라, 준비하지 않았거나 다른
 * 실행기를 준비한 프로세스는 따로 띄워 본다.
 */
function separately(module: string, env: NodeJS.ProcessEnv = process.env) {
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", module],
    { encoding: "utf8", timeout: separatelyMs, env }
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim().split("\n");
}
const tryLaunch = `try {
  launchTree({ command: [process.execPath, "-e", ""], args: [], cwd: process.cwd(), env: {}, stdio: "pipe" });
  console.log("started");
} catch (error) {
  console.log(error.name + ": " + error.message);
}`;

describe("launchTree without a supervisor", () => {
  // 감독 실행기를 준비하지 않은 프로세스에서는 실행기 없이 띄우지 않고 이유와 함께 거절한다(작업자 실행기의 쓰임). Node.js가 직접
  // 띄우는 길은 없다(#268).
  it(
    "refuses to start when no supervisor was prepared",
    () => {
      expect(
        separately(`import { launchTree } from ${launchModule};
        ${tryLaunch}`)
      ).toEqual([
        "TreeLaunchRefused: 감독 실행기를 준비하지 못해 프로그램을 시작하지 않았습니다. 이유: the supervisor was not prepared in this process (prepareSupervisor)",
      ]);
    },
    separatelyTestMs
  );

  // 실행기 파일이 없으면(빌드하지 않음, 설치에서 빠짐) 준비는 던지지 않고 그 이유를 돌려주며, 실행은 그 이유로 거절한다.
  it(
    "names a supervisor program that is not there, and refuses with that reason",
    () => {
      const missing = path.join(dataDir, "no-such-supervisor");
      const [prepared, launched] = separately(
        `import { launchTree, prepareSupervisor } from ${launchModule};
       console.log(JSON.stringify(await prepareSupervisor({ file: ${JSON.stringify(missing)} })));
       ${tryLaunch}`
      );
      expect(JSON.parse(prepared!)).toEqual({
        ok: false,
        reason: expect.stringContaining(
          `the supervisor program was not found at ${missing}`
        ),
      });
      expect(launched).toMatch(
        /^TreeLaunchRefused: 감독 실행기를 준비하지 못해 프로그램을 시작하지 않았습니다\. 이유: the supervisor program was not found at /
      );
    },
    separatelyTestMs
  );

  /**
   * 가짜 실행기가 제어 통로에 쓰는 셸 명령. 약속 판 3부터는 메시지 하나가 netstring 하나다(`[길이]:[내용],`), 그 전에는 한 줄이다.
   */
  const say = (text: string) =>
    supervisorProtocol >= 3
      ? `printf '%s' '${Buffer.byteLength(text)}:${text},' >&3`
      : `echo "${text}" >&3`;
  /** 셸 스크립트로 만든 가짜 실행기. 넷째 핸들(제어 통로)에 쓰고 읽는다. */
  async function fakeSupervisor(name: string, body: string) {
    const file = path.join(dataDir, name);
    await writeFile(file, `#!/bin/sh\n${body}`);
    await chmod(file, 0o755);
    return file;
  }
  /**
   * 셸 가짜 실행기가 띄우는 Node 보유 프로그램의 셸 명령(#288 parent 점검: 번호 신원). 그 프로그램은 자기 번호를 파일에 남긴 뒤 연결을
   * 쥐고, 물려받은 핸들(제어 통로)도 그대로 쥔다. 정리는 시험이 끝날 때 그 연결이 열려 있음을 본 직후에만 그 번호로 끄고, 끝은 연결의
   * 닫힘으로 본다. `sleep`처럼 번호만 남기면 그 번호가 아직 그 프로그램인지 볼 수단이 없다.
   */
  async function shellHolder(label: string) {
    const name = unique(label);
    const pidFile = path.join(dataDir, `${name}.pid`);
    const file = path.join(dataDir, `${name}.cjs`);
    const held = lifelineHolder(lifelines, name, pidFile);
    await writeFile(file, `${held.code} ${keep}`);
    // 시험이 `spawnSync`로 막혀 있는 동안 온 연결은 그 뒤에야 처리된다. 정리는 먼저 연결을 기다린다(`lifelineHolder`).
    each.own((deadline) => held.end(deadline), "the shell holder");
    const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
    return `${quote(process.execPath)} ${quote(file)}`;
  }
  const tryPrepare = (file: string) =>
    separately(`import { launchTree, prepareSupervisor } from ${launchModule};
       console.log(JSON.stringify(await prepareSupervisor({ file: ${JSON.stringify(file)} })));`);

  // 준비의 시험 실행은 실제 실행과 같은 약속을 처음부터 끝까지 본다(#274 외부 리뷰 1회차 SPEC-2). 약속 판을 알리고 끝 답을
  // 흉내 내도, 프로그램을 띄웠다는 답(`ok`) 없이 프로그램의 끝을 알리는 파일은 실행기로 쓰지 않는다.
  it.skipIf(windows)(
    "refuses a file that answers like a supervisor but starts nothing",
    async () => {
      const file = await fakeSupervisor(
        "mimic-supervisor",
        `${say(`babojubot-supervisor ${supervisorProtocol} -`)}\n${say("exit 7")}\nwhile read line <&3; do case "$line" in *stop*) ${say("ended")}; exit 0;; esac; done\n`
      );
      const [prepared] = tryPrepare(file);
      expect(JSON.parse(prepared!)).toEqual({
        ok: false,
        reason: expect.stringContaining("broke the protocol"),
      });
    },
    separatelyTestMs
  );

  // 준비의 시험 실행 전체에 시한이 하나 있다(#274 외부 리뷰 1회차 STD-2). 잘못 만든 실행기가 제어 통로를 자손에게 넘기고 끝나 통로가
  // 닫히지 않아도, 준비는 시한 안에 원인과 함께 실패한다.
  it.skipIf(windows)(
    "gives up a trial at its time limit when a child keeps the control channel open",
    async () => {
      const holder = await shellHolder("channel-holder");
      const file = await fakeSupervisor(
        "leaky-supervisor",
        `${say(`babojubot-supervisor ${supervisorProtocol} -`)}\n${holder} &\nexit 0\n`
      );
      const [prepared] = tryPrepare(file);
      expect(JSON.parse(prepared!)).toEqual({
        ok: false,
        reason: expect.stringMatching(/within \d+ ms/),
      });
    },
    separatelyTestMs
  );

  // #274 외부 리뷰 2회차 STD-3: 시험 실행이 시한을 넘기면 실행기를 강제로 끝낸 뒤 그 끝까지 상한 안에서 확인한다. 끝을 확인하지
  // 못하면(여기서는 강제 종료 신호가 닿지 않게 막았다) "시한 초과"와 "끝 확인 실패"를 둘 다 알린다. 끝을 보지 않고 실패만 돌려주지 않는다.
  it.skipIf(windows)(
    "confirms the supervisor's end after the trial's time limit, and says when it cannot",
    async () => {
      // 실행기의 자식과, 끝나지 않는 실행기 자신(셸이 그 프로그램으로 바뀐다). 둘 다 연결을 쥐어 정리가 신원을 보고 끈다.
      const child = await shellHolder("stuck-supervisor-child");
      const supervisor = await shellHolder("stuck-supervisor");
      const file = await fakeSupervisor(
        "stuck-supervisor",
        `${say(`babojubot-supervisor ${supervisorProtocol} -`)}\n${child} &\nexec ${supervisor}\n`
      );
      each.own(async (deadline) => {
        vi.restoreAllMocks();
        expect(
          await deadline.within(
            prepareSupervisor(),
            "the supervisor to prepare"
          )
        ).toMatchObject({ ok: true });
      }, "restoring the child kill");
      vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(() => true);
      expect(await prepareSupervisor({ file })).toEqual({
        ok: false,
        reason: expect.stringMatching(
          /did not finish within \d+ ms.*could not be confirmed/s
        ),
      });
    },
    treeStopTestMs
  );

  // #274 외부 리뷰 2회차 SPEC-3: 물려받은 표식이 이 제품이 만든 모양이 아니면(개행 등) 제어 통로로 넘기지 않고 실행을 거절한다.
  // 그 값을 그대로 넘기면 새 실행 시도의 표식이 빠진 채 프로그램이 돌아, 표식 정리가 그 자손을 놓친다.
  it(
    "refuses to pass on an inherited marker that this product did not make",
    () => {
      const lines = separately(
        `import { launchTree, prepareSupervisor } from ${launchModule};
       const supervisor = await prepareSupervisor();
       if (!supervisor.ok) throw new Error(supervisor.reason);
       ${tryLaunch}`,
        { ...process.env, BABOJUBOT_PROCESS_LEASE: "outer\nstart" }
      );
      expect(lines.at(-1)).toMatch(/^TreeLaunchRefused: 실행 시도의 표식이 /);
    },
    separatelyTestMs
  );

  // 다른 판의 실행기(예전에 빌드한 것, 다른 판의 패키지)는 약속이 달라 쓰지 않는다. 실행기가 첫 줄로 알리는 약속 판으로 가린다.
  // 그 판만 알리는 가짜 실행기는 셸 스크립트로 만든다(Windows에는 넷째 핸들에 쓰는 셸 스크립트가 없다).
  it.skipIf(windows)(
    "refuses a supervisor that speaks another protocol",
    async () => {
      const other = path.join(dataDir, "other-supervisor");
      await writeFile(
        other,
        `#!/bin/sh\necho "babojubot-supervisor 99" >&3\nexec cat <&3 >/dev/null\n`
      );
      await chmod(other, 0o755);
      const [prepared, launched] = separately(
        `import { launchTree, prepareSupervisor } from ${launchModule};
         console.log(JSON.stringify(await prepareSupervisor({ file: ${JSON.stringify(other)} })));
         ${tryLaunch}`
      );
      expect(JSON.parse(prepared!)).toEqual({
        ok: false,
        reason: expect.stringContaining("speaks protocol 99"),
      });
      expect(launched).toMatch(/speaks protocol 99/);
    },
    separatelyTestMs
  );

  // #283 외부 리뷰 4회차 SPEC-4: 같은 판 4라도 첫 메시지에 시작 시각 칸이 없는 실행기(그 칸을 더하기 전에 빌드한 것)는 쓰지 않는다.
  // 기록이 시작 시각 없이 남지 않게, 준비에서 다시 빌드하라는 이유로 거절한다.
  it.skipIf(windows)(
    "refuses a protocol 4 supervisor whose first message has no start",
    async () => {
      const old = path.join(dataDir, "old-supervisor");
      const hello = `babojubot-supervisor ${supervisorProtocol}`;
      await writeFile(
        old,
        `#!/bin/sh\nprintf '%s' ${JSON.stringify(`${Buffer.byteLength(hello)}:${hello},`)} >&3\nexec cat <&3 >/dev/null\n`
      );
      await chmod(old, 0o755);
      const [prepared, launched] = separately(
        `import { launchTree, prepareSupervisor } from ${launchModule};
         console.log(JSON.stringify(await prepareSupervisor({ file: ${JSON.stringify(old)} })));
         ${tryLaunch}`
      );
      expect(JSON.parse(prepared!)).toEqual({
        ok: false,
        reason: expect.stringMatching(
          /does not report its start.*build it again/
        ),
      });
      expect(launched).toMatch(/does not report its start/);
    },
    separatelyTestMs
  );
});

describe("runTree", () => {
  /** 실행을 기다리는 시험의 러너 시한: 실행 하나 + 남긴 프로그램이 끝나기를 기다리는 `closed`(`lifelineWaitMs`) `closedWaits`번 + 여유. */
  const runTestMs = (closedWaits: number) =>
    treeRunMs + closedWaits * lifelineWaitMs + outerMarginMs;
  // 실행은 시험의 소유자가 얻고, 본문은 그 끝 확인이 덮는 이름 값(`treeRunMs`)으로 기다린다. 본문이 먼저 실패하면 정리가 실행을 끄고
  // 그 끝을 확인한다. runTree 자신의 계약 시험이라 `ownedTreeRun`(실패를 던지는 공용 입구) 대신 원시 입구로 날 결과(`stopped` 등)를 본다.
  const run = (script: string, limitMs = treeRunLimitMs) =>
    each.within(
      acquireRun(
        each,
        (signal) =>
          runTree({
            command: [process.execPath, "-e", script],
            args: [],
            cwd: process.cwd(),
            env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
            limitMs,
            signal,
            maxOutputBytes: 1024,
            overflow: "stop",
          }),
        "a tree run"
      ),
      treeRunMs,
      "the tree run did not end"
    );

  // 대표는 남길 자식이 연결을 쥔 것을 그 자식의 신호로 본 뒤에 끝난다(#286). 시간(200ms)으로 기다리면 느린 실행기에서 자식이 연결하기
  // 전에 트리 끄기로 끝나, 연결이 닫히는 것을 볼 수 없었다.
  it(
    "returns the output and exit code, and stops what the program left",
    async () => {
      const left = unique("left");
      const held = `${lifelines.hold(left, 'process.stdout.write("held\\n");')} ${keep}`;
      const result = await run(
        `const c = process.getBuiltinModule("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(held)}], { stdio: ["ignore", "pipe", "ignore"] }); c.stdout.once("data", () => process.stdout.write("done", () => process.exit(4)));`
      );
      expect(result).toMatchObject({ started: true, code: 4 });
      expect(result.started && result.stdout.toString()).toBe("done");
      await lifelines.closed(left);
    },
    runTestMs(1)
  );

  it(
    "stops the tree at its limit",
    async () => {
      const leader = unique("leader");
      const stubborn = unique("stubborn");
      const result = await run(
        `${lifelines.hold(leader)} ${child(stubborn, '{ stdio: "ignore", detached: true }', ignoreTerm)} ${ignoreTerm} ${keep}`,
        2_000
      );
      expect(result).toMatchObject({ started: true, stopped: "limit" });
      await lifelines.closed(leader);
      await lifelines.closed(stubborn);
    },
    runTestMs(2)
  );

  it(
    "stops the tree when the output goes over its limit",
    async () => {
      const result = await run(
        `process.stdout.write("x".repeat(4096)); ${keep}`
      );
      expect(result).toMatchObject({ started: true, stopped: "output" });
      expect(result.started && result.stdout.length).toBe(1024);
    },
    runTestMs(0)
  );
});
