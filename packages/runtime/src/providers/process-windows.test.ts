import type { ResourceOwner } from "@babojubot/process/test-cleanup";
import crossSpawn from "cross-spawn";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import {
  prepareSupervisor,
  preparingProcessMs,
  TreeLaunchRefused,
} from "@babojubot/process";
import { runEndMs, startProcess } from "./process.ts";
import { outerMarginMs, within } from "@babojubot/process/test-support";
import {
  acquireLifelines,
  type LifelineWatch,
} from "@babojubot/process/lifelines";
import {
  folderMakeMs,
  listenerListenMs,
  ownedStep,
} from "@babojubot/process/test-cleanup";
import { readyLine, testFolders } from "@babojubot/process/testing";
import { runnerMs, waitMs } from "./test-support.ts";
import type { Deadline } from "@babojubot/process/test-support";

// Windows에는 프로세스 그룹이 없어, 실행 시도의 프로그램이 남긴 프로그램을 감독 실행기의 묶음(Job Object)이 끄는지를 본다.
const windows = process.platform === "win32";
/** 시험이 띄운 서버가 감독 실행기를 준비하고(`preparingProcessMs`) 실행 시도를 띄워 그 자손을 알리기까지의 상한. */
const serverReadyMs = preparingProcessMs + waitMs;
/**
 * 끝마다 이 이름의 연결이 닫혔는지로 그 프로세스의 끝을 본다.
 * 번호로 나중에 다시 보면 그사이 Windows가 그 번호를 다른 프로세스에 다시 줘 "살아 있음"으로 잘못 볼 수 있다.
 */
const descendants: string[] = [];
let lifelines: LifelineWatch;
let count = 0;
const unique = (label: string) => `${label}-${++count}`;
let supervisorFile = "";
let folders: ResourceOwner;

const temp = (name: string) =>
  folders.within(
    folders.make(name),
    folderMakeMs,
    "the test folder was not made"
  );
const record = (frame: unknown) => frame as Record<string, unknown>;
/** 묶음 실행기 없이 cross-spawn으로 띄운 결과로, 인수 전달이 같은지 비교하는 기준이다. */
const direct = (command: string, args: string[], cwd: string) =>
  JSON.parse(
    crossSpawn.sync(command, args, {
      cwd,
      env: { PATH: process.env.PATH },
      encoding: "utf8",
    }).stdout as string
  ) as unknown;

async function descendantsGone(names: string[], deadline: Deadline) {
  const results = await Promise.allSettled(
    names.map((name) =>
      deadline.within(
        lifelines.closed(name, Math.max(1, deadline.remainingMs())),
        `lifeline ${name} to close`
      )
    )
  );
  const left = names.filter((_, i) => results[i]!.status === "rejected");
  if (left.length)
    throw new Error(
      `processes a run started are still running at the end of the cleanup step: ${left.join(", ")}`
    );
}

function run(
  script: string,
  options: {
    command?: [string, ...string[]];
    args?: string[];
    cwd?: string;
  } = {}
) {
  const frames: Record<string, unknown>[] = [];
  const reported = folders.signal();
  let childName: string | undefined;
  // 실행기가 끝나 묶음이 닫히면 그 안의 자손도 꺼진다.
  const attempt = folders.acquire(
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
    (started, deadline) => {
      started.end();
      return deadline.within(started.done, "the end of a run");
    },
    "a run attempt",
    { releaseMs: runEndMs }
  );
  const child = async () => {
    await reported.arrived(
      waitMs,
      "the program did not report the child it left"
    );
    return childName!;
  };
  return { attempt, frames, child };
}

/** 감독 실행기 준비를 바꾸는 시험이 바꾸기 전에 부른다(되돌리기는 시험 끝에 실행 시도가 끝난 뒤 돈다). */
function restoreSupervisor() {
  folders.acquire(
    () => undefined,
    async (_, deadline) => {
      expect(
        await deadline.within(
          prepareSupervisor({ file: supervisorFile }),
          "the supervisor to be prepared again"
        )
      ).toMatchObject({ ok: true });
    },
    "restoring the prepared supervisor",
    { releaseMs: preparingProcessMs }
  );
}

const ended = (attempt: ReturnType<typeof startProcess>) =>
  within(attempt.done, runEndMs, "the run did not end");

async function printer(name: string) {
  const root = await temp(`babojubot-job ${name} 한글-`);
  await writeFile(
    path.join(root, "print.js"),
    `console.log(JSON.stringify({ argv: process.argv.slice(2) }));`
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
async function expectRefusedRun(problem: object) {
  const ran = await marker();
  let refusal: unknown;
  try {
    run(ran.script);
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toBeInstanceOf(TreeLaunchRefused);
  expect(refusal).toMatchObject({
    detail: { code: "SUPERVISOR_UNAVAILABLE", problem },
  });
  expect(existsSync(ran.file)).toBe(false);
}

// 자식이 연결을 쥐었다는 답(넷째 핸들)을 받은 뒤에 그 이름을 알리고 `then`을 한다.
// stdio는 남긴 자식이 프로그램의 출력을 쥐는지 정한다.
// Windows의 Node.js는 detached가 아닌 자식을 자기가 끝날 때 함께 끄므로(libuv의 job) 오래 남는 자식은 detached로만 만든다.
const leaveChild = (stdio: string, then: string) => {
  const name = unique("child");
  const child = `${lifelines.hold(name, 'require("node:fs").writeSync(3, "ready\\n");')} setInterval(() => {}, 1000);`;
  return `const c = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: [...${stdio}, "pipe"], detached: true });
   c.stdio[3].once("data", () => { console.log(JSON.stringify({ child: ${JSON.stringify(name)} })); ${then} });`;
};

describe.runIf(windows)("startProcess on Windows", () => {
  // 자손이 쥐는 연결의 서버(lifelines)와 감독 실행기 준비는 시험 대상 정리 뒤에도 살아 있어야 해 묶음 끝에 닫는다.
  const suite = testFolders(afterAll);
  folders = testFolders();
  beforeAll(
    async () => {
      lifelines = await acquireLifelines(suite);
      const supervisor = await ownedStep(
        suite,
        "preparing the supervisor",
        () => prepareSupervisor(),
        preparingProcessMs
      );
      if (!supervisor.ok) throw new Error(supervisor.reason);
      supervisorFile = supervisor.file;
    },
    listenerListenMs + preparingProcessMs + outerMarginMs
  );

  // 실행 시도가 남긴 자손의 끝 확인: 시험마다 맨 먼저 맡겨 맨 나중에(그 시험의 실행 시도가 끝난 뒤) 돈다.
  beforeEach(() => {
    folders.own(
      (deadline) => descendantsGone(descendants.splice(0), deadline),
      "the processes the runs started"
    );
  });

  it(
    "stops a child that holds the output after the program ends, and keeps the last output and exit code",
    async () => {
      const { attempt, frames, child } = run(
        leaveChild(
          `["ignore", "inherit", "ignore"]`,
          `process.stdout.write(JSON.stringify({ last: "x".repeat(200000) }) + "\\n", () => process.exit(3));`
        )
      );
      const name = await child();
      const exit = await ended(attempt);
      expect(exit.code).toBe(3);
      expect(exit.broken).toBe(false);
      expect(frames.at(-1)).toEqual({ last: "x".repeat(200000) });
      await lifelines.closed(name, waitMs);
    },
    runnerMs([waitMs, runEndMs, waitMs])
  );

  it(
    "stops a child that does not hold the output after the program ends",
    async () => {
      const { attempt, child } = run(
        leaveChild(`["ignore", "ignore", "ignore"]`, "process.exit(0);")
      );
      const name = await child();
      expect((await ended(attempt)).code).toBe(0);
      await lifelines.closed(name, waitMs);
    },
    runnerMs([waitMs, runEndMs, waitMs])
  );

  it(
    "stops the program and what it started when the run is cancelled",
    async () => {
      // The program ignores the end of its input, so only the tree stop ends it.
      const { attempt, child } = run(
        `${leaveChild(`["ignore", "ignore", "ignore"]`, "")} setInterval(() => {}, 1000);`
      );
      const name = await child();
      attempt.end();
      await ended(attempt);
      await lifelines.closed(name, waitMs);
    },
    runnerMs([waitMs, runEndMs, waitMs])
  );

  it(
    "passes input to the program and keeps its error output without the launcher's status line",
    async () => {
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
    },
    runnerMs([runEndMs])
  );

  it(
    "leaves other runs and other programs running",
    async () => {
      const bystanderName = unique("bystander");
      folders.ownChild(() =>
        spawn(
          process.execPath,
          [
            "-e",
            `${lifelines.hold(bystanderName)} setInterval(() => {}, 1000);`,
          ],
          { stdio: "ignore" }
        )
      );
      await lifelines.connected(bystanderName, waitMs);
      const other = run(
        `${leaveChild(`["ignore", "ignore", "ignore"]`, "")} setInterval(() => {}, 1000);`
      );
      const otherChild = await other.child();
      await lifelines.connected(otherChild, waitMs);
      const { attempt, child } = run(
        leaveChild(`["ignore", "ignore", "ignore"]`, "process.exit(0);")
      );
      const name = await child();
      await ended(attempt);
      await lifelines.closed(name, waitMs);
      expect(lifelines.open(bystanderName)).toBe(true);
      expect(lifelines.open(otherChild)).toBe(true);
      other.attempt.end();
      await ended(other.attempt);
      await lifelines.closed(otherChild, waitMs);
    },
    runnerMs([
      waitMs,
      waitMs,
      waitMs,
      waitMs,
      runEndMs,
      waitMs,
      runEndMs,
      waitMs,
    ])
  );

  it(
    "passes arguments through a .cmd program as they are",
    async () => {
      const root = await printer("cmd");
      await writeFile(
        path.join(root, "print.cmd"),
        `@"${process.execPath}" "%~dp0print.js" %*\r\n`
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
      expect(frames).toEqual([
        direct(path.join(root, "print.cmd"), args, root),
      ]);
    },
    runnerMs([folderMakeMs, runEndMs])
  );

  it(
    "passes arguments to a program found on its path as they are",
    async () => {
      const root = await printer("exe");
      const args = ['say "hi"', "back\\slash\\", 'a\\\\"b', "", "한글 인수"];
      const { attempt, frames } = run("", {
        command: ["node", path.join(root, "print.js")],
        args,
        cwd: root,
      });
      expect((await ended(attempt)).code).toBe(0);
      expect(frames).toEqual([{ argv: args }]);
      expect(frames).toEqual([
        direct("node", [path.join(root, "print.js"), ...args], root),
      ]);
    },
    runnerMs([folderMakeMs, runEndMs])
  );

  // 서버가 강제로 끝나면 Node.js가 자식(감독 실행기)을 끄고, 그 묶음이 닫혀 실행 시도의 프로그램이 모두 꺼진다.
  it(
    "stops the run's programs when the server is killed",
    async () => {
      const root = await temp("babojubot-job-server-");
      const programName = unique("program");
      const url = (file: string) => new URL(`./${file}`, import.meta.url).href;
      await writeFile(
        path.join(root, "server.mjs"),
        `import { prepareSupervisor } from ${JSON.stringify(import.meta.resolve("@babojubot/process"))};
       import { startProcess } from ${JSON.stringify(url("process.ts"))};
       const supervisor = await prepareSupervisor();
       if (!supervisor.ok) throw new Error(supervisor.reason);
       const program = ${JSON.stringify(
         `${lifelines.hold(programName, `console.log(JSON.stringify({ program: ${JSON.stringify(programName)} }));`)} ${leaveChild(`["ignore", "ignore", "ignore"]`, "")} setInterval(() => {}, 1000);`
       )};
       startProcess({
         command: [process.execPath, "-e", program],
         args: [],
         cwd: process.cwd(),
         env: { PATH: process.env.PATH },
         onFrame: async (frame) => console.log(JSON.stringify(frame)),
       });`
      );
      const server = folders.ownChild(() =>
        spawn(process.execPath, [path.join(root, "server.mjs")], {
          stdio: ["ignore", "pipe", "inherit"],
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            TEMP: process.env.TEMP,
            TMP: process.env.TMP,
          },
        })
      );
      // 프로그램은 자식을 남긴 뒤에야 그 이름을 알리므로, 그 줄이 오면 프로그램과 자식이 모두 돌고 있다.
      const childLine = await readyLine(server, /"child"/, serverReadyMs);
      const parsed: unknown = JSON.parse(childLine);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !("child" in parsed) ||
        typeof parsed.child !== "string"
      )
        throw new Error(
          `the program's child line did not name a child: ${childLine}`
        );
      const childName = parsed.child;
      // 프로그램은 자식을 남기는 일을 연결을 쥐기 전에 할 수 있다. 연결이 온 뒤에 서버를 끈다: 연결 전에 꺼진 프로그램은 닫힘을
      // 보일 수 없다(공용 준비 줄 기다림은 맞은 줄 뒤 같은 조각을 버리므로 프로그램 줄을 또 읽어 기다리지 않는다).
      await lifelines.connected(programName, waitMs);
      descendants.push(childName, programName);
      const exited = once(server, "exit");
      server.kill("SIGKILL");
      await within(exited, waitMs, "the killed server did not exit");
      await lifelines.closed(programName, waitMs);
      await lifelines.closed(childName, waitMs);
    },
    runnerMs([folderMakeMs, serverReadyMs, waitMs, waitMs, waitMs, waitMs])
  );

  // 실행기가 cmd.exe를 거쳐도 찾지 못한 프로그램은 종료 코드 1이 아니라 시작 실패로 알린다.
  it(
    "reports a program that is not found as a start failure",
    async () => {
      const { attempt } = run("", { command: ["babojubot-no-such-program"] });
      expect((await ended(attempt)).broken).toBe(true);
    },
    runnerMs([runEndMs])
  );

  // 준비한 뒤 실행기 파일이 사라졌다(백신 등). 실행기 없이 대신 띄우지 않고 시작 실패로 끝난다.
  it(
    "fails to start, without running the program, when the supervisor cannot start",
    async () => {
      restoreSupervisor();
      const copy = path.join(
        await temp("babojubot-job-gone-"),
        "supervisor.exe"
      );
      await copyFile(supervisorFile, copy);
      expect(
        await ownedStep(
          folders,
          "preparing the copied supervisor",
          () => prepareSupervisor({ file: copy }),
          preparingProcessMs
        )
      ).toMatchObject({ ok: true });
      await rm(copy, { force: true });
      const ran = await marker();
      const { attempt, frames } = run(ran.script);
      expect((await ended(attempt)).broken).toBe(true);
      expect(frames).toEqual([]);
      expect(existsSync(ran.file)).toBe(false);
    },
    runnerMs([folderMakeMs, preparingProcessMs, folderMakeMs, runEndMs])
  );

  it(
    "refuses the run and names what was missing when the supervisor could not be prepared",
    async () => {
      restoreSupervisor();
      const missing = path.join(
        await temp("babojubot-job-none-"),
        "missing.exe"
      );
      expect(
        await ownedStep(
          folders,
          "preparing a missing supervisor",
          () => prepareSupervisor({ file: missing }),
          preparingProcessMs
        )
      ).toMatchObject({ ok: false });
      await expectRefusedRun({ code: "NOT_FOUND", file: missing });
    },
    runnerMs([folderMakeMs, preparingProcessMs, folderMakeMs])
  );
});
