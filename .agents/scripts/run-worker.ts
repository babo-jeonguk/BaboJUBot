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
import { afterOutput } from "@babojubot/process/after-output";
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
  statusText,
  type Outcome,
  type SendFailure,
  type StopSignal,
  type WorkerTree,
} from "./worker-run.ts";

const USAGE = `usage: run-worker.ts --model <provider/model> --title <title> --out <file.jsonl>
  (--brief <file> | --message <text>) [--session <sessionID>] [--start-check <seconds>]
  [--limit <minutes>]`;

export type WorkerUsageDetail =
  | { code: "BAD_ARGUMENT"; argument: string }
  | { code: "GIVEN_TWICE"; name: string }
  | { code: "REQUIRED_MISSING" }
  | { code: "BRIEF_NOT_FOUND"; file: string }
  | { code: "BRIEF_CHOICE" }
  | { code: "START_CHECK_INVALID" }
  | { code: "LIMIT_INVALID" };

function usageMessage(detail: WorkerUsageDetail): string {
  switch (detail.code) {
    case "BAD_ARGUMENT":
      return `bad argument: ${detail.argument}`;
    case "GIVEN_TWICE":
      return `--${detail.name} given twice`;
    case "REQUIRED_MISSING":
      return "--model, --title and --out are required";
    case "BRIEF_NOT_FOUND":
      return `brief not found: ${detail.file}`;
    case "BRIEF_CHOICE":
      return "give exactly one of --brief and --message";
    case "START_CHECK_INVALID":
      return "--start-check must be a positive number of seconds";
    case "LIMIT_INVALID":
      return "--limit must be a positive number of minutes";
    default:
      return detail satisfies never;
  }
}

export const renderUsage = (detail: WorkerUsageDetail) =>
  `${usageMessage(detail)}\n${USAGE}\n`;

export class WorkerUsage extends Error {
  override readonly name = "WorkerUsage";
  readonly code: WorkerUsageDetail["code"];
  readonly detail: WorkerUsageDetail;
  constructor(detail: WorkerUsageDetail) {
    super(usageMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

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
      throw new WorkerUsage({
        code: "BAD_ARGUMENT",
        argument: String(argv[i]),
      });
    if (values.has(name)) throw new WorkerUsage({ code: "GIVEN_TWICE", name });
    values.set(name, value);
  }
  const model = values.get("model");
  const title = values.get("title");
  const out = values.get("out");
  if (!model || !title || !out)
    throw new WorkerUsage({ code: "REQUIRED_MISSING" });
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
    if (text === undefined)
      throw new WorkerUsage({ code: "BRIEF_NOT_FOUND", file: briefFile });
  } else if (message && !briefFile) text = message;
  else throw new WorkerUsage({ code: "BRIEF_CHOICE" });
  // 위 갈래는 지침을 읽었거나 던졌다(WorkerUsage는 돌아오지 않는다). 빈 파일도 지침이다.
  if (text === undefined) throw new WorkerUsage({ code: "BRIEF_CHOICE" });
  const startCheck = Number(values.get("start-check") ?? 180);
  if (!(startCheck > 0)) throw new WorkerUsage({ code: "START_CHECK_INVALID" });
  const limit = Number(values.get("limit") ?? 110);
  if (!(limit > 0)) throw new WorkerUsage({ code: "LIMIT_INVALID" });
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

const config = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../opencode-worker.json"
);

const unfinished: SendFailure = { code: "UNFINISHED" };

function sendBrief(
  stdin: Writable | null,
  message: string
): Pick<WorkerTree, "delivered" | "abandonBrief"> {
  if (!stdin)
    return {
      delivered: Promise.resolve({ code: "NO_STDIN" }),
      abandonBrief: () => ({ code: "NO_STDIN" }),
    };
  const send = Promise.withResolvers<SendFailure | undefined>();
  let sending = true;
  let failure: SendFailure | undefined;
  const settle = (result: SendFailure | undefined) => {
    if (!sending) return;
    sending = false;
    failure = result;
    send.resolve(result);
  };
  const writeFailure = (error: unknown): SendFailure => ({
    code: "WRITE_FAILED",
    errno: failureCode(error),
  });
  // Node passes the end callback the write's error (its type declaration leaves the argument out); the listener keeps a later
  // error from being unhandled.
  stdin.on("error", (error: Error) => settle(writeFailure(error)));
  stdin.end(message, (error?: Error | null) =>
    settle(error ? writeFailure(error) : undefined)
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

export interface SummaryFields {
  status: Outcome;
  model: string;
  session: string;
  attempts: number;
  durationSeconds: number;
  steps: number;
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
  };
  unreadableSteps: number;
  written: string[];
  denied: string[];
  errors: string[];
  unreadable: string[];
  out: string;
  errFile: string;
  report: string;
}

export function renderSummary({
  status,
  model,
  session,
  attempts,
  durationSeconds,
  steps,
  tokens,
  unreadableSteps,
  written,
  denied,
  errors,
  unreadable,
  out,
  errFile,
  report,
}: SummaryFields): string {
  const lines = [
    `status: ${statusText(status)}`,
    `model: ${model}`,
    `session: ${session || "-"}`,
    `attempts: ${attempts}`,
    `duration: ${Math.floor(durationSeconds / 60)}m${durationSeconds % 60}s`,
    `steps: ${steps}  tokens: in ${tokens.input} out ${tokens.output} reasoning ${tokens.reasoning} cache-read ${tokens.cacheRead}${
      unreadableSteps
        ? ` (unreadable in ${plural(unreadableSteps, "step")})`
        : ""
    }`,
    `written: ${written.join(", ") || "-"}`,
    `denied: ${denied.join(" | ") || "-"}`,
    `errors: ${errors.join(" | ") || "-"}`,
    `unreadable: ${unreadable.join(", ") || "-"}`,
    `output: ${out} (stderr: ${errFile})`,
    "--- final report ---",
    report || "(none)",
  ];
  return `${lines.join("\n")}\n`;
}

function launch({
  out,
  errFile,
  args,
  message,
  clock,
}: {
  out: string;
  errFile: string;
  args: string[];
  message: string;
  clock: Clock;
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
      clock,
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
  let opts: ReturnType<typeof parseArgs>;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof WorkerUsage)) throw error;
    process.stderr.write(renderUsage(error.detail));
    process.exit(await afterOutput(1));
  }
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
  await prepareSupervisor({ clock });
  const started = clock.now();
  const workerRun = createWorkerRun({
    launch: () => launch({ out: opts.out, errFile, args, message, clock }),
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

  const { detail: outcomeDetail, exitCode } = outcome({
    result,
    requested,
    deadlineAt,
    limitMs: opts.limitMs,
    session,
    errors,
    now: clock.now(),
  });

  const seconds = Math.round((clock.now() - started) / 1000);
  const summary = renderSummary({
    status: outcomeDetail,
    model: opts.model,
    session,
    attempts,
    durationSeconds: seconds,
    steps: steps.length,
    tokens,
    unreadableSteps,
    written,
    denied,
    errors,
    unreadable,
    out: opts.out,
    errFile,
    report,
  });
  // The summary is the parent's only report of the call, so a runner that could not hand it over says so.
  let summaryWritten = false;
  process.stdout.write(summary, (error) => {
    summaryWritten = !error;
  });
  process.exit(
    await afterOutput(({ stdout }) => (summaryWritten && stdout ? exitCode : 4))
  );
}

if (import.meta.main) await runWorker(process.argv.slice(2), realClock);
