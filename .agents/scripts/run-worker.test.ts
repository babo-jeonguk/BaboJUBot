// 남았는지는 번호(pid)가 아니라 그 명령이 쥔 연결로 본다(번호는 재사용된다).
// 시험은 worker의 준비(시험의 연결)를 본 뒤에만 시계를 옮긴다. 실제 시계로는 느린 실행기에서 worker가 준비되기 전에 한도가 와 다른 장면을 본다.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { failureCode } from "@babojubot/contracts";
import { acquireLifelines } from "@babojubot/process/lifelines";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  lifelineHolder,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { entryState, stageTierMs } from "@babojubot/process/test-support";
import type { Outcome } from "./worker-run.ts";
import {
  WorkerUsage,
  renderSummary,
  renderUsage,
  type WorkerUsageDetail,
} from "./run-worker.ts";

const script = fileURLToPath(new URL("./run-worker.ts", import.meta.url));
const clockScript = fileURLToPath(
  new URL("./test-fixtures/run-worker-clock.ts", import.meta.url)
);
const windows = process.platform === "win32";

function durationSecondsOf(stdout: string) {
  const lines = stdout
    .split("\n")
    .filter((line) => line.startsWith("duration: "));
  assert.equal(lines.length, 1, stdout);
  const [line] = lines;
  assert.ok(line !== undefined, stdout);
  const parsed = /^duration: (\d+)m(\d+)s$/.exec(line);
  assert.ok(parsed !== null, line);
  const seconds = Number(parsed[1]) * 60 + Number(parsed[2]);
  assert.ok(Number.isInteger(seconds) && seconds >= 0, line);
  return seconds;
}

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

/** `exit` 때는 출력이 아직 열려 있을 수 있어(Node 문서 child_process `'exit'`) 출력을 단언하기 전에 출력의 끝(`end`)까지 확인한다. */
function runner(
  owner: TieredOwner,
  f: Awaited<ReturnType<typeof fixture>>,
  limitMinutes: number,
  brief?: string[],
  { entry = "clock" }: { entry?: "clock" | "product" } = {}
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
  let stdoutText = "";
  let stderrText = "";
  stdout.on("data", (chunk) => {
    output += chunk;
    stdoutText += chunk;
  });
  stderr.on("data", (chunk) => {
    output += chunk;
    stderrText += chunk;
  });
  const closed = owner.observe(child, "close");
  return {
    child,
    output: () => output,
    stdout: () => stdoutText,
    stderr: () => stderrText,
    advance: (ms: number) => {
      assert.equal(entry, "clock", "the product entry runs on the real clock");
      child.send({ advance: ms });
    },
    ended: async () => {
      const [code, signal] = await owner.wait(closed, "SCRIPT_CHILD_EXIT");
      return { code, signal };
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
    const missing = path.join(dir, "missing.md");
    const cases: [shape: string, args: string[], detail: WorkerUsageDetail][] =
      [
        [
          "no --out",
          ["--model", "m", "--title", "t", "--message", "hi"],
          { code: "REQUIRED_MISSING" },
        ],
        [
          "a name without a value",
          [...base, "--message"],
          { code: "BAD_ARGUMENT", argument: "--message" },
        ],
        [
          "both --brief and --message",
          [...base, "--brief", brief, "--message", "hi"],
          { code: "BRIEF_CHOICE" },
        ],
        ["neither --brief nor --message", base, { code: "BRIEF_CHOICE" }],
        [
          "a missing brief file",
          [...base, "--brief", missing],
          { code: "BRIEF_NOT_FOUND", file: missing },
        ],
        [
          "a repeated argument",
          [...base, "--message", "a", "--message", "b"],
          { code: "GIVEN_TWICE", name: "message" },
        ],
        [
          "an unknown argument",
          [...base, "--message", "hi", "--nope", "x"],
          { code: "BAD_ARGUMENT", argument: "--nope" },
        ],
        ...["constructor", "toString", "__proto__", "hasOwnProperty"].map(
          (name): [string, string[], WorkerUsageDetail] => [
            `the inherited name ${name}`,
            [...base, "--message", "hi", `--${name}`, "x"],
            { code: "BAD_ARGUMENT", argument: `--${name}` },
          ]
        ),
      ];
    for (const [shape, args, detail] of cases) {
      const result = spawnSync(process.execPath, [script, ...args], {
        encoding: "utf8",
        timeout: stageTierMs.step,
        killSignal: "SIGKILL",
        env: { ...process.env, PATH: "" },
      });
      if (result.error) throw result.error;
      assert.deepEqual(
        {
          status: result.status,
          signal: result.signal,
          stdout: result.stdout,
          stderr: result.stderr,
        },
        { status: 1, signal: null, stdout: "", stderr: renderUsage(detail) },
        shape
      );
      assert.equal(entryState(out), "absent", `${shape}: started a worker`);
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
      assert.deepEqual(
        await run.ended(),
        { code: 0, signal: null },
        run.output()
      );
      assert.equal(run.stderr(), "", run.output());
      assert.equal(
        run.stdout(),
        renderSummary({
          status: { code: "FINISHED" },
          model: "fake/model",
          session: "ses_fake",
          attempts: 1,
          durationSeconds: durationSecondsOf(run.stdout()),
          steps: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0 },
          unreadableSteps: 0,
          written: [],
          denied: [],
          errors: [],
          unreadable: [],
          out: path.join(f.dir, "out.jsonl"),
          errFile: path.join(f.dir, "out.err"),
          report: "",
        }),
        `${kind}: ${run.output()}`
      );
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
    assert.deepEqual(
      await run.ended(),
      { code: 2, signal: null },
      run.output()
    );
    assert.equal(run.stderr(), "");
    assert.equal(
      run.stdout(),
      renderSummary({
        status: { code: "ERROR_EVENTS" },
        model: "fake/model",
        session: "ses_summary",
        attempts: 1,
        durationSeconds: 0,
        steps: 2,
        tokens: { input: 10, output: 5, reasoning: 2, cacheRead: 7 },
        unreadableSteps: 1,
        written: ["src/a.ts", "src/b.ts", outside],
        denied: ["bash: rm -rf x"],
        errors: ["rate limited", '{"name":"Unknown"}', "(no error body)"],
        unreadable: [
          "2 lines not a JSON object",
          "1 tool_use without a tool and its state",
          "1 text without text",
          "1 error without its error",
        ],
        out: path.join(f.dir, "out.jsonl"),
        errFile: path.join(f.dir, "out.err"),
        report: "final report",
      })
    );
  }
);

// 파이프 버퍼보다 훨씬 큰 지침(8MB)을 읽지 않고 곧바로 끝나는 worker에 보내면 쓰기는 상대가 닫혀 반드시 실패한다(EPIPE 등).
const bigBrief = "지침 한 줄입니다.\n".repeat(400_000);

// 도구가 만나는 쓰기 실패와 같은 실패를 직접 일으켜 플랫폼이 정한 errno를 얻는다. 쓰기가 성공하면 그 자리에서 실패한다.
async function briefWriteErrno(owner: TieredOwner) {
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["-e", ""], {
      stdio: ["pipe", "ignore", "ignore"],
    })
  );
  const { stdin } = child;
  assert.ok(stdin, "the child's standard input is not piped");
  const error = await owner.step(
    "SCRIPT_CHILD_INPUT_REFUSED",
    () =>
      new Promise<Error | undefined>((resolve) => {
        stdin.on("error", resolve);
        stdin.end(bigBrief, (failed?: Error | null) =>
          resolve(failed ?? undefined)
        );
      })
  );
  assert.ok(error, "writing to a child that read nothing did not fail");
  return failureCode(error);
}

/** 단계를 남기지 않은 실행의 요약 전체(가짜 worker는 단계·토큰·파일을 남기지 않는다). */
const stepFreeSummary = (
  f: { dir: string },
  status: Outcome,
  attempts: number,
  durationSeconds: number
) =>
  renderSummary({
    status,
    model: "fake/model",
    session: "",
    attempts,
    durationSeconds,
    steps: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0 },
    unreadableSteps: 0,
    written: [],
    denied: [],
    errors: [],
    unreadable: [],
    out: path.join(f.dir, "out.jsonl"),
    errFile: path.join(f.dir, "out.err"),
    report: "",
  });

ownedTest(
  "a runner whose brief cannot be sent ends with exit code 4 and the reason, not as an error event",
  "process",
  async (owner) => {
    const f = await fixture(owner, { skipInput: "1,2" });
    const brief = path.join(f.dir, "brief.md");
    writeFileSync(brief, bigBrief);
    const errno = await briefWriteErrno(owner);
    const run = runner(owner, f, 10, ["--brief", brief]);
    assert.deepEqual(
      await run.ended(),
      { code: 4, signal: null },
      run.output()
    );
    assert.equal(run.stderr(), "", run.output());
    const status: Outcome = {
      code: "BRIEF_UNSENT",
      send: { code: "WRITE_FAILED", errno },
    };
    assert.equal(run.stdout(), stepFreeSummary(f, status, 2, 0), run.output());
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
    assert.deepEqual(
      await run.ended(),
      { code: 0, signal: null },
      run.output()
    );
    assert.equal(run.stderr(), "", run.output());
    assert.equal(
      run.stdout(),
      renderSummary({
        status: { code: "FINISHED" },
        model: "fake/model",
        session: "ses_fake",
        attempts: 2,
        durationSeconds: 0,
        steps: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0 },
        unreadableSteps: 0,
        written: [],
        denied: [],
        errors: [],
        unreadable: [],
        out: path.join(f.dir, "out.jsonl"),
        errFile: path.join(f.dir, "out.err"),
        report: "",
      }),
      run.output()
    );
    const calls = readFileSync(f.calls, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(calls, [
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
        input: bigBrief,
      },
    ]);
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
    const errno = await briefWriteErrno(owner);
    const run = runner(owner, f, 10, ["--brief", brief]);
    await f.lifelines.connected("ready");
    run.advance(10 * 60_000);
    assert.deepEqual(
      await run.ended(),
      { code: 4, signal: null },
      run.output()
    );
    assert.equal(run.stderr(), "", run.output());
    const status: Outcome = {
      code: "BRIEF_UNSENT",
      send: { code: "WRITE_FAILED", errno },
    };
    assert.equal(
      run.stdout(),
      stepFreeSummary(f, status, 1, 600),
      run.output()
    );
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
    assert.deepEqual(
      await run.ended(),
      { code: 4, signal: null },
      run.output()
    );
    assert.equal(run.stderr(), "", run.output());
    assert.equal(
      run.stdout(),
      stepFreeSummary(f, { code: "LIMIT", limitMs: 600_000 }, 1, 600),
      run.output()
    );
    assert.equal(readFileSync(f.launches, "utf8"), "launch\n");
  }
);

ownedTest(
  "a worker stopped at --limit leaves no command that ignores SIGTERM",
  "process",
  async (owner) => {
    const f = await fixture(owner, { stubborn: true });
    const run = runner(owner, f, 10);
    await f.lifelines.connected("stubborn");
    run.advance(10 * 60_000);
    assert.deepEqual(
      await run.ended(),
      { code: 4, signal: null },
      run.output()
    );
    assert.equal(run.stderr(), "", run.output());
    assert.equal(
      run.stdout(),
      stepFreeSummary(f, { code: "LIMIT", limitMs: 600_000 }, 1, 600),
      run.output()
    );
    await f.lifelines.closed("stubborn");
  }
);

ownedTest(
  "a worker stopped at --limit leaves no command that moved to a new session",
  "process",
  async (owner) => {
    const f = await fixture(owner, { moved: true });
    const run = runner(owner, f, 10);
    await f.lifelines.connected("moved");
    run.advance(10 * 60_000);
    assert.deepEqual(
      await run.ended(),
      { code: 4, signal: null },
      run.output()
    );
    assert.equal(run.stderr(), "", run.output());
    assert.equal(
      run.stdout(),
      stepFreeSummary(f, { code: "LIMIT", limitMs: 600_000 }, 1, 600),
      run.output()
    );
    await f.lifelines.closed("moved");
  }
);

// Windows는 runner가 받아 처리할 수 있는 신호를 보낼 수 없다(신호는 곧 강제 종료다).
ownedTest(
  "a runner stopped by a signal leaves no command that ignores SIGTERM",
  "process",
  async (owner) => {
    const f = await fixture(owner, { stubborn: true });
    const run = runner(owner, f, 10);
    await f.lifelines.connected("stubborn");
    run.child.kill("SIGTERM");
    assert.deepEqual(
      await run.ended(),
      { code: 128 + 15, signal: null },
      run.output()
    );
    assert.equal(run.stderr(), "", run.output());
    assert.equal(
      run.stdout(),
      stepFreeSummary(f, { code: "SIGNAL", signal: "SIGTERM" }, 1, 0),
      run.output()
    );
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
    assert.deepEqual(await run.ended(), { code: null, signal: "SIGKILL" });
    assert.equal(run.stdout(), "");
    assert.equal(run.stderr(), "");
    await f.lifelines.closed("stubborn");
  }
);

const usage =
  "usage: run-worker.ts --model <provider/model> --title <title> --out <file.jsonl>\n  (--brief <file> | --message <text>) [--session <sessionID>] [--start-check <seconds>]\n  [--limit <minutes>]";

const usageLines: {
  [code in WorkerUsageDetail["code"]]: {
    detail: Extract<WorkerUsageDetail, { code: code }>;
    text: string;
  };
} = {
  BAD_ARGUMENT: {
    detail: { code: "BAD_ARGUMENT", argument: "--message" },
    text: "bad argument: --message",
  },
  GIVEN_TWICE: {
    detail: { code: "GIVEN_TWICE", name: "message" },
    text: "--message given twice",
  },
  REQUIRED_MISSING: {
    detail: { code: "REQUIRED_MISSING" },
    text: "--model, --title and --out are required",
  },
  BRIEF_NOT_FOUND: {
    detail: { code: "BRIEF_NOT_FOUND", file: "brief.md" },
    text: "brief not found: brief.md",
  },
  BRIEF_CHOICE: {
    detail: { code: "BRIEF_CHOICE" },
    text: "give exactly one of --brief and --message",
  },
  START_CHECK_INVALID: {
    detail: { code: "START_CHECK_INVALID" },
    text: "--start-check must be a positive number of seconds",
  },
  LIMIT_INVALID: {
    detail: { code: "LIMIT_INVALID" },
    text: "--limit must be a positive number of minutes",
  },
};

test("renders each worker usage refusal as its reason and the usage line", () => {
  const entries = Object.values(usageLines);
  for (const { detail, text } of entries) {
    assert.equal(renderUsage(detail), `${text}\n${usage}\n`, detail.code);
    const refused = new WorkerUsage(detail);
    assert.equal(refused.name, "WorkerUsage");
    assert.equal(refused.message, text, detail.code);
    assert.equal(refused.code, detail.code);
    assert.deepEqual(refused.detail, detail);
  }
  const texts = entries.map(({ text }) => text);
  assert.equal(new Set(texts).size, texts.length);
});
