#!/usr/bin/env node
// The brief goes on standard input: opencode run reads it there when no message argument is given, and on Windows
// cmd.exe cuts an argument at its first line break. The --limit default (110 minutes) stays inside the parent's 2-hour
// background limit.
import { closeSync, openSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  launchTree,
  prepareSupervisor,
  realClock,
  type Clock,
} from "@babojubot/process";
import type { Writable } from "node:stream";
import {
  continueAfterFailure,
  failureCode,
  hasErrorCode,
  orIfMissing,
  orIfUnreadable,
} from "@babojubot/contracts";
import { field, isObject, numberField, textField } from "./json-field.ts";
import { shownPath } from "./worker-summary.ts";
import {
  createWorkerRun,
  outcome,
  type StopSignal,
  type WorkerTree,
} from "./worker-run.ts";

const USAGE = `usage: run-worker.ts --model <provider/model> --title <title> --out <file.jsonl>
  (--brief <file> | --message <text>) [--session <sessionID>] [--start-check <seconds>]
  [--limit <minutes>]`;

function parseArgs(argv: string[]) {
  const known = new Set([
    "model",
    "title",
    "out",
    "brief",
    "message",
    "session",
    "start-check",
    "limit",
  ]);
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i]?.replace(/^--/, "");
    const value = argv[i + 1];
    if (name === undefined || !known.has(name) || value === undefined)
      fail(`bad argument: ${argv[i]}`);
    if (values.has(name)) fail(`--${name} given twice`);
    values.set(name, value);
  }
  const model = values.get("model");
  const title = values.get("title");
  const out = values.get("out");
  if (!model || !title || !out) fail("--model, --title and --out are required");
  const briefFile = values.get("brief");
  const message = values.get("message");
  let text: string | undefined;
  if (briefFile && !message) {
    // Read the brief once here, so the file checked is the file sent.
    text = orIfMissing(
      () => readFileSync(briefFile, "utf8"),
      hasErrorCode("ENOENT"),
      undefined
    );
    if (text === undefined) fail(`brief not found: ${briefFile}`);
  } else if (message && !briefFile) text = message;
  else fail("give exactly one of --brief and --message");
  // 위 갈래는 지침을 읽었거나 끝났다(fail은 돌아오지 않는다). 빈 파일도 지침이다.
  if (text === undefined) fail("give exactly one of --brief and --message");
  const startCheck = Number(values.get("start-check") ?? 180);
  if (!(startCheck > 0))
    fail("--start-check must be a positive number of seconds");
  const limit = Number(values.get("limit") ?? 110);
  if (!(limit > 0)) fail("--limit must be a positive number of minutes");
  return {
    model,
    title,
    out,
    session: values.get("session"),
    text,
    startCheckMs: startCheck * 1000,
    limitMs: limit * 60_000,
  };
}

function fail(message: string): never {
  console.error(`${message}\n${USAGE}`);
  process.exit(1);
}

const config = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../opencode-worker.json"
);

const unfinished = "not all written when the attempt ended";

function sendBrief(
  stdin: Writable | null,
  message: string
): Pick<WorkerTree, "delivered" | "abandonBrief"> {
  if (!stdin)
    return {
      delivered: Promise.resolve("no standard input"),
      abandonBrief: () => "no standard input",
    };
  const send = Promise.withResolvers<string | undefined>();
  let sending = true;
  let failure: string | undefined;
  const settle = (result: string | undefined) => {
    if (!sending) return;
    sending = false;
    failure = result;
    send.resolve(result);
  };
  // Node passes the end callback the write's error (its type declaration leaves the argument out); the listener keeps a later
  // error from being unhandled.
  stdin.on("error", (error: Error) => settle(failureCode(error)));
  stdin.end(message, (error?: Error | null) =>
    settle(error ? failureCode(error) : undefined)
  );
  return {
    delivered: send.promise,
    abandonBrief: () => {
      if (sending) {
        settle(unfinished);
        stdin.destroy();
      }
      return failure;
    },
  };
}

interface WorkerEvent {
  type: string | undefined;
  sessionID: string | undefined;
  error: unknown;
  part: unknown;
}

/**
 * No output file yet means no events. A line that is not a JSON object (a line opencode was stopped in the middle of) is
 * counted, not dropped, so the summary can say so.
 */
function readEvents(out: string) {
  const lines = orIfMissing(
    () => readFileSync(out, "utf8"),
    hasErrorCode("ENOENT"),
    ""
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => orIfUnreadable((): unknown => JSON.parse(line), undefined));
  const events = lines.filter(isObject).map((line): WorkerEvent => ({
    type: textField(line, "type"),
    sessionID: textField(line, "sessionID"),
    error: field(line, "error"),
    part: field(line, "part"),
  }));
  return { events, unreadableLines: lines.length - events.length };
}

// No session yet is the absence of one: the outcome says "no session started".
const sessionOf = (events: WorkerEvent[]) =>
  events.find((e) => e.sessionID)?.sessionID ?? "";

const plural = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

function launch({
  out,
  errFile,
  args,
  message,
}: {
  out: string;
  errFile: string;
  args: string[];
  message: string;
}): WorkerTree {
  const outFd = openSync(out, "w");
  const errFd = openSync(errFile, "w");
  try {
    const tree = launchTree({
      command: ["opencode"],
      args,
      cwd: process.cwd(),
      env: { ...process.env, OPENCODE_CONFIG: config },
      stdio: ["pipe", outFd, errFd],
    });
    return {
      started: tree.started,
      exited: tree.exited,
      stop: () => tree.stop(),
      ...sendBrief(tree.stdin, message),
    };
  } finally {
    // opencode holds its own copies. A file that cannot be closed only stays open until the runner ends.
    continueAfterFailure(
      () => closeSync(outFd),
      (error) => console.error(`could not close ${out}: ${error}`)
    );
    continueAfterFailure(
      () => closeSync(errFd),
      (error) => console.error(`could not close ${errFile}: ${error}`)
    );
  }
}

export async function runWorker(argv: string[], clock: Clock): Promise<never> {
  const opts = parseArgs(argv);
  const message = opts.text;
  const errFile = `${opts.out.replace(/\.jsonl$/, "")}.err`;
  const args = [
    "run",
    "--agent",
    "dev-worker",
    "--standalone",
    "--auto",
    "--format",
    "json",
    "-m",
    opts.model,
    "--title",
    opts.title,
  ];
  if (opts.session) args.push("-s", opts.session);

  // If the supervisor cannot be prepared, the launch refuses with the reason.
  await prepareSupervisor();
  const started = clock.now();
  const workerRun = createWorkerRun({
    launch: () => launch({ out: opts.out, errFile, args, message }),
    hasSession: () => Boolean(sessionOf(readEvents(opts.out).events)),
    startCheckMs: opts.startCheckMs,
    limitMs: opts.limitMs,
    clock,
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] satisfies StopSignal[])
    process.on(signal, () => workerRun.requestStop(signal));
  const { attempts, result, deadlineAt, requested } = await workerRun.run();
  const { events, unreadableLines } = readEvents(opts.out);

  const session = sessionOf(events);
  // Wrong-shaped events are not folded into zeros or empty text: they are left out of what they would have said and counted,
  // so the summary shows they were there.
  const errorEvents = events.filter((e) => e.type === "error");
  const errors = errorEvents.map((e) =>
    e.error === undefined
      ? "(no error body)"
      : (textField(e.error, "message") ?? JSON.stringify(e.error))
  );
  const toolEvents = events.filter((e) => e.type === "tool_use");
  const tools = toolEvents.flatMap(({ part }) => {
    const tool = textField(part, "tool");
    const state = field(part, "state");
    if (tool === undefined || !isObject(state)) return [];
    const input = field(state, "input");
    return [
      {
        tool,
        status: textField(state, "status"),
        error: textField(state, "error"),
        command: textField(input, "command"),
        file: textField(input, "filePath") ?? textField(input, "path"),
      },
    ];
  });
  const written = [
    ...new Set(
      tools
        .filter(
          (t) =>
            ["edit", "write", "patch", "multiedit"].includes(t.tool) &&
            t.status === "completed"
        )
        .flatMap((t) => (t.file ? [shownPath(t.file, process.cwd())] : []))
    ),
  ];
  const denied = tools
    .filter((t) => /Permission denied|rejected/i.test(t.error ?? ""))
    .map((t) => `${t.tool}: ${t.command ?? t.file ?? ""}`);
  const steps = events.filter((e) => e.type === "step_finish");
  function tokensOf(part: unknown) {
    const counts = field(part, "tokens");
    const input = numberField(counts, "input");
    const output = numberField(counts, "output");
    const reasoning = numberField(counts, "reasoning");
    const cacheRead = numberField(field(counts, "cache"), "read");
    if (
      input === undefined ||
      output === undefined ||
      reasoning === undefined ||
      cacheRead === undefined
    )
      return [];
    return [{ input, output, reasoning, cacheRead }];
  }
  const stepTokens = steps.flatMap((e) => tokensOf(e.part));
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0 };
  for (const counts of stepTokens) {
    tokens.input += counts.input;
    tokens.output += counts.output;
    tokens.reasoning += counts.reasoning;
    tokens.cacheRead += counts.cacheRead;
  }
  const unreadableSteps = steps.length - stepTokens.length;
  const textEvents = events.filter((e) => e.type === "text");
  const texts = textEvents.flatMap((e) => {
    const text = textField(e.part, "text");
    return text === undefined ? [] : [text];
  });
  const report = texts.at(-1) ?? "";
  const unreadable = [
    unreadableLines && `${plural(unreadableLines, "line")} not a JSON object`,
    toolEvents.length !== tools.length &&
      `${toolEvents.length - tools.length} tool_use without a tool and its state`,
    textEvents.length !== texts.length &&
      `${textEvents.length - texts.length} text without text`,
    errorEvents.some((e) => e.error === undefined) &&
      `${errorEvents.filter((e) => e.error === undefined).length} error without its error`,
  ].filter((part) => typeof part === "string");

  const [status, exitCode] = outcome({
    result,
    requested,
    deadlineAt,
    limitMs: opts.limitMs,
    session,
    errors,
    now: clock.now(),
  });

  const seconds = Math.round((clock.now() - started) / 1000);
  const lines = [
    `status: ${status}`,
    `model: ${opts.model}`,
    `session: ${session || "-"}`,
    `attempts: ${attempts}`,
    `duration: ${Math.floor(seconds / 60)}m${seconds % 60}s`,
    `steps: ${steps.length}  tokens: in ${tokens.input} out ${tokens.output} reasoning ${tokens.reasoning} cache-read ${
      tokens.cacheRead
    }${unreadableSteps ? ` (unreadable in ${plural(unreadableSteps, "step")})` : ""}`,
    `written: ${written.join(", ") || "-"}`,
    `denied: ${denied.join(" | ") || "-"}`,
    `errors: ${errors.join(" | ") || "-"}`,
    `unreadable: ${unreadable.join(", ") || "-"}`,
    `output: ${opts.out} (stderr: ${errFile})`,
    "--- final report ---",
    report || "(none)",
  ];
  // Writes to a pipe are asynchronous on POSIX and process.exit() drops what is not written yet (Node docs, process "A note
  // on process I/O"), so the runner exits once the summary, the parent's only report of the call, is written.
  const reported = await new Promise<boolean>((resolve) =>
    process.stdout.write(`${lines.join("\n")}\n`, (error) => resolve(!error))
  );
  process.exit(reported ? exitCode : 4);
}

if (import.meta.main) await runWorker(process.argv.slice(2), realClock);
