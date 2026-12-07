// run-worker가 worker를 끄는 경로(#255 리뷰 SPEC-1·SPEC-3, #262). 시간 한도(--limit)는 worker 호출 전체의 상한이라 닿으면 다시
// 띄우지 않고 종료 코드 4로 끝난다. worker는 제품의 공용 실행으로 띄우고 그 트리의 끄기로 끝내므로, SIGTERM을 무시하는 하위 명령도,
// 새 세션으로 빠져나간 명령도, Windows에서 대표가 먼저 끝나 남은 명령도 남지 않는다. 남았는지는 번호(pid)가 아니라 그 명령이 쥔
// 연결로 본다(번호는 재사용된다, #259).
// 실제 모델은 부르지 않고, PATH 맨 앞의 가짜 opencode가 세션 없이 멈춰 있다.
// runner는 시험용 진입점(test-fixtures/run-worker-clock.ts)으로 띄워 세션 확인·한도를 시험이 옮기는 시계로 잰다. 시험은 worker의
// 준비(시험의 연결)를 본 뒤에만 시계를 옮긴다. 실제 시계로는 느린 실행기에서 worker가 준비되기 전에 한도가 와 시험이 다른 장면을
// 보았다(#286 항목 33). 제품 진입점(실제 시계)은 인수 확인과 여러 줄 지침 시험이 띄운다.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { acquireLifelines } from "@babojubot/process/lifelines";
import {
  awaitedLater,
  folderMakeMs,
  killUnlessGone,
  withOwner,
  type ResourceOwner,
} from "@babojubot/process/test-cleanup";
import {
  outerMarginMs,
  treeStopMs,
  within,
} from "@babojubot/process/test-support";
import { maxAttempts } from "./worker-run.ts";

/** 시험이 끝날 때 끈 남은 명령이 끝나기(그 연결이 닫히기)를 기다리는 상한. */
const leftoverEndMs = 10_000;
/**
 * runner가 끝나기를 기다리는 상한. 시도마다(최대 `maxAttempts`) 가짜 worker의 트리를 끄고(`tree.stop()`, 상한 합 `treeStopMs`) 그 뒤에
 * 끝난다. 가짜 worker는 곧 끝나거나 시험이 시계를 옮겨 멈추게 하므로 그 실행 몫은 여유(`outerMarginMs`)에 든다.
 */
const runnerEndMs = maxAttempts * treeStopMs + outerMarginMs;
/** 끝난 runner의 출력이 끝나기를 기다리는 상한. 출력은 runner와 그 출력을 물려받은 자손이 모두 끝나면 닫힌다. */
const outputAfterExitMs = 10_000;
/** 인수 오류로 곧바로 끝나는 runner 한 번(Node 시작과 모듈 읽기)의 상한. 셀 수 없는 몫이라 시험이 정한다. */
const argumentRunMs = 60_000;

const script = fileURLToPath(new URL("./run-worker.ts", import.meta.url));
/** 시험이 시계를 옮기는 runner 진입점. */
const clockScript = fileURLToPath(
  new URL("./test-fixtures/run-worker-clock.ts", import.meta.url)
);
const windows = process.platform === "win32";

// 가짜 opencode: 띄워질 때마다 한 줄을 남기고, 세션을 알리지 않은 채 멈춰 있다. 하위 명령을 띄우라는 환경이 있으면 띄운다.
// - FAKE_STUBBORN: SIGTERM을 무시하는 명령을 같은 그룹에 띄운다(백그라운드 셸 명령처럼).
// - FAKE_MOVED: 새 세션(detached)으로 그룹을 빠져나가는 명령을 띄운다(Claude Code·Codex의 셸 명령처럼, #219).
// 각 명령은 받은 코드로 시험의 연결을 쥐고(그 코드를 실행한 뒤에야 무시를 설치한 것이다), 자기 번호를 파일에 남긴다(실패한 시험의
// 정리용. 연결이 열려 있을 때만 그 번호로 끈다).
// - FAKE_SKIP_INPUT: 쉼표로 적은 몇 번째 띄움(1부터)에서는 표준 입력을 읽지 않고 곧바로 끝난다(지침을 읽기 전에 끝난 worker).
// - FAKE_SESSION: 표준 입력을 끝까지 읽은 뒤 세션을 알리고 끝난다(일을 마친 worker).
// - FAKE_IGNORE_INPUT: 표준 입력을 읽지 않은 채 멈춰 있다(지침을 받지 않고 살아 있는 worker).
// - FAKE_EVENTS: 표준 입력을 끝까지 읽은 뒤 받은 줄들(JSON 배열)을 그대로 출력하고 끝난다.
// - FAKE_READY: 위를 모두 마련한 뒤(입력을 읽지 않기로 했으면 읽지 않은 채) 시험의 연결을 쥐어 준비됐음을 알린다(그 연결을 쥐는
//   문장이다).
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
const command = (code, pidFile) =>
  \`process.on("SIGTERM", () => {}); \${code} require("node:fs").writeFileSync(\${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);\`;
if (process.env.FAKE_STUBBORN)
  spawn(process.execPath, ["-e", command(process.env.FAKE_STUBBORN, process.env.FAKE_STUBBORN_PID)], { stdio: "ignore" });
if (process.env.FAKE_MOVED)
  spawn(process.execPath, ["-e", command(process.env.FAKE_MOVED, process.env.FAKE_MOVED_PID)], { stdio: "ignore", detached: true }).unref();
if (process.env.FAKE_READY) (0, eval)(process.env.FAKE_READY);
setInterval(() => {}, 1000);
`;

/**
 * 가짜 opencode를 둔 폴더와 run-worker 인수·환경. POSIX는 PATH의 shebang 스크립트, Windows는 그 스크립트를 부르는 .cmd다.
 * 시험이 끝나면 남은 하위 명령을 끄고 폴더를 지운다.
 */
async function fixture(
  owner: ResourceOwner,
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
    /** 가짜가 준비를 연결 "ready"로 알린다. */
    ready?: boolean;
    skipInput?: string;
    session?: boolean;
    ignoreInput?: boolean;
    /** 가짜가 지침을 읽은 뒤 출력할 이벤트 줄 */
    events?: string[];
  } = {}
) {
  const dir = await owner.within(
    owner.make("babojubot-run-worker-"),
    folderMakeMs,
    "the run-worker folder was not made"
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
  // 띄워질 때마다 받은 인수와 표준 입력(지침)을 한 줄(JSON)로 남긴다.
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
    const key = `FAKE_${name.toUpperCase()}`;
    const pidFile = path.join(dir, `${name}.pid`);
    env[key] = lifelines.hold(name);
    env[`${key}_PID`] = pidFile;
    // 고치기 전처럼 명령이 남으면 시험이 끝날 때 끈다. 연결이 열려 있으면 그 번호의 프로세스는 아직 그 명령이다. 끈 명령의 끝은 그
    // 연결의 닫힘으로 확인한다: 확인하지 못하면 정리가 실패하고 폴더를 남긴다.
    // 그 정리 단계의 기한은 안쪽 기다림(`leftoverEndMs`)에 여유를 더해, 안쪽 기다림의 실패가 먼저 나가게 한다.
    owner.acquire(
      () => pidFile,
      async (recorded, deadline) => {
        if (!(lifelines.names().includes(name) && lifelines.open(name))) return;
        killUnlessGone(Number(readFileSync(recorded, "utf8")));
        await deadline.within(
          lifelines.closed(name, leftoverEndMs),
          `the leftover ${name} command to end`
        );
      },
      `the leftover ${name} command`,
      { releaseMs: leftoverEndMs + outerMarginMs }
    );
  }
  return {
    dir,
    launches,
    calls,
    lifelines,
    /** 지침 인수. 주지 않으면 `--message hi`다. */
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
 * run-worker를 띄운다. 시험이 먼저 실패해도 소유자의 정리가 끄고 끝나기를 기다린다. `brief`는 지침 인수(`--brief <파일>`이나
 * `--message <글>`)이고, 주지 않으면 `--message hi`다. 기본은 시험이 시계를 옮기는 진입점이고(`advance`), `entry: "product"`면 실제
 * 시계로 도는 제품 진입점이다. 끝남은 종료와 출력의 끝을 따로 본다: `exit` 때는 출력이 아직 열려 있을 수 있어(Node 문서
 * child_process `'exit'`) 출력을 단언하기 전에 출력의 끝(`end`)까지 확인한다.
 */
function runner(
  owner: ResourceOwner,
  f: Awaited<ReturnType<typeof fixture>>,
  limitMinutes: number,
  brief?: string[],
  { entry = "clock" }: { entry?: "clock" | "product" } = {}
) {
  // 두 진입점 모두 IPC 통로를 둔다. 제품 진입점은 통로를 듣지 않는다(시계를 옮기는 메시지는 보내지 않는다).
  // 소유자가 띄운다: 시험이 먼저 실패해도 정리가 끄고 닫힘(종료와 출력의 끝)을 기다린다.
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
  // 시작 실패(`error`)와 출력 오류는 기다리기 전에 올 수 있다. 그 거절은 `ended()`가 받는다.
  const exited = awaitedLater(once(child, "exit"));
  const outputEnded = awaitedLater(
    Promise.all([once(stdout, "end"), once(stderr, "end")])
  );
  return {
    child,
    output: () => output,
    /** runner의 시계를 `ms`만큼 옮긴다(시험이 시계를 옮기는 진입점만). */
    advance: (ms: number) => {
      assert.equal(entry, "clock", "the product entry runs on the real clock");
      child.send({ advance: ms });
    },
    /**
     * runner의 종료 코드. 종료(`runnerEndMs`)와 출력의 끝(`outputAfterExitMs`)을 각각 상한 안에 확인한 뒤 돌려주므로, 그 뒤의
     * `output()`은 출력 전부다. 넘기면 무엇이 오지 않았는지 알리고 실패한다.
     */
    ended: async () => {
      const [code] = await within(
        exited,
        runnerEndMs,
        "the runner did not exit"
      );
      await within(
        outputEnded,
        outputAfterExitMs,
        "the output of the runner did not end after it exited"
      );
      return code;
    },
  };
}

// 인수를 확인하지 못하면 아무것도 띄우지 않고 사용법과 함께 종료 코드 1로 끝난다. 인수는 Map에 받고(#284), 정한 이름만 받는다:
// 모든 객체가 물려받는 이름(--constructor)도 모르는 인수다(#281 리뷰 REC-1과 같은 모양). 같은 인수를 두 번 주면 어느 값을 쓸지
// 정하지 않고 거절한다. PATH를 비워 확인을 지나가더라도 opencode를 띄울 수 없게 한다.
test("a runner refuses missing, repeated, conflicting and unknown arguments before it starts anything", () =>
  withOwner(async (owner) => {
    const dir = await owner.within(
      owner.make("babojubot-run-worker-args-"),
      folderMakeMs,
      "the run-worker arguments folder was not made"
    );
    const out = path.join(dir, "out.jsonl");
    const brief = path.join(dir, "brief.md");
    writeFileSync(brief, "brief\n");
    const base = ["--model", "fake/model", "--title", "t", "--out", out];
    /** 경우, 인수, 알리는 문구 */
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
        timeout: argumentRunMs,
        killSignal: "SIGKILL",
        env: { ...process.env, PATH: "" },
      });
      if (result.error) throw result.error;
      assert.equal(result.status, 1, `${shape}: ${result.stderr}`);
      assert.match(result.stderr, message, shape);
      assert.match(result.stderr, /^usage: run-worker\.ts /m, shape);
      assert.equal(existsSync(out), false, `${shape}: started a worker`);
    }
  }));

// 지침은 명령 인수가 아니라 표준 입력으로 간다(#284). Windows의 .cmd(npm으로 설치한 opencode, 이 시험의 가짜)는 cmd.exe가 띄우고
// cmd.exe는 인수를 첫 줄바꿈에서 끊어, 여러 줄 지침이 첫 줄만 닿았다. 그래서 여러 줄 지침이 세 OS 모두 그대로 닿는지와 인수에
// 지침이 없는지를 `--brief`(한 번 읽은 파일 내용)와 `--message` 둘 다 본다.
test("a runner sends a multi-line brief on the worker's standard input, not as an argument", async () => {
  const text = '첫 줄\n둘째 줄\n\n  들여 쓴 줄 "따옴표" & | %PATH%\n';
  await withOwner(async (owner) => {
    for (const kind of ["--brief", "--message"]) {
      // 가짜는 표준 입력의 끝까지 읽어 남긴 뒤 세션을 알리고 스스로 끝난다. 끝남은 시계가 아니라 그 일로 온다. 제품 진입점(실제
      // 시계)으로 띄우며, 세션 확인(1시간)·한도(10분)는 이 일이 끝나기 전에 오지 않는다.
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
  });
});

// 요약은 worker가 남긴 이벤트(opencode의 JSON 줄)에서 읽는다: 세션, 고친 파일(작업 폴더 기준), 거부된 도구 호출, 단계·토큰 수,
// 오류 이벤트, 마지막 글. 모양이 틀린 줄·이벤트는 0이나 빈 값으로 접지 않고 그런 것이 있었다고 요약에 남긴다: 토큰 수를 읽지 못한
// 단계는 합에서 빼고 그 수를 토큰 줄에, 나머지는 unreadable 줄에 적는다. 요약 정보일 뿐이라 종료 코드는 오류 이벤트대로 2다.
test("a runner summarizes the session, written files, denials, tokens, errors and the final report from the worker's events", async () => {
  const inside = path.join(process.cwd(), "src", "a.ts");
  // 작업 폴더 밖(임시 폴더)의 파일은 알린 그대로 보인다.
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
  await withOwner(async (owner) => {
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
    // 글이 없는 마지막 text 이벤트는 보고가 아니다. 글이 있는 마지막 이벤트가 보고다.
    assert.match(run.output(), /--- final report ---\nfinal report\n?$/);
  });
});

// 파이프 버퍼보다 훨씬 큰 지침(8MB)을 읽지 않고 곧바로 끝나는 worker에 보내면 쓰기는 상대가 닫혀 반드시 실패한다(EPIPE 등). 지침을
// 못 보낸 것은 모델의 오류 이벤트(종료 코드 2, 다음 모델로)가 아니라 실행 실패라 이유와 함께 종료 코드 4로 끝난다(#284 리뷰).
const bigBrief = "지침 한 줄입니다.\n".repeat(400_000);

test("a runner whose brief cannot be sent ends with exit code 4 and the reason, not as an error event", async () => {
  await withOwner(async (owner) => {
    const f = await fixture(owner, { skipInput: "1,2" });
    const brief = path.join(f.dir, "brief.md");
    writeFileSync(brief, bigBrief);
    const run = runner(owner, f, 10, ["--brief", brief]);
    assert.equal(await run.ended(), 4, run.output());
    assert.match(run.output(), /^status: could not send the brief: \S+$/m);
    assert.match(run.output(), /^attempts: 2$/m);
    assert.match(run.output(), /^errors: -$/m);
  });
});

// 보내기 실패는 그 시도에 묶인다. 첫 시도가 지침을 읽지 않고 끝나 다시 띄운 둘째 시도가 지침을 끝까지 읽고 세션을 알리고 마치면,
// 호출은 첫 시도의 실패 없이 마친다.
test("a runner whose first attempt could not take the brief finishes when the second attempt takes it", async () => {
  await withOwner(async (owner) => {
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
  });
});

// 읽지 않고 살아 있는 worker에 큰 지침을 보내면 쓰기가 보류된 채 한도에 닿는다. 끄기가 트리의 끝을 확인하면 읽을 쪽이 남지 않아
// 보류된 쓰기는 반드시 실패로 끝나고, 호출은 그 이유와 종료 코드 4로 끝난다(#284 리뷰 2회차 SPEC-1). 끄기 확인이 실패하는 쪽은 실제
// 프로세스로 만들 수 없어(SIGKILL 뒤에도 끝나지 않는 트리) worker-run.test.ts의 대역으로 본다.
test("a runner whose brief is still being written to a live worker at --limit ends with exit code 4 and the reason", async () => {
  await withOwner(async (owner) => {
    const f = await fixture(owner, { ignoreInput: true, ready: true });
    const brief = path.join(f.dir, "brief.md");
    writeFileSync(brief, bigBrief);
    const run = runner(owner, f, 10, ["--brief", brief]);
    // worker가 띄워져 입력을 읽지 않은 채 살아 있다. 지침(8MB)은 파이프 버퍼보다 커서 읽는 쪽 없이는 다 쓸 수 없으므로 쓰기는
    // 보류된 채다. 그 뒤에 한도(10분)에 닿게 한다.
    await f.lifelines.connected("ready", 30_000);
    run.advance(10 * 60_000);
    assert.equal(await run.ended(), 4, run.output());
    assert.match(run.output(), /^status: could not send the brief: \S+$/m);
    assert.match(run.output(), /^attempts: 1$/m);
    assert.equal(readFileSync(f.launches, "utf8"), "launch\n");
  });
});

test("a worker that reaches --limit is not launched again and ends with exit code 4", async () => {
  await withOwner(async (owner) => {
    const f = await fixture(owner, { ready: true });
    const run = runner(owner, f, 10);
    // worker가 띄워져 띄움을 남긴 뒤에 한도(10분)에 닿게 한다.
    await f.lifelines.connected("ready", 30_000);
    run.advance(10 * 60_000);
    assert.equal(await run.ended(), 4, run.output());
    assert.match(run.output(), /^status: stopped after the 10-minute limit$/m);
    assert.match(run.output(), /^attempts: 1$/m);
    assert.equal(readFileSync(f.launches, "utf8"), "launch\n");
  });
});

test("a worker stopped at --limit leaves no command that ignores SIGTERM", async () => {
  await withOwner(async (owner) => {
    const f = await fixture(owner, { stubborn: true });
    // 명령이 연결을 쥔(무시를 설치한) 뒤에 한도(10분)에 닿게 한다.
    const run = runner(owner, f, 10);
    await f.lifelines.connected("stubborn", 30_000);
    run.advance(10 * 60_000);
    assert.equal(await run.ended(), 4, run.output());
    await f.lifelines.closed("stubborn", 2_000);
  });
});

test("a worker stopped at --limit leaves no command that moved to a new session", async () => {
  await withOwner(async (owner) => {
    const f = await fixture(owner, { moved: true });
    // 명령이 새 세션으로 나가 연결을 쥔 뒤에 한도(10분)에 닿게 한다.
    const run = runner(owner, f, 10);
    await f.lifelines.connected("moved", 30_000);
    run.advance(10 * 60_000);
    assert.equal(await run.ended(), 4, run.output());
    await f.lifelines.closed("moved", 2_000);
  });
});

// Windows는 runner가 받아 처리할 수 있는 신호를 보낼 수 없다(신호는 곧 강제 종료다).
test(
  "a runner stopped by a signal leaves no command that ignores SIGTERM",
  { skip: windows ? "Windows cannot send a signal the runner handles" : false },
  async () => {
    await withOwner(async (owner) => {
      const f = await fixture(owner, { stubborn: true });
      // 시계를 옮기지 않는다. 멈춤은 신호로만 온다.
      const run = runner(owner, f, 10);
      await f.lifelines.connected("stubborn", 30_000);
      run.child.kill("SIGTERM");
      assert.equal(await run.ended(), 128 + 15, run.output());
      await f.lifelines.closed("stubborn", 2_000);
    });
  }
);

// runner가 강제로 끝나도 감독 실행기가 제어 통로의 끝을 보고 worker의 트리(Linux·macOS는 그룹, Windows는 묶음)를 끈다(#268). 세 OS가
// 같다. 새 세션으로 나간 명령은 아직 이 길에 닿지 않는다(제품의 재시작 복구가 표식으로 끈다).
test("a runner that is killed leaves no worker", async () => {
  await withOwner(async (owner) => {
    const f = await fixture(owner, { stubborn: true });
    const run = runner(owner, f, 10);
    await f.lifelines.connected("stubborn", 30_000);
    run.child.kill("SIGKILL");
    await run.ended();
    await f.lifelines.closed("stubborn", 15_000);
  });
});
