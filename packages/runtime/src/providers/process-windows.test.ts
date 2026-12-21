import type net from "node:net";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import crossSpawn from "cross-spawn";
import { describe, expect, it } from "vitest";
import {
  prepareSupervisor,
  preparingProcessMs,
  TreeLaunchRefused,
} from "@babojubot/process";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "@babojubot/process/lifelines";
import {
  OutputLines,
  lineMatching,
  stageTierMs,
} from "@babojubot/process/test-support";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { runEndMs, startProcess } from "./process.ts";
import { providerOwnership } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 감독 실행기를 준비하기까지. */
    SUPERVISOR_PREPARE: Record<string, never>;
    /** 정리에서 정상 감독 실행기를 다시 준비하기까지. */
    SUPERVISOR_RESTORE: Record<string, never>;
    /** 시험 폴더를 만들기까지. */
    PROCESS_WINDOWS_FOLDER: Record<string, never>;
    /** 시험 스크립트·실행 파일을 쓰기까지. */
    PROCESS_WINDOWS_IO: Record<string, never>;
    /** 표식 파일이 남았는지 확인하기까지. */
    PROCESS_WINDOWS_MARKER: Record<string, never>;
    /** 프로그램이 남긴 자식을 알리기까지. */
    PROCESS_WINDOWS_CHILD: Record<string, never>;
    /** 기준 실행의 자식이 닫히기까지. */
    PROCESS_WINDOWS_DIRECT_CLOSE: Record<string, never>;
    /** 따로 띄운 서버가 첫 자식 frame을 알리기까지. */
    PROCESS_WINDOWS_SERVER_FRAME: Record<string, never>;
    /** 강제로 끝낸 서버가 끝나기까지. */
    PROCESS_WINDOWS_SERVER_EXIT: Record<string, never>;
  }
}

// Windows에는 프로세스 그룹이 없어, 실행 시도의 프로그램이 남긴 프로그램을 감독 실행기의 묶음(Job Object)이 끄는지를 본다.
const windows = process.platform === "win32";
const owner = testFolders({ tier: "process" });
const providers = providerOwnership(owner);
type PreparedSupervisor = Awaited<ReturnType<typeof prepareSupervisor>>;
let supervisorRestoreUnconfirmed = false;

const temp = (name: string) =>
  owner.within(owner.make(name), "PROCESS_WINDOWS_FOLDER");
const record = (frame: unknown) => frame as Record<string, unknown>;

async function prepareSupervisorForTest() {
  if (supervisorRestoreUnconfirmed)
    throw new Error(
      "the previous supervisor preparation could not be confirmed settled; refusing to prepare or launch in this worker"
    );
  const prepared = await owner.step(
    "SUPERVISOR_PREPARE",
    () => prepareSupervisor(),
    { cap: preparingProcessMs }
  );
  if (!prepared.ok) throw prepared;
  expect(prepared).toEqual({ ok: true, file: prepared.file });
  return prepared.file;
}

function expectExactSupervisor(prepared: PreparedSupervisor, file: string) {
  if (!prepared.ok) throw prepared;
  expect(prepared).toEqual({ ok: true, file });
}

/** 감독 실행기 준비를 바꾸기 전에 정상 file로의 복원을 먼저 맡긴다. */
function restoreSupervisor(
  baselineFile: string,
  changed: { prepare?: Promise<PreparedSupervisor> }
) {
  owner.acquire(
    () => baselineFile,
    async (file, deadline) => {
      if (changed.prepare !== undefined) {
        try {
          await deadline.within(changed.prepare, "SUPERVISOR_RESTORE", {
            what: "the changed supervisor preparation to settle",
          });
        } catch (error) {
          supervisorRestoreUnconfirmed = true;
          throw error;
        }
      }
      await deadline.within(
        prepareSupervisor({ file }).then((prepared) => {
          expectExactSupervisor(prepared, file);
          return prepared;
        }),
        "SUPERVISOR_RESTORE"
      );
    },
    "restoring the prepared supervisor",
    { releaseCap: preparingProcessMs }
  );
}

/**
 * 끝마다 이 이름의 연결이 닫혔는지로 그 프로세스의 끝을 본다.
 * 번호로 나중에 다시 보면 그사이 Windows가 그 번호를 다른 프로세스에 다시 줘 "살아 있음"으로 잘못 볼 수 있다.
 */
function lifelineClosures(watch: TieredLifelineWatch) {
  const closers = new Map<
    string,
    { promise: Promise<void>; resolve: () => void }
  >();
  const closerOf = (name: string) => {
    const existing = closers.get(name);
    if (existing) return existing;
    const deferred = Promise.withResolvers<void>();
    const closer = {
      promise: deferred.promise,
      resolve: () => deferred.resolve(),
    };
    closers.set(name, closer);
    return closer;
  };
  watch.server.on("connection", (socket: net.Socket) => {
    let buffer = "";
    const read = (chunk: Buffer) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      socket.off("data", read);
      const closer = closerOf(buffer.slice(0, newline));
      socket.once("close", () => closer.resolve());
    };
    socket.on("data", read);
  });
  return (name: string) => closerOf(name).promise;
}

/** 자손 관찰이 필요한 회차: listener를 먼저 얻고 마지막 자손 판정을 맡긴다. */
async function observedScene() {
  const lifelines = await acquireLifelines(owner);
  const closureOf = lifelineClosures(lifelines);
  const descendants: string[] = [];
  owner.own(async (deadline) => {
    const results = await Promise.allSettled(
      descendants.map((name) =>
        deadline.within(closureOf(name), "LIFELINE_CLOSE", { what: name })
      )
    );
    const left = descendants.filter(
      (_, index) => results[index]!.status === "rejected"
    );
    if (left.length)
      throw new Error(
        `processes a run started are still running at the end of the cleanup step: ${left.join(", ")}`
      );
  }, "the processes the runs started");
  let count = 0;
  const unique = (label: string) => `${label}-${++count}`;
  return { lifelines, descendants, unique };
}

const ended = (attempt: ReturnType<typeof startProcess>) =>
  owner.wait(
    owner.observe(attempt.done, "the run did not end"),
    "PROVIDER_RUN_DONE"
  );

/** 묶음 실행기 없이 cross-spawn으로 띄워 끝과 출력 계약을 확인한 결과로, 인수 전달이 같은지 비교하는 기준이다. */
async function direct(command: string, args: string[], cwd: string) {
  const child = owner.ownChild(() =>
    crossSpawn(command, args, {
      cwd,
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "pipe", "pipe"],
    })
  );
  let stdout = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  await owner.wait(
    owner.observe(child, "close"),
    "PROCESS_WINDOWS_DIRECT_CLOSE"
  );
  expect({ code: child.exitCode, signal: child.signalCode }).toEqual({
    code: 0,
    signal: null,
  });
  return JSON.parse(stdout) as unknown;
}

function run(
  script: string,
  options: {
    command?: [string, ...string[]];
    args?: string[];
    cwd?: string;
    descendants?: string[];
  } = {}
) {
  const frames: Record<string, unknown>[] = [];
  const reported = owner.signal();
  const descendants = options.descendants ?? [];
  let childName: string | undefined;
  // 실행기가 끝나 묶음이 닫히면 그 안의 자손도 꺼진다.
  const attempt = providers.ownRun(
    () =>
      startProcess({
        command: options.command ?? [process.execPath, "-e", script],
        args: options.args ?? [],
        cwd: options.cwd ?? process.cwd(),
        env: { PATH: process.env.PATH },
        onFrame: async (frame) => {
          frames.push(record(frame));
          if (typeof record(frame).child === "string") {
            descendants.push(record(frame).child as string);
            childName ??= record(frame).child as string;
            reported.fire();
          }
        },
      }),
    runEndMs
  );
  const child = async () => {
    await owner.wait(reported.arrived, "PROCESS_WINDOWS_CHILD");
    return childName!;
  };
  return { attempt, frames, child };
}

async function printer(name: string) {
  const root = await temp(`babojubot-job ${name} 한글-`);
  await owner.step("PROCESS_WINDOWS_IO", () =>
    writeFile(
      path.join(root, "print.js"),
      `console.log(JSON.stringify({ argv: process.argv.slice(2) }));`
    )
  );
  return root;
}

async function marker() {
  const file = path.join(await temp("babojubot-job-refused-"), "ran");
  return {
    file,
    script: `require("node:fs").writeFileSync(${JSON.stringify(file)}, "")`,
  };
}

/** 묶음 없이 띄우는 길은 없으므로, 정리 장치를 쓸 수 없으면 프로그램을 띄우지 않고 `TreeLaunchRefused`로 거절한다. */
async function expectRefusedRun(
  problem: { code: "NOT_FOUND"; file: string },
  reason: string
) {
  const ran = await marker();
  let refusal: unknown;
  try {
    run(ran.script);
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toEqual(
    failureOf(TreeLaunchRefused, {
      code: "SUPERVISOR_UNAVAILABLE",
      detail: { code: "SUPERVISOR_UNAVAILABLE", problem, reason },
    })
  );
  expect(
    await owner.step("PROCESS_WINDOWS_MARKER", async () => existsSync(ran.file))
  ).toBe(false);
}

// 자식이 연결을 쥐었다는 답(넷째 핸들)을 받은 뒤에 그 이름을 알리고 `then`을 한다.
// stdio는 남긴 자식이 프로그램의 출력을 쥐는지 정한다.
// Windows의 Node.js는 detached가 아닌 자식을 자기가 끝날 때 함께 끄므로(libuv의 job) 오래 남는 자식은 detached로만 만든다.
const leaveChild = (
  lifelines: TieredLifelineWatch,
  unique: (label: string) => string,
  stdio: string,
  then: string
) => {
  const name = unique("child");
  const child = `${lifelines.hold(name, 'require("node:fs").writeSync(3, "ready\\n");')} setInterval(() => {}, 1000);`;
  return {
    name,
    script: `const c = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: [...${stdio}, "pipe"], detached: true });
   c.stdio[3].once("data", () => { console.log(JSON.stringify({ child: ${JSON.stringify(name)} })); ${then} });`,
  };
};

describe.runIf(windows)("startProcess on Windows", () => {
  it("stops a child that holds the output after the program ends, and keeps the last output and exit code", async () => {
    const { lifelines, descendants, unique } = await observedScene();
    await prepareSupervisorForTest();
    const left = leaveChild(
      lifelines,
      unique,
      `["ignore", "inherit", "ignore"]`,
      `process.stdout.write(JSON.stringify({ last: "x".repeat(200000) }) + "\\n", () => process.exit(3));`
    );
    const { attempt, frames, child } = run(left.script, { descendants });
    const name = await child();
    const exit = await ended(attempt);
    expect(exit.code).toBe(3);
    expect(exit.broken).toBe(false);
    expect(frames.at(-1)).toEqual({ last: "x".repeat(200000) });
    await lifelines.closed(name);
  });

  it("stops a child that does not hold the output after the program ends", async () => {
    const { lifelines, descendants, unique } = await observedScene();
    await prepareSupervisorForTest();
    const left = leaveChild(
      lifelines,
      unique,
      `["ignore", "ignore", "ignore"]`,
      "process.exit(0);"
    );
    const { attempt, child } = run(left.script, { descendants });
    const name = await child();
    expect((await ended(attempt)).code).toBe(0);
    await lifelines.closed(name);
  });

  it("stops the program and what it started when the run is cancelled", async () => {
    const { lifelines, descendants, unique } = await observedScene();
    await prepareSupervisorForTest();
    // The program ignores the end of its input, so only the tree stop ends it.
    const left = leaveChild(
      lifelines,
      unique,
      `["ignore", "ignore", "ignore"]`,
      ""
    );
    const { attempt, child } = run(
      `${left.script} setInterval(() => {}, 1000);`,
      { descendants }
    );
    const name = await child();
    attempt.end();
    await ended(attempt);
    await lifelines.closed(name);
  });

  it("passes input to the program and keeps its error output without the launcher's status line", async () => {
    await prepareSupervisorForTest();
    const { attempt, frames } = run(
      `process.stderr.write("program error line\\n");
       require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
         console.log(JSON.stringify({ got: JSON.parse(line) }));
         process.exit(0);
       });`
    );
    expect(attempt.write({ hello: "입력" })).toBe(true);
    const exit = await ended(attempt);
    expect(exit.code).toBe(0);
    expect(frames).toEqual([{ got: { hello: "입력" } }]);
    expect(exit.stderr).toBe("program error line\n");
  });

  it("leaves other runs and other programs running", async () => {
    const { lifelines, descendants, unique } = await observedScene();
    await prepareSupervisorForTest();
    const bystanderName = unique("bystander");
    owner.ownChild(() =>
      spawn(
        process.execPath,
        ["-e", `${lifelines.hold(bystanderName)} setInterval(() => {}, 1000);`],
        { stdio: "ignore" }
      )
    );
    await lifelines.connected(bystanderName);
    const otherLeft = leaveChild(
      lifelines,
      unique,
      `["ignore", "ignore", "ignore"]`,
      ""
    );
    const other = run(`${otherLeft.script} setInterval(() => {}, 1000);`, {
      descendants,
    });
    const otherChild = await other.child();
    await lifelines.connected(otherChild);
    const left = leaveChild(
      lifelines,
      unique,
      `["ignore", "ignore", "ignore"]`,
      "process.exit(0);"
    );
    const { attempt, child } = run(left.script, { descendants });
    const name = await child();
    await ended(attempt);
    await lifelines.closed(name);
    expect(lifelines.open(bystanderName)).toBe(true);
    expect(lifelines.open(otherChild)).toBe(true);
    other.attempt.end();
    await ended(other.attempt);
    await lifelines.closed(otherChild);
  });

  it("passes arguments through a .cmd program as they are", async () => {
    await prepareSupervisorForTest();
    const root = await printer("cmd");
    await owner.step("PROCESS_WINDOWS_IO", () =>
      writeFile(
        path.join(root, "print.cmd"),
        `@"${process.execPath}" "%~dp0print.js" %*\r\n`
      )
    );
    const args = [
      "plain",
      "two words",
      'say "hi"',
      "back\\slash\\",
      "& | < > ^ % ! ( ) ;",
      "%PATH%",
      "",
      "한글 인수",
    ];
    const { attempt, frames } = run("", {
      command: [path.join(root, "print.cmd")],
      args,
      cwd: root,
    });
    expect((await ended(attempt)).code).toBe(0);
    const expected = await direct(path.join(root, "print.cmd"), args, root);
    expect(frames).toEqual([expected]);
  });

  it("passes arguments to a program found on its path as they are", async () => {
    await prepareSupervisorForTest();
    const root = await printer("exe");
    const args = ['say "hi"', "back\\slash\\", 'a\\\\"b', "", "한글 인수"];
    const { attempt, frames } = run("", {
      command: ["node", path.join(root, "print.js")],
      args,
      cwd: root,
    });
    expect((await ended(attempt)).code).toBe(0);
    expect(frames).toEqual([{ argv: args }]);
    const expected = await direct(
      "node",
      [path.join(root, "print.js"), ...args],
      root
    );
    expect(frames).toEqual([expected]);
  });

  // 서버가 강제로 끝나면 Node.js가 자식(감독 실행기)을 끄고, 그 묶음이 닫혀 실행 시도의 프로그램이 모두 꺼진다.
  it("stops the run's programs when the server is killed", async () => {
    const { lifelines, descendants, unique } = await observedScene();
    await prepareSupervisorForTest();
    const root = await temp("babojubot-job-server-");
    const programName = unique("program");
    const left = leaveChild(
      lifelines,
      unique,
      `["ignore", "ignore", "ignore"]`,
      ""
    );
    const childName = left.name;
    const url = (file: string) => new URL(`./${file}`, import.meta.url).href;
    const serverFile = path.join(root, "server.mjs");
    await owner.step("PROCESS_WINDOWS_IO", () =>
      writeFile(
        serverFile,
        `import { prepareSupervisor } from ${JSON.stringify(import.meta.resolve("@babojubot/process"))};
       import { startProcess } from ${JSON.stringify(url("process.ts"))};
       const supervisor = await prepareSupervisor();
       if (!supervisor.ok) throw supervisor;
       const program = ${JSON.stringify(
         `${lifelines.hold(programName, `console.log(JSON.stringify({ program: ${JSON.stringify(programName)} }));`)} ${left.script} setInterval(() => {}, 1000);`
       )};
       startProcess({
         command: [process.execPath, "-e", program],
         args: [],
         cwd: process.cwd(),
         env: { PATH: process.env.PATH },
         onFrame: async (frame) => console.log(JSON.stringify(frame)),
       });`
      )
    );
    const server = owner.ownChild(() =>
      spawn(process.execPath, [serverFile], {
        stdio: ["ignore", "pipe", "inherit"],
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
        },
      })
    );
    const lines = new OutputLines(server);
    const [childLine] = await owner.wait(
      owner.observe(lines, "line", {
        until: lineMatching(JSON.stringify({ child: childName })),
      }),
      "PROCESS_WINDOWS_SERVER_FRAME",
      { cap: stageTierMs.boot }
    );
    lines.close();
    expect(JSON.parse(childLine)).toEqual({ child: childName });
    // 프로그램은 자식을 남기는 일을 연결을 쥐기 전에 할 수 있다. 연결이 온 뒤에 서버를 끈다: 연결 전에 꺼진 프로그램은 닫힘을
    // 보일 수 없다.
    await lifelines.connected(programName);
    descendants.push(childName, programName);
    const exited = owner.observe(server, "exit");
    server.kill("SIGKILL");
    await owner.wait(exited, "PROCESS_WINDOWS_SERVER_EXIT");
    await lifelines.closed(programName);
    await lifelines.closed(childName);
  });

  it("refuses the run and names what was missing when the supervisor could not be prepared", async () => {
    const baselineFile = await prepareSupervisorForTest();
    const changed: { prepare?: Promise<PreparedSupervisor> } = {};
    restoreSupervisor(baselineFile, changed);
    const missing = path.join(await temp("babojubot-job-none-"), "missing.exe");
    const prepared = await owner.step(
      "SUPERVISOR_PREPARE",
      () => {
        changed.prepare = prepareSupervisor({ file: missing });
        return changed.prepare;
      },
      { cap: preparingProcessMs }
    );
    if (prepared.ok) throw prepared;
    expect(prepared).toEqual({
      ok: false,
      reason: prepared.reason,
      problem: { code: "NOT_FOUND", file: missing },
    });
    await expectRefusedRun(
      { code: "NOT_FOUND", file: missing },
      prepared.reason
    );
  });
});
