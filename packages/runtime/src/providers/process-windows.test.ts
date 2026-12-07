import crossSpawn from "cross-spawn";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { prepareSupervisor, TreeLaunchRefused } from "@babojubot/process";
import { startProcess } from "./process.ts";
import {
  outerMarginMs,
  preparingProcessMs,
  treeRunEndMs,
  within,
} from "@babojubot/process/test-support";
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

// Windows에는 프로세스 그룹이 없다. 실행 시도의 프로그램이 남긴 프로그램을 감독 실행기의 묶음(Job Object)이 끄는지를 startProcess
// 바깥에서 본다(#205, #268).
// 실제 에이전트 프로그램 대신 Node.js 합성 프로그램을 쓴다.
const windows = process.platform === "win32";
/**
 * 입력을 닫은 뒤 트리를 끄기 전의 유예. process.ts `end`의 값과 같다(제품이 이름으로 내보내지 않아 여기 적는다. 바뀌면 함께 바꾼다).
 */
const inputCloseGraceMs = 2_000;
/**
 * 실행 시도 하나가 끝을 청받은 뒤(`end()`) 끝나기까지의 상한: 입력을 닫은 뒤의 유예, 트리 끄기와 그 뒤 출력이 닫히기(`treeRunEndMs`),
 * 여유. 스스로 끝나는 실행 시도도 이 안에 끝난다.
 */
const runEndMs = inputCloseGraceMs + treeRunEndMs + outerMarginMs;
/** 시험이 띄운 서버가 감독 실행기를 준비하고(`preparingProcessMs`) 실행 시도를 띄워 그 자손을 알리기까지의 상한. */
const serverReadyMs = preparingProcessMs + waitMs;
/**
 * 실행 시도의 프로그램과 그 자손이 쥔 연결의 이름. 끝마다 그 연결이 닫혔는지(그 프로세스가 끝났는지) 본다. 번호(pid)로 나중에 다시
 * 보면 그사이 Windows가 그 번호를 다른 프로세스에 다시 줘 "살아 있음"으로 잘못 볼 수 있다(#259).
 */
const descendants: string[] = [];
let lifelines: LifelineWatch;
let count = 0;
/** 시험마다 겹치지 않는 연결 이름. */
const unique = (label: string) => `${label}-${++count}`;
/** 이 시험 프로세스가 준비한 감독 실행기 파일. 준비를 바꾼 시험은 끝에 이것으로 되돌린다. */
let supervisorFile = "";
/**
 * 시험마다의 자원 소유자: 폴더, 실행 시도, 시험이 직접 띄운 프로그램. 실행 시도는 끝을 청하고 그 끝을 `runEndMs` 안에서 확인한 뒤에만
 * 폴더를 지운다. 실행 시도가 남긴 자손의 끝 확인은 시험마다 맨 먼저 맡겨 맨 나중에 돈다(실행 시도가 끝난 뒤).
 */
let folders: ReturnType<typeof testFolders>;

const temp = (name: string) =>
  folders.within(
    folders.make(name),
    folderMakeMs,
    "the test folder was not made"
  );
const record = (frame: unknown) => frame as Record<string, unknown>;
/** 묶음 실행기 없이 지금처럼(cross-spawn) 띄운 결과. 인수 전달이 같은지 비교하는 기준이다. */
const direct = (command: string, args: string[], cwd: string) =>
  JSON.parse(
    crossSpawn.sync(command, args, {
      cwd,
      env: { PATH: process.env.PATH },
      encoding: "utf8",
    }).stdout as string
  ) as unknown;

/**
 * 실행 시도가 띄운 프로세스가 모두 끝났는지 그 연결로 본다. 소유자가 이 단계에 준 기한 하나를 대기들이 나눠 쓴다. 기한 안에 닫히지 않은
 * 연결이 있으면 그 이름과 함께 실패한다.
 */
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

/** 합성 프로그램을 실행 시도로 띄운다. `child` 프레임이 오면 그 연결 이름을 남겨 끝에 꺼졌는지 확인한다. */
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
  // 실행 시도는 소유자가 얻는다(닫힌 소유자는 띄우지 않고 던진다). 정리는 끝을 청하고 실행기가 끝나 묶음이 닫히기를(그 안의 자손도
  // 꺼진다) 기한 안에서 확인한다.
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
  /** 프로그램이 남긴 자식의 연결 이름. 그 프레임을 `waitMs` 안에 기다린다. */
  const child = async () => {
    await reported.arrived(
      waitMs,
      "the program did not report the child it left"
    );
    return childName!;
  };
  return { attempt, frames, child };
}

/**
 * 감독 실행기 준비를 바꾸는 시험이 바꾸기 전에 부른다: 이 시험 프로세스가 준비한 실행기로 되돌리는 단계를 소유자에 맡긴다(시험 끝에
 * 실행 시도가 끝난 뒤 돈다). 되돌리기는 실행기 준비라 그 상한(`preparingProcessMs`)을 이 단계의 기한으로 받는다.
 */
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

/** 실행 시도가 스스로(또는 청한 끝으로) 끝나기를 `runEndMs` 안에서 기다린다. */
const ended = (attempt: ReturnType<typeof startProcess>) =>
  within(attempt.done, runEndMs, "the run did not end");

/** 받은 인수를 프레임 하나로 알리는 프로그램(`print.js`)을 둔 폴더. 공백·한글 경로다. */
async function printer(name: string) {
  const root = await temp(`babojubot-job ${name} 한글-`);
  await writeFile(
    path.join(root, "print.js"),
    `console.log(JSON.stringify({ argv: process.argv.slice(2) }));`
  );
  return root;
}
/** 프로그램이 돌았으면 남기는 표시 파일과, 그 파일을 남기는 프로그램. */
async function marker() {
  const file = path.join(await temp("babojubot-job-refused-"), "ran");
  return {
    file,
    script: `require("node:fs").writeFileSync(${JSON.stringify(file)}, "")`,
  };
}
/**
 * 정리 장치를 쓸 수 없으면 실행 시도를 띄우지 않고, 무엇이 없어 준비하지 못했는지 담은 이름 붙은 실패(`TreeLaunchRefused`)로 거절한다
 * (#262 사용자 결정: 묶음 없이 띄우는 길은 없다). 프로그램은 돌지 않는다.
 */
async function expectRefusedRun(reason: RegExp) {
  const ran = await marker();
  let refusal: unknown;
  try {
    run(ran.script);
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toBeInstanceOf(TreeLaunchRefused);
  expect(refusal).toMatchObject({ message: expect.stringMatching(reason) });
  expect(existsSync(ran.file)).toBe(false);
}

// 남긴 자식을 띄운다. 자식이 연결을 쥐었다는 답을 받은 뒤에(넷째 핸들로 알림) 그 이름을 알리고 `then`을 한다. stdio는 남긴 자식이
// 프로그램의 출력을 쥐는지 정한다. Windows의 Node.js는 detached가 아닌 자식을 자기가 끝날 때 함께 끄므로(libuv의 job) 프로그램보다
// 오래 남는 자식은 detached로만 만들 수 있다.
const leaveChild = (stdio: string, then: string) => {
  const name = unique("child");
  const child = `${lifelines.hold(name, 'require("node:fs").writeSync(3, "ready\\n");')} setInterval(() => {}, 1000);`;
  return `const c = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: [...${stdio}, "pipe"], detached: true });
   c.stdio[3].once("data", () => { console.log(JSON.stringify({ child: ${JSON.stringify(name)} })); ${then} });`;
};

describe.runIf(windows)("startProcess on Windows", () => {
  // 이 묶음 수명의 소유자: 자손이 쥐는 연결의 서버(lifelines)와 감독 실행기 준비. 시험의 실행 시도가 lifelines를 쓰지만 지울 폴더가
  // 아니고 시험 대상 정리 뒤에도 살아 있어야 하는 것이라 묶음 끝에 닫는다.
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

  // 남긴 자식은 모두 detached다(leaveChild). 예전의 "detached로 띄운 자식" 시험은 이 시험과 같아져 합쳤다.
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
      // 실행 시도의 프로그램은 자식을 남긴 뒤에야 그 자식의 이름을 알린다: 그 줄이 오면 프로그램(이름은 이 시험이 정함)과 자식이 모두
      // 돌고 있다. 서버가 그 전에 끝나면 줄 없이 실패한다.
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

  // 프로그램을 찾지 못하면 지금처럼 시작 실패로 알린다. 실행기의 cmd.exe 경유로 바뀌어 종료 코드 1로 끝나지 않는다.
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
      await expectRefusedRun(/the supervisor program was not found/);
    },
    runnerMs([folderMakeMs, preparingProcessMs, folderMakeMs])
  );
});
