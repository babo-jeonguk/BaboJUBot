import { present } from "@babojubot/contracts/testing";
import { spawn } from "node:child_process";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crossSpawn from "cross-spawn";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { combinedFailure, hasErrorCode } from "@babojubot/contracts";
import {
  prepareSupervisor,
  realClock,
  runTree,
  TreeLaunchRefused,
} from "@babojubot/process";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "@babojubot/process/lifelines";
import {
  acquireRun,
  lifelineClosed,
  ownedTreeRun,
  ownedTreeRunCapMs,
  ownedTreeRunEndMs,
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
const { temp, prepareSupervisorForTest, restoreSupervisor, ended, marker } =
  windowsSupervisorHelpers(owner, {
    folderStage: "PROCESS_WINDOWS_FOLDER",
    prepareSupervisor: (prepared) =>
      prepareSupervisor({ ...prepared, clock: realClock }),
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

const namedChild = z.object({ child: z.string() });

function run(
  script: string,
  options: {
    command?: [string, ...string[]];
    args?: string[];
    cwd?: string;
    descendants?: string[];
  } = {}
) {
  const frames: unknown[] = [];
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
          frames.push(frame);
          const named = namedChild.safeParse(frame).data?.child;
          if (named !== undefined) {
            descendants.push(named);
            childName ??= named;
            reported.fire();
          }
        },
        clock: realClock,
      }),
    runEndMs
  );
  const child = async () => {
    await owner.wait(reported.arrived, "PROCESS_WINDOWS_CHILD");
    return present(childName, "the child the program named");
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
/** 출력은 읽지 않은 글 그대로다. */
type LaunchEnd =
  | { kind: "missing" }
  | {
      kind: "ended";
      code: number | null;
      signal: string | null;
      stdout: string;
      stderr: string;
      stopped?: string;
    };

/** 제품처럼 PATHEXT를 함께 넘긴다. 없으면 cmd.exe가 자기 기본 차례로 확장자를 고른다. */
const launchEnvironment = (launch: Launch) => ({
  PATHEXT: process.env.PATHEXT,
  ...(launch.env ?? { PATH: process.env.PATH }),
});

async function throughSupervisor(launch: Launch): Promise<LaunchEnd> {
  await prepareSupervisorForTest();
  const limitMs = stageTierMs.step;
  const ran = await owner.within(
    acquireRun(
      owner,
      (signal) =>
        runTree({
          command: [launch.command],
          args: launch.args ?? [],
          cwd: launch.cwd,
          env: launchEnvironment(launch),
          limitMs,
          signal,
          maxOutputBytes: 1 << 20,
          overflow: "stop",
          clock: realClock,
        }),
      "the program started through the supervisor",
      { cap: ownedTreeRunCapMs(limitMs), endMs: ownedTreeRunEndMs }
    ),
    "TREE_RUN_END"
  );
  if (!ran.started) {
    if (isMissingProgram(ran.error)) return { kind: "missing" };
    throw ran.error;
  }
  return {
    kind: "ended",
    code: ran.code,
    signal: ran.signal,
    stdout: ran.stdout.toString("utf8"),
    stderr: ran.stderr.toString("utf8"),
    ...(ran.stopped && { stopped: ran.stopped }),
  };
}

const crossSpawnProgram = fileURLToPath(
  new URL("../../test-fixtures/cross-spawn-end.ts", import.meta.url)
);
const crossSpawnEnd = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("missing") }),
  z.strictObject({
    kind: z.literal("failed"),
    failures: z.array(
      z.strictObject({ code: z.string().optional(), message: z.string() })
    ),
  }),
  z.strictObject({
    kind: z.literal("ended"),
    code: z.number().nullable(),
    signal: z.string().nullable(),
    stdout: z.string(),
    stderr: z.string(),
  }),
]);

type BaselineDetail =
  | {
      code: "NOT_LAUNCHED";
      failures: Extract<
        z.infer<typeof crossSpawnEnd>,
        { kind: "failed" }
      >["failures"];
    }
  | { code: "NOT_TOLD"; exit: number | null; stderr: string };

/** 기준을 얻지 못했다: cross-spawn이 없는 프로그램과 다른 까닭으로 띄우지 못했거나, 기준 프로그램이 끝을 알리지 못했다. */
class BaselineFailure extends Error {
  override readonly name = "BaselineFailure";
  readonly code: BaselineDetail["code"];
  readonly detail: BaselineDetail;
  constructor(detail: BaselineDetail) {
    super(`cross-spawn gave no end to compare: ${JSON.stringify(detail)}`);
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * cross-spawn의 공개된 `spawn`이 띄운 결과. 프로그램을 찾고 명령줄을 만드는 규칙의 기준이다. 무엇을 띄울지는 그 규칙을 타지 않는 글자로
 * 건넨다.
 */
async function throughCrossSpawn(launch: Launch): Promise<LaunchEnd> {
  const { command, args = [], cwd } = launch;
  const asked = { command, args, cwd, env: launchEnvironment(launch) };
  const ran = await ownedTreeRun(
    owner,
    {
      command: [process.execPath, crossSpawnProgram],
      args: [Buffer.from(JSON.stringify(asked)).toString("base64")],
      cwd: process.cwd(),
      env: process.env,
      limitMs: stageTierMs.step,
    },
    "the program started through cross-spawn"
  );
  if (ran.code !== 0)
    throw new BaselineFailure({
      code: "NOT_TOLD",
      exit: ran.code,
      stderr: ran.stderr,
    });
  const end = crossSpawnEnd.parse(JSON.parse(ran.stdout));
  if (end.kind === "failed")
    throw new BaselineFailure({ code: "NOT_LAUNCHED", failures: end.failures });
  return end;
}

/** 두 길의 끝을 한 값으로 견준다. 어긋나면 종료 코드와 출력의 전문이 둘 다 보인다. */
const bothEnds = async (launch: Launch) => ({
  supervisor: await throughSupervisor(launch),
  crossSpawn: await throughCrossSpawn(launch),
});
const both = (end: LaunchEnd) => ({ supervisor: end, crossSpawn: end });
const printed = (value: object): LaunchEnd => ({
  kind: "ended",
  code: 0,
  signal: null,
  stdout: `${JSON.stringify(value)}\n`,
  stderr: "",
});

/** 보통 `.cmd`도 있는 그대로 넘기는 인수. */
const batchArguments = [
  "plain",
  "two words",
  'say "hi"',
  "back\\slash\\",
  "& | < > ^ % ! ( ) ;",
  "%PATH%",
  "",
  "한글 인수",
];
/** 첫 인수의 홀수 따옴표가 cmd.exe의 인용을 뒤집어, 보통 배치 파일의 `%*` 자리에서는 뒤의 `&`와 `|`가 명령을 가른다. */
const trickyArguments = ['one " quote', ...batchArguments];
/** cross-spawn은 cmd.exe를 거칠 때 따옴표 바로 앞의 역슬래시가 둘 이상이면 하나만 겹쳐 적어, 첫 인수가 그대로 가지 않는다. */
const directArguments = ['a\\\\"b', ...trickyArguments];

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
  // cmd.exe는 배치 파일을, 그리고 echo가 켜졌으면 출력할 폴더 이름도 콘솔의 code page로 다룬다. 그 값은 띄운 길마다 다를 수 있어
  // 파일에는 한글 폴더의 경로를 적지 않고 echo를 끈다.
  const batch = (label: string) =>
    `@echo off\r\n"${process.execPath}" "%~dp0${label.includes("/") ? "..\\" : ""}labelled.js" ${label} %*\r\n`;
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
  return { root };
}

/** npm이 설치하며 `node_modules/.bin`에 시작 파일을 적은 꾸러미. */
async function installedTool() {
  const root = await temp("babojubot-npm-");
  const tool = path.join(root, "tool");
  const manifest = {
    name: "printing-tool",
    version: "1.0.0",
    bin: "./print.js",
  };
  await owner.step("PROCESS_WINDOWS_IO", async () => {
    await mkdir(tool);
    await Promise.all([
      writeFile(path.join(root, "package.json"), "{}"),
      writeFile(path.join(tool, "package.json"), JSON.stringify(manifest)),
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
  return { root, bin: path.join(root, "node_modules", ".bin") };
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
    const command = path.join(root, "print.cmd");
    const { attempt, frames } = run("", {
      command: [command],
      args: batchArguments,
      cwd: root,
    });
    expect((await ended(attempt)).code).toBe(0);
    const received = { argv: batchArguments };
    expect(frames).toEqual([received]);
    expect(
      await throughCrossSpawn({ command, args: batchArguments, cwd: root })
    ).toEqual(printed(received));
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
    const received = { argv: args };
    expect(frames).toEqual([received]);
    expect(
      await throughCrossSpawn({
        command: "node",
        args: [path.join(root, "print.js"), ...args],
        cwd: root,
      })
    ).toEqual(printed(received));
  });

  // 프로그램을 찾고 명령줄을 만드는 규칙(process의 `windows-command.ts`)은 cross-spawn의 결과를 기준으로 삼는다.
  describe("finds and starts the same program as cross-spawn", () => {
    // 파일은 이 프로세스의 PATHEXT로 찾고, cmd.exe는 적은 이름을 받아 자식의 PATHEXT로 다시 고른다. 둘 다 여기서 정한 차례를 쓴다.
    beforeEach(() => {
      owner.restore(() => {
        vi.unstubAllEnvs();
      }, "restoring the environment");
      vi.stubEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD");
    });

    it.each<{ command: string; label: string; args: string[] }>([
      ...[
        { command: "ROOT\\shim.cmd", label: "shim.cmd" },
        { command: "ROOT\\shim", label: "shim.cmd" },
        { command: "ROOT\\old.bat", label: "old.bat" },
        { command: "shim.cmd", label: "shim.cmd" },
        { command: "shim", label: "shim.cmd" },
        { command: ".\\shim.cmd", label: "shim.cmd" },
        { command: "./shim", label: "shim.cmd" },
        { command: "sub/nested.cmd", label: "sub/nested.cmd" },
        { command: "sub\\..\\old", label: "old.bat" },
      ].map((row) => ({ ...row, args: batchArguments })),
      ...[
        { command: "ROOT\\script", label: "script" },
        { command: "ROOT\\script.mjs", label: "script.mjs" },
      ].map((row) => ({ ...row, args: directArguments })),
    ])("$command", async ({ command, label, args }) => {
      const { root } = await programs();
      expect(
        await bothEnds({
          command: command.replace("ROOT", root),
          args,
          cwd: root,
        })
      ).toEqual(both(printed({ label, argv: args, cwd: root })));
    });

    it.each([
      { problem: "split its command line", args: trickyArguments },
      { problem: "are not escaped right", args: directArguments },
    ])("a .cmd program whose arguments $problem", async ({ args }) => {
      const { root } = await programs();
      const ends = await bothEnds({ command: "shim.cmd", args, cwd: root });
      expect(ends).toEqual(both(ends.crossSpawn));
      expect(ends.crossSpawn.kind).toBe("ended");
    });

    it.each(["own.exe", "ROOT\\own.exe", "own.com", "ROOT\\own.com"])(
      "%s, a copy of a program, with its arguments as they are",
      async (command) => {
        const { root } = await programs();
        const name = path.win32.basename(command);
        await owner.step("PROCESS_WINDOWS_IO", () =>
          copyFile(process.execPath, path.join(root, name))
        );
        expect(
          await bothEnds({
            command: command.replace("ROOT", root),
            args: ["labelled.js", name, ...directArguments],
            cwd: root,
          })
        ).toEqual(
          both(printed({ label: name, argv: directArguments, cwd: root }))
        );
      }
    );

    describe.each(["PATH", "Path"])("on the child's own %s only", (name) => {
      it.each([
        { folders: ["ROOT\\sub", "ROOT\\other.dir"], label: "sub/placed.cmd" },
        {
          folders: ["ROOT\\other.dir", "ROOT\\sub"],
          label: "other/placed.bat",
        },
        { folders: ["", '"ROOT\\sub"'], label: "sub/placed.cmd" },
        { folders: ["sub"], label: "sub/placed.cmd" },
      ])("$folders", async ({ folders, label }) => {
        const { root } = await programs();
        const args = ["two words"];
        expect(
          await bothEnds({
            command: "placed",
            args,
            cwd: root,
            env: {
              [name]: [
                ...folders.map((folder) => folder.replace("ROOT", root)),
                process.env.PATH,
              ].join(path.delimiter),
            },
          })
        ).toEqual(both(printed({ label, argv: args, cwd: root })));
      });
    });

    describe.each([
      { extensions: ".COM;.EXE;.BAT;.CMD", first: "rival.bat" },
      { extensions: ".COM;.EXE;.CMD;.BAT", first: "rival.cmd" },
    ])(
      "with PATHEXT $extensions, among files that differ only in their extension",
      ({ extensions, first }) => {
        it.each([
          { command: "rival", from: ".", label: first },
          { command: "ROOT\\rival", from: ".", label: first },
          { command: "rival.bat", from: ".", label: "rival.bat" },
          { command: "rival.cmd", from: ".", label: "rival.cmd" },
          { command: "placed", from: "other.dir", label: "other/placed.bat" },
          {
            command: "ROOT\\other.dir\\placed",
            from: ".",
            label: "other/placed.bat",
          },
        ])("$command in $from", async ({ command, from, label }) => {
          vi.stubEnv("PATHEXT", extensions);
          const { root } = await programs();
          const cwd = path.join(root, from);
          expect(
            await bothEnds({ command: command.replace("ROOT", root), cwd })
          ).toEqual(both(printed({ label, argv: [], cwd })));
        });
      }
    );

    it.each([
      { command: "BIN\\printing-tool", onPath: false },
      { command: "BIN\\printing-tool.cmd", onPath: false },
      { command: "printing-tool", onPath: true },
    ])(
      "$command, the start file npm writes, with its arguments as they are",
      async ({ command, onPath }) => {
        const { root, bin } = await installedTool();
        expect(
          await bothEnds({
            command: command.replace("BIN", bin),
            args: trickyArguments,
            cwd: root,
            ...(onPath && {
              env: { PATH: [bin, process.env.PATH].join(path.delimiter) },
            }),
          })
        ).toEqual(both(printed({ argv: trickyArguments })));
      }
    );

    it("the start file npm writes when its arguments are not escaped right", async () => {
      const { root, bin } = await installedTool();
      const ends = await bothEnds({
        command: path.join(bin, "printing-tool"),
        args: directArguments,
        cwd: root,
      });
      expect(ends).toEqual(both(ends.crossSpawn));
      expect(ends.crossSpawn).toMatchObject({ kind: "ended", code: 0 });
    });

    it.each([
      "no-such-program",
      ".\\no-such-program.cmd",
      "ROOT\\no-such-program.exe",
    ])("nothing for %s, which is not there", async (command) => {
      const { root } = await programs();
      expect(
        await bothEnds({ command: command.replace("ROOT", root), cwd: root })
      ).toEqual(both({ kind: "missing" }));
    });

    it("cmd.exe's answer for a script whose interpreter is not there", async () => {
      const { root } = await programs();
      const ends = await bothEnds({ command: "lost", cwd: root });
      expect(ends).toEqual(both(ends.crossSpawn));
      expect(ends.crossSpawn).toMatchObject({
        kind: "ended",
        code: 1,
        stdout: "",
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
        `import { prepareSupervisor, realClock } from ${JSON.stringify(import.meta.resolve("@babojubot/process"))};
       import { startProcess } from ${JSON.stringify(url("start-process.ts"))};
       const supervisor = await prepareSupervisor({ clock: realClock });
       if (!supervisor.ok) throw supervisor;
       const program = ${JSON.stringify(
         `${lifelines.hold(programName, `console.log(JSON.stringify({ program: ${JSON.stringify(programName)} }));`)} ${left.script} setInterval(() => {}, 1000);`
       )};
       startProcess({
         clock: realClock,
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
        changed.prepare = prepareSupervisor({
          file: missing,
          clock: realClock,
        });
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
