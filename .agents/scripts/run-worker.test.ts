// 남았는지는 번호(pid)가 아니라 그 명령이 쥔 연결로 본다(번호는 재사용된다).
// 시험은 worker의 준비(시험의 연결)를 본 뒤에만 시계를 옮긴다. 실제 시계로는 느린 실행기에서 worker가 준비되기 전에 한도가 와 다른 장면을 본다.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireLifelines } from "@babojubot/process/lifelines";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  lifelineHolder,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { stageTierMs, treeStopMs } from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** runner 프로세스의 끝. */
    RUN_WORKER_EXIT: Record<string, never>;
    /** runner와 그 출력을 물려받은 자손이 모두 끝나 출력이 닫히기까지. */
    RUN_WORKER_OUTPUT_END: Record<string, never>;
  }
}

const script = fileURLToPath(new URL("./run-worker.ts", import.meta.url));
const clockScript = fileURLToPath(
  new URL("./test-fixtures/run-worker-clock.ts", import.meta.url)
);
const windows = process.platform === "win32";

// FAKE_STUBBORN·FAKE_MOVED의 명령은 SIGTERM 무시를 설치한 뒤 받은 코드로 시험의 연결을 쥐므로, 연결이 열렸으면 무시가 설치된 것이다.
// FAKE_MOVED는 Claude Code·Codex의 셸 명령처럼 새 세션(detached)으로 그룹을 빠져나간다.
const fakeOpencode = `import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(process.env.FAKE_OPENCODE_LAUNCHES, "launch\\n");
const launch = readFileSync(process.env.FAKE_OPENCODE_LAUNCHES, "utf8").split("\\n").filter(Boolean).length;
if ((process.env.FAKE_SKIP_INPUT ?? "").split(",").includes(String(launch))) process.exit(0);
// opencode run처럼 인수에 지침이 없으면 표준 입력 전체를 지침으로 읽는다. 받은 인수와 표준 입력을 한 줄(JSON)로 남긴다.
let input = "";
process.stdin.setEncoding("utf8");
if (!process.env.FAKE_IGNORE_INPUT) process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  appendFileSync(process.env.FAKE_OPENCODE_CALLS, JSON.stringify({ args: process.argv.slice(2), input }) + "\\n");
  if (process.env.FAKE_SESSION) {
    console.log(JSON.stringify({ type: "step_start", sessionID: "ses_fake" }));
    process.exit(0);
  }
  if (process.env.FAKE_EVENTS) {
    for (const line of JSON.parse(process.env.FAKE_EVENTS)) console.log(line);
    process.exit(0);
  }
});
const command = (code) =>
  \`process.on("SIGTERM", () => {}); \${code} setInterval(() => {}, 1000);\`;
if (process.env.FAKE_STUBBORN)
  spawn(process.execPath, ["-e", command(process.env.FAKE_STUBBORN)], { stdio: "ignore" });
if (process.env.FAKE_MOVED)
  spawn(process.execPath, ["-e", command(process.env.FAKE_MOVED)], { stdio: "ignore", detached: true }).unref();
if (process.env.FAKE_READY) (0, eval)(process.env.FAKE_READY);
setInterval(() => {}, 1000);
`;

async function fixture(
  owner: TieredOwner,
  {
    stubborn = false,
    moved = false,
    ready = false,
    skipInput = "",
    session = false,
    ignoreInput = false,
    events,
  }: {
    stubborn?: boolean;
    moved?: boolean;
    ready?: boolean;
    skipInput?: string;
    session?: boolean;
    ignoreInput?: boolean;
    events?: string[];
  } = {}
) {
  const dir = await owner.within(
    owner.make("babojubot-run-worker-"),
    "SCRIPT_TEST_FOLDER"
  );
  const lifelines = await acquireLifelines(owner);
  writeFileSync(path.join(dir, "opencode.mjs"), fakeOpencode);
  if (windows)
    writeFileSync(
      path.join(dir, "opencode.cmd"),
      `@"${process.execPath}" "%~dp0opencode.mjs" %*\r\n`
    );
  else {
    writeFileSync(
      path.join(dir, "opencode"),
      `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "opencode.mjs")}" "$@"\n`
    );
    chmodSync(path.join(dir, "opencode"), 0o755);
  }
  const launches = path.join(dir, "launches");
  writeFileSync(launches, "");
  const calls = path.join(dir, "calls");
  writeFileSync(calls, "");
  const commands = { stubborn, moved };
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${dir}${path.delimiter}${process.env.PATH}`,
    FAKE_OPENCODE_LAUNCHES: launches,
    FAKE_OPENCODE_CALLS: calls,
    ...(ready ? { FAKE_READY: lifelines.hold("ready") } : {}),
    ...(skipInput ? { FAKE_SKIP_INPUT: skipInput } : {}),
    ...(session ? { FAKE_SESSION: "1" } : {}),
    ...(ignoreInput ? { FAKE_IGNORE_INPUT: "1" } : {}),
    ...(events ? { FAKE_EVENTS: JSON.stringify(events) } : {}),
  };
  for (const [name, wanted] of Object.entries(commands)) {
    if (!wanted) continue;
    const holder = lifelineHolder(
      lifelines,
      name,
      path.join(dir, `${name}.pid`)
    );
    env[`FAKE_${name.toUpperCase()}`] = holder.code;
    // 연결이 열려 있을 때만 그 번호의 프로세스가 아직 그 명령이라 끈다. 끈 명령의 끝은 그 연결의 닫힘으로 확인한다.
    owner.acquire(
      () => holder,
      async (held, deadline) => {
        if (!(lifelines.names().includes(name) && lifelines.open(name))) return;
        await held.end(deadline);
      },
      `the leftover ${name} command`
    );
  }
  return {
    dir,
    launches,
    calls,
    lifelines,
    args: (limitMinutes: number, brief = ["--message", "hi"]) => [
      "--model",
      "fake/model",
      "--title",
      "limit test",
      "--out",
      path.join(dir, "out.jsonl"),
      ...brief,
      "--limit",
      String(limitMinutes),
      // 세션 확인(1시간)은 이 시험들에서 오지 않는다. 시험이 옮기는 시계는 한도까지만 옮긴다.
      "--start-check",
      "3600",
    ],
    env,
  };
}

/**
 * `exit` 때는 출력이 아직 열려 있을 수 있어(Node 문서 child_process `'exit'`) 출력을 단언하기 전에 출력의 끝(`end`)까지 확인한다.
 * SIGTERM을 무시하는 worker 트리를 runner가 끄는 시험(`stopsTree`)은 그 끄기(유예 뒤 강제 끝)의 상한까지 runner의 끝을 기다린다.
 */
function runner(
  owner: TieredOwner,
  f: Awaited<ReturnType<typeof fixture>>,
  limitMinutes: number,
  brief?: string[],
  {
    entry = "clock",
    stopsTree = false,
  }: { entry?: "clock" | "product"; stopsTree?: boolean } = {}
) {
  // 두 진입점 모두 IPC 통로를 둔다. 제품 진입점은 통로를 듣지 않는다(시계를 옮기는 메시지는 보내지 않는다).
  const child = owner.ownChild(() =>
    spawn(
      process.execPath,
      [
        entry === "clock" ? clockScript : script,
        ...f.args(limitMinutes, brief),
      ],
      { env: f.env, stdio: ["ignore", "pipe", "pipe", "ipc"] }
    )
  );
  const { stdout, stderr } = child;
  assert.ok(stdout && stderr, "the runner's output is not piped");
  let output = "";
  stdout.on("data", (chunk) => (output += chunk));
  stderr.on("data", (chunk) => (output += chunk));
  const exited = owner.observe(child, "exit");
  const outputEnded = owner.observe(
    Promise.all([once(stdout, "end"), once(stderr, "end")]),
    "the runner output end"
  );
  return {
    child,
    output: () => output,
    advance: (ms: number) => {
      assert.equal(entry, "clock", "the product entry runs on the real clock");
      child.send({ advance: ms });
    },
    ended: async () => {
      const [code] = await owner.wait(
        exited,
        "RUN_WORKER_EXIT",
        stopsTree ? { cap: treeStopMs } : {}
      );
      await owner.wait(outputEnded, "RUN_WORKER_OUTPUT_END");
      return code;
    },
  };
}

// PATH를 비워, 확인을 지나가더라도 opencode를 띄울 수 없게 한다.
ownedTest(
  "a runner refuses missing, repeated, conflicting and unknown arguments before it starts anything",
  "process",
  async (owner) => {
    const dir = await owner.within(
      owner.make("babojubot-run-worker-args-"),
      "SCRIPT_TEST_FOLDER"
    );
    const out = path.join(dir, "out.jsonl");
    const brief = path.join(dir, "brief.md");
    writeFileSync(brief, "brief\n");
    const base = ["--model", "fake/model", "--title", "t", "--out", out];
    const cases: [shape: string, args: string[], message: RegExp][] = [
      [
        "no --out",
        ["--model", "m", "--title", "t", "--message", "hi"],
        /^--model, --title and --out are required$/m,
      ],
      [
        "a name without a value",
        [...base, "--message"],
        /^bad argument: --message$/m,
      ],
      [
        "both --brief and --message",
        [...base, "--brief", brief, "--message", "hi"],
        /^give exactly one of --brief and --message$/m,
      ],
      [
        "neither --brief nor --message",
        base,
        /^give exactly one of --brief and --message$/m,
      ],
      [
        "a missing brief file",
        [...base, "--brief", path.join(dir, "missing.md")],
        /^brief not found: .*missing\.md$/m,
      ],
      [
        "a repeated argument",
        [...base, "--message", "a", "--message", "b"],
        /^--message given twice$/m,
      ],
      [
        "an unknown argument",
        [...base, "--message", "hi", "--nope", "x"],
        /^bad argument: --nope$/m,
      ],
      ...["constructor", "toString", "__proto__", "hasOwnProperty"].map(
        (name): [string, string[], RegExp] => [
          `the inherited name ${name}`,
          [...base, "--message", "hi", `--${name}`, "x"],
          new RegExp(`^bad argument: --${name}$`, "m"),
        ]
      ),
    ];
    for (const [shape, args, message] of cases) {
      const result = spawnSync(process.execPath, [script, ...args], {
        encoding: "utf8",
        timeout: stageTierMs.step,
        killSignal: "SIGKILL",
        env: { ...process.env, PATH: "" },
      });
      if (result.error) throw result.error;
      assert.equal(result.signal, null, `${shape}: ${result.stderr}`);
      assert.equal(result.status, 1, `${shape}: ${result.stderr}`);
      assert.match(result.stderr, message, shape);
      assert.match(result.stderr, /^usage: run-worker\.ts /m, shape);
      assert.equal(existsSync(out), false, `${shape}: started a worker`);
    }
  }
);

// cmd.exe는 인수를 첫 줄바꿈에서 끊으므로(npm으로 설치한 opencode의 .cmd, 이 시험의 가짜) 여러 줄 지침이 인수로 가면 첫 줄만 닿는다.
ownedTest(
  "a runner sends a multi-line brief on the worker's standard input, not as an argument",
  "process",
  async (owner) => {
    const text = '첫 줄\n둘째 줄\n\n  들여 쓴 줄 "따옴표" & | %PATH%\n';
    for (const kind of ["--brief", "--message"]) {
      // 가짜는 지침을 끝까지 읽고 세션을 알린 뒤 스스로 끝나므로, 실제 시계의 세션 확인(1시간)·한도(10분)는 그 전에 오지 않는다.
      const f = await fixture(owner, { session: true });
      const brief = path.join(f.dir, "brief.md");
      writeFileSync(brief, text);
      const args = kind === "--brief" ? [kind, brief] : [kind, text];
      const run = runner(owner, f, 10, args, { entry: "product" });
      assert.equal(await run.ended(), 0, run.output());
      assert.match(run.output(), /^status: finished$/m);
      const calls = readFileSync(f.calls, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        calls,
        [
          {
            args: [
              "run",
              "--agent",
              "dev-worker",
              "--standalone",
              "--auto",
              "--format",
              "json",
              "-m",
              "fake/model",
              "--title",
              "limit test",
            ],
            input: text,
          },
        ],
        `${kind}: ${run.output()}`
      );
    }
  }
);

ownedTest(
  "a runner summarizes the session, written files, denials, tokens, errors and the final report from the worker's events",
  "process",
  async (owner) => {
    const inside = path.join(process.cwd(), "src", "a.ts");
    const outside = path.join(tmpdir(), "babojubot-elsewhere", "c.ts");
    const events = [
      { type: "step_start", sessionID: "ses_summary" },
      {
        type: "tool_use",
        part: {
          tool: "edit",
          // opencode는 그 시스템의 경로로 알린다(Windows는 역슬래시). runner의 작업 폴더는 이 시험의 작업 폴더다.
          state: { status: "completed", input: { filePath: inside } },
        },
      },
      {
        type: "tool_use",
        part: {
          tool: "write",
          state: { status: "completed", input: { path: "src/b.ts" } },
        },
      },
      {
        type: "tool_use",
        part: {
          tool: "write",
          state: { status: "completed", input: { filePath: outside } },
        },
      },
      {
        type: "tool_use",
        part: {
          tool: "edit",
          state: { status: "error", input: { filePath: "src/c.ts" } },
        },
      },
      {
        type: "tool_use",
        part: {
          tool: "bash",
          state: {
            status: "error",
            error: "Permission denied",
            input: { command: "rm -rf x" },
          },
        },
      },
      {
        type: "step_finish",
        part: {
          tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 7 } },
        },
      },
      { type: "step_finish", part: { tokens: { input: "1", output: 1 } } },
      { type: "tool_use", part: { tool: "edit" } },
      { type: "error", error: { message: "rate limited" } },
      { type: "error", error: { name: "Unknown" } },
      { type: "error" },
      { type: "text", part: { text: "first" } },
      { type: "text", part: { text: "final report" } },
      { type: "text", part: {} },
    ].map((event) => JSON.stringify(event));
    const f = await fixture(owner, {
      events: [...events, "not JSON", "[1, 2]"],
    });
    const run = runner(owner, f, 10);
    assert.equal(await run.ended(), 2, run.output());
    const summary = run
      .output()
      .slice(0, run.output().indexOf("\n--- final report ---"));
    for (const line of [
      "status: error",
      "session: ses_summary",
      "attempts: 1",
      "steps: 2  tokens: in 10 out 5 reasoning 2 cache-read 7 (unreadable in 1 step)",
      `written: src/a.ts, src/b.ts, ${outside}`,
      "denied: bash: rm -rf x",
      'errors: rate limited | {"name":"Unknown"} | (no error body)',
      "unreadable: 2 lines not a JSON object, 1 tool_use without a tool and its state, 1 text without text, 1 error without its error",
    ])
      assert.ok(summary.split("\n").includes(line), `${line}\n${run.output()}`);
    assert.match(run.output(), /--- final report ---\nfinal report\n?$/);
  }
);

// 파이프 버퍼보다 훨씬 큰 지침(8MB)을 읽지 않고 곧바로 끝나는 worker에 보내면 쓰기는 상대가 닫혀 반드시 실패한다(EPIPE 등).
const bigBrief = "지침 한 줄입니다.\n".repeat(400_000);

ownedTest(
  "a runner whose brief cannot be sent ends with exit code 4 and the reason, not as an error event",
  "process",
  async (owner) => {
    const f = await fixture(owner, { skipInput: "1,2" });
    const brief = path.join(f.dir, "brief.md");
    writeFileSync(brief, bigBrief);
    const run = runner(owner, f, 10, ["--brief", brief]);
    assert.equal(await run.ended(), 4, run.output());
    assert.match(run.output(), /^status: could not send the brief: \S+$/m);
    assert.match(run.output(), /^attempts: 2$/m);
    assert.match(run.output(), /^errors: -$/m);
  }
);

ownedTest(
  "a runner whose first attempt could not take the brief finishes when the second attempt takes it",
  "process",
  async (owner) => {
    const f = await fixture(owner, { skipInput: "1", session: true });
    const brief = path.join(f.dir, "brief.md");
    writeFileSync(brief, bigBrief);
    const run = runner(owner, f, 10, ["--brief", brief]);
    assert.equal(await run.ended(), 0, run.output());
    assert.match(run.output(), /^status: finished$/m);
    assert.match(run.output(), /^attempts: 2$/m);
    assert.match(run.output(), /^errors: -$/m);
    assert.match(run.output(), /^unreadable: -$/m);
    assert.ok(
      run
        .output()
        .split("\n")
        .includes("steps: 0  tokens: in 0 out 0 reasoning 0 cache-read 0"),
      run.output()
    );
    const calls = readFileSync(f.calls, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].input, bigBrief);
  }
);

// 끄기가 트리의 끝을 확인하면 읽을 쪽이 남지 않아 보류된 쓰기는 반드시 실패로 끝난다.
// 끄기 확인이 실패하는 쪽은 실제 프로세스로 만들 수 없어(SIGKILL 뒤에도 끝나지 않는 트리) worker-run.test.ts의 대역으로 본다.
ownedTest(
  "a runner whose brief is still being written to a live worker at --limit ends with exit code 4 and the reason",
  "process",
  async (owner) => {
    const f = await fixture(owner, { ignoreInput: true, ready: true });
    const brief = path.join(f.dir, "brief.md");
    writeFileSync(brief, bigBrief);
    const run = runner(owner, f, 10, ["--brief", brief]);
    await f.lifelines.connected("ready");
    run.advance(10 * 60_000);
    assert.equal(await run.ended(), 4, run.output());
    assert.match(run.output(), /^status: could not send the brief: \S+$/m);
    assert.match(run.output(), /^attempts: 1$/m);
    assert.equal(readFileSync(f.launches, "utf8"), "launch\n");
  }
);

ownedTest(
  "a worker that reaches --limit is not launched again and ends with exit code 4",
  "process",
  async (owner) => {
    const f = await fixture(owner, { ready: true });
    const run = runner(owner, f, 10);
    await f.lifelines.connected("ready");
    run.advance(10 * 60_000);
    assert.equal(await run.ended(), 4, run.output());
    assert.match(run.output(), /^status: stopped after the 10-minute limit$/m);
    assert.match(run.output(), /^attempts: 1$/m);
    assert.equal(readFileSync(f.launches, "utf8"), "launch\n");
  }
);

ownedTest(
  "a worker stopped at --limit leaves no command that ignores SIGTERM",
  "process",
  async (owner) => {
    const f = await fixture(owner, { stubborn: true });
    const run = runner(owner, f, 10, undefined, { stopsTree: true });
    await f.lifelines.connected("stubborn");
    run.advance(10 * 60_000);
    assert.equal(await run.ended(), 4, run.output());
    await f.lifelines.closed("stubborn");
  }
);

ownedTest(
  "a worker stopped at --limit leaves no command that moved to a new session",
  "process",
  async (owner) => {
    const f = await fixture(owner, { moved: true });
    const run = runner(owner, f, 10, undefined, { stopsTree: true });
    await f.lifelines.connected("moved");
    run.advance(10 * 60_000);
    assert.equal(await run.ended(), 4, run.output());
    await f.lifelines.closed("moved");
  }
);

// Windows는 runner가 받아 처리할 수 있는 신호를 보낼 수 없다(신호는 곧 강제 종료다).
ownedTest(
  "a runner stopped by a signal leaves no command that ignores SIGTERM",
  "process",
  async (owner) => {
    const f = await fixture(owner, { stubborn: true });
    const run = runner(owner, f, 10, undefined, { stopsTree: true });
    await f.lifelines.connected("stubborn");
    run.child.kill("SIGTERM");
    assert.equal(await run.ended(), 128 + 15, run.output());
    await f.lifelines.closed("stubborn");
  },
  { skip: windows ? "Windows cannot send a signal the runner handles" : false }
);

// runner가 강제로 끝나도 감독 실행기가 제어 통로의 끝을 보고 worker의 트리(Linux·macOS는 그룹, Windows는 묶음)를 끈다.
// 새 세션으로 나간 명령은 이 길에 닿지 않는다(제품의 재시작 복구가 표식으로 끈다).
ownedTest(
  "a runner that is killed leaves no worker",
  "process",
  async (owner) => {
    const f = await fixture(owner, { stubborn: true });
    const run = runner(owner, f, 10);
    await f.lifelines.connected("stubborn");
    run.child.kill("SIGKILL");
    await run.ended();
    await f.lifelines.closed("stubborn");
  }
);
