import { spawn } from "node:child_process";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import crossSpawn from "cross-spawn";
import { describe, expect, it } from "vitest";
import { combinedFailure, hasErrorCode } from "@babojubot/contracts";
import { prepareSupervisor, TreeLaunchRefused } from "@babojubot/process";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "@babojubot/process/lifelines";
import {
  lifelineClosed,
  preparingProcessMs,
  reportAfter,
} from "@babojubot/process/test-cleanup";
import {
  OutputLines,
  entryState,
  lineMatching,
  stageTierMs,
} from "@babojubot/process/test-support";
import { failureOf, testFolders, needs } from "@babojubot/process/testing";
import { startProcess } from "./start-process.ts";
import { providerOwnership } from "./test-folders.ts";
import {
  windowsSupervisorHelpers,
  type PreparedSupervisor,
} from "./process-windows-support.ts";
import { runEndMs } from "./end-limits-support.ts";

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
    /** npm이 시험 꾸러미를 설치하기까지. */
    PROCESS_WINDOWS_NPM: Record<string, never>;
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

const isMissingProgram = hasErrorCode("ENOENT");
// Windows에는 프로세스 그룹이 없어, 실행 시도의 프로그램이 남긴 프로그램을 감독 실행기의 묶음(Job Object)이 끄는지를 본다.
const owner = testFolders({ tier: "process" });
const providers = providerOwnership(owner);
const {
  temp,
  record,
  prepareSupervisorForTest,
  restoreSupervisor,
  ended,
  marker,
} = windowsSupervisorHelpers(owner, {
  folderStage: "PROCESS_WINDOWS_FOLDER",
  prepareSupervisor,
  preparingProcessMs,
});

/** 자손 관찰이 필요한 회차: listener를 먼저 얻고 마지막 자손 판정을 맡긴다. */
async function observedScene() {
  const lifelines = await acquireLifelines(owner);
  const descendants: string[] = [];
  owner.own(async (deadline) => {
    const failures = (
      await Promise.allSettled(
        descendants.map(async (name) =>
          lifelineClosed(lifelines, name, deadline)
        )
      )
    ).flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : []
    );
    if (failures.length)
      throw combinedFailure(
        failures,
        "processes a run started are still running at the end of the cleanup step"
      );
  }, "the processes the runs started");
  let count = 0;
  const unique = (label: string) => `${label}-${++count}`;
  return { lifelines, descendants, unique };
}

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
    env?: NodeJS.ProcessEnv;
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
        env: options.env ?? { PATH: process.env.PATH },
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

type Launch = {
  command: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
};
type Seen = { code: number | null; printed: unknown[]; missing: boolean };

/** cross-spawn의 공개된 `spawn`이 띄운 결과. 프로그램을 찾는 규칙의 기준이다. */
async function throughCrossSpawn(launch: Launch): Promise<Seen> {
  const child = owner.ownChild(() =>
    crossSpawn(launch.command, launch.args ?? [], {
      cwd: launch.cwd,
      env: launch.env ?? { PATH: process.env.PATH },
      stdio: ["ignore", "pipe", "ignore"],
    })
  );
  let missing = false;
  child.on("error", (error) => {
    if (!isMissingProgram(error)) throw error;
    missing = true;
  });
  let stdout = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  await owner.wait(
    owner.observe(child, "close"),
    "PROCESS_WINDOWS_DIRECT_CLOSE"
  );
  return {
    code: missing ? null : child.exitCode,
    printed: stdout
      .split("\n")
      .filter((line) => line.trim())
      .map((line): unknown => JSON.parse(line)),
    missing,
  };
}

async function throughSupervisor(launch: Launch): Promise<Seen> {
  await prepareSupervisorForTest();
  const { attempt, frames } = run("", {
    command: [launch.command],
    args: launch.args,
    cwd: launch.cwd,
    env: launch.env,
  });
  const exit = await ended(attempt);
  return {
    code: exit.code,
    printed: frames,
    missing:
      exit.startProblem?.code === "NOT_STARTED" &&
      exit.startProblem.errno === "ENOENT",
  };
}

/** 두 길의 결과가 같은지 보고, 그 결과를 돌려준다. */
async function sameLaunch(launch: Launch): Promise<Seen> {
  const seen = await throughSupervisor(launch);
  expect(seen).toEqual(await throughCrossSpawn(launch));
  return seen;
}

const trickyArguments = [
  "plain",
  "two words",
  'say "hi"',
  "back\\slash\\",
  'a\\\\"b',
  "& | < > ^ % ! ( ) ;",
  "%PATH%",
  "",
  "한글 인수",
];

/** 어느 파일이 불렸는지(`label`)와 받은 인수·작업 폴더를 적는 프로그램들. */
async function programs() {
  const root = await temp("babojubot-lookup 한글-");
  const sub = path.join(root, "sub");
  const other = path.join(root, "other.dir");
  const print = `console.log(JSON.stringify({ label: LABEL, argv: process.argv.slice(SKIP), cwd: process.cwd() }));\n`;
  const labelled = print
    .replace("LABEL", "process.argv[2]")
    .replace("SKIP", "3");
  const script = (label: string) =>
    print.replace("LABEL", JSON.stringify(label)).replace("SKIP", "2");
  const batch = (label: string) =>
    `@"${process.execPath}" "${path.join(root, "labelled.js")}" ${label} %*\r\n`;
  await owner.step("PROCESS_WINDOWS_IO", async () => {
    await mkdir(sub);
    await mkdir(other);
    const files: [string, string][] = [
      [path.join(root, "labelled.js"), labelled],
      [path.join(root, "shim.cmd"), batch("shim.cmd")],
      [path.join(root, "old.bat"), batch("old.bat")],
      [path.join(root, "script"), `#!/usr/bin/env node\n${script("script")}`],
      [
        path.join(root, "script.mjs"),
        `#!/usr/bin/env node\n${script("script.mjs")}`,
      ],
      [path.join(root, "lost"), `#!/usr/bin/env no-such-interpreter\nx\n`],
      [path.join(sub, "nested.cmd"), batch("sub/nested.cmd")],
      // 같은 이름의 확장자 경쟁과, PATH의 앞뒤 폴더가 다투는 이름.
      [path.join(root, "rival"), `#!/usr/bin/env node\n${script("rival")}`],
      [path.join(root, "rival.cmd"), batch("rival.cmd")],
      [path.join(root, "rival.bat"), batch("rival.bat")],
      [path.join(sub, "placed.cmd"), batch("sub/placed.cmd")],
      [path.join(other, "placed.bat"), batch("other/placed.bat")],
      [path.join(other, "placed"), `#!/usr/bin/env node\n${script("placed")}`],
    ];
    await Promise.all(files.map(([file, text]) => writeFile(file, text)));
  });
  return { root, sub, other };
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
    await owner.step("PROCESS_WINDOWS_MARKER", async () => entryState(ran.file))
  ).toBe("absent");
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

describe("startProcess on Windows", needs("windows-job"), () => {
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
      'process.stdout.write("", () => process.exit(0));'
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
         process.stdout.write(JSON.stringify({ got: JSON.parse(line) }) + "\\n", () => process.exit(0));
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
      'process.stdout.write("", () => process.exit(0));'
    );
    const { attempt, child } = run(left.script, { descendants });
    const name = await child();
    await ended(attempt);
    await lifelines.closed(name);
    await lifelines.answers(bystanderName);
    await lifelines.answers(otherChild);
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

  // 프로그램을 찾고 명령줄을 만드는 규칙(process의 `windows-command.ts`)은 cross-spawn의 결과를 기준으로 삼는다.
  describe("finds and starts the same program as cross-spawn", () => {
    it.each<{ command: string; label: string }>([
      { command: "ROOT\\shim.cmd", label: "shim.cmd" },
      { command: "ROOT\\shim", label: "shim.cmd" },
      { command: "ROOT\\old.bat", label: "old.bat" },
      { command: "ROOT\\script", label: "script" },
      { command: "ROOT\\script.mjs", label: "script.mjs" },
      { command: "shim.cmd", label: "shim.cmd" },
      { command: "shim", label: "shim.cmd" },
      { command: ".\\shim.cmd", label: "shim.cmd" },
      { command: "./shim", label: "shim.cmd" },
      { command: "sub/nested.cmd", label: "sub/nested.cmd" },
      { command: "sub\\..\\old", label: "old.bat" },
    ])("$command", async ({ command, label }) => {
      const { root } = await programs();
      const seen = await sameLaunch({
        command: command.replace("ROOT", root),
        args: trickyArguments,
        cwd: root,
      });
      expect(seen).toMatchObject({ code: 0, printed: [{ label, cwd: root }] });
    });

    it("a copy of a program under .exe and .com, with its arguments as they are", async () => {
      const { root } = await programs();
      for (const name of ["own.exe", "own.com"]) {
        await owner.step("PROCESS_WINDOWS_IO", () =>
          copyFile(process.execPath, path.join(root, name))
        );
        for (const command of [name, path.join(root, name)])
          expect(
            await sameLaunch({
              command,
              args: ["labelled.js", name, ...trickyArguments],
              cwd: root,
            })
          ).toEqual({
            code: 0,
            missing: false,
            printed: [{ label: name, argv: trickyArguments, cwd: root }],
          });
      }
    });

    it.each(["PATH", "Path"])("on the child's own %s only", async (name) => {
      const { root, sub, other } = await programs();
      const env = (...folders: string[]) => ({
        [name]: [...folders, process.env.PATH].join(path.delimiter),
      });
      for (const folders of [
        [sub, other],
        [other, sub],
        ["", `"${sub}"`],
        ["sub"],
      ])
        expect(
          await sameLaunch({
            command: "placed",
            args: ["two words"],
            cwd: root,
            env: env(...folders),
          })
        ).toMatchObject({ code: 0, missing: false });
    });

    it("among files that differ only in their extension", async () => {
      const { root, other } = await programs();
      for (const launch of [
        { command: "rival", cwd: root },
        { command: "rival.cmd", cwd: root },
        { command: path.join(root, "rival"), cwd: root },
        { command: "placed", cwd: other },
        { command: path.join(other, "placed"), cwd: root },
      ])
        expect(await sameLaunch(launch)).toMatchObject({ code: 0 });
    });

    it("the start file npm writes for an installed package", async () => {
      const root = await temp("babojubot-npm-");
      const tool = path.join(root, "tool");
      await owner.step("PROCESS_WINDOWS_IO", async () => {
        await mkdir(tool);
        await Promise.all([
          writeFile(path.join(root, "package.json"), "{}"),
          writeFile(
            path.join(tool, "package.json"),
            JSON.stringify({
              name: "printing-tool",
              version: "1.0.0",
              bin: "./print.js",
            })
          ),
          writeFile(
            path.join(tool, "print.js"),
            `#!/usr/bin/env node\nconsole.log(JSON.stringify({ argv: process.argv.slice(2) }));\n`
          ),
        ]);
      });
      const install = owner.ownChild(() =>
        crossSpawn("npm", ["install", "--offline", "--no-audit", "./tool"], {
          cwd: root,
          stdio: "ignore",
        })
      );
      const [code] = await owner.wait(
        owner.observe(install, "close"),
        "PROCESS_WINDOWS_NPM",
        { cap: stageTierMs.boot }
      );
      expect(code).toBe(0);
      const bin = path.join(root, "node_modules", ".bin");
      for (const launch of [
        { command: path.join(bin, "printing-tool") },
        { command: path.join(bin, "printing-tool.cmd") },
        {
          command: "printing-tool",
          env: { PATH: [bin, process.env.PATH].join(path.delimiter) },
        },
      ])
        expect(
          await sameLaunch({ ...launch, args: trickyArguments, cwd: root })
        ).toMatchObject({ code: 0, missing: false });
    });

    it("nothing for a program that is not there, and cmd.exe's answer for a script without its interpreter", async () => {
      const { root } = await programs();
      for (const command of [
        "no-such-program",
        ".\\no-such-program.cmd",
        path.join(root, "no-such-program.exe"),
      ])
        expect(await sameLaunch({ command, cwd: root })).toEqual({
          code: null,
          missing: true,
          printed: [],
        });
      expect(await sameLaunch({ command: "lost", cwd: root })).toEqual({
        code: 1,
        missing: false,
        printed: [],
      });
    });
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
       import { startProcess } from ${JSON.stringify(url("start-process.ts"))};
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
      { cap: reportAfter(preparingProcessMs) }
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
