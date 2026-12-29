#!/usr/bin/env node
// The files a worker may not edit come from their definition (protected-files.ts), judged by path pieces, not by the
// OpenCode permissions: OpenCode's `*` crosses `/`, and a check that read the same rules would miss what they let through.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { failureMessage, invariantBroken } from "@babojubot/contracts";
import { afterOutput } from "@babojubot/process/after-output";
import {
  changedFiles,
  checkoutRoot,
  commitOf,
  headCommit,
  stagedFiles,
  untrackedFiles,
} from "../../scripts/git.ts";
import {
  protectedReason,
  protectedReasonText,
  type ProtectedReason,
} from "./protected-files.ts";
import { matcher } from "./worker-permissions.ts";

const USAGE =
  "usage: check-worker-change.ts --base <sha> --allow <pattern>... --reported <file>... --test <command>...";
const OUTPUT_LINES = 40;
// A stuck test command must not hold the parent forever; the repository's full check fits well inside this.
export const TEST_LIMIT_MS = 30 * 60_000;

export type TestEnding =
  | { code: "EXIT"; status: number }
  | { code: "SIGNAL"; signal: string }
  | { code: "NOT_RUN"; cause: unknown };

export type ChangeProblem =
  | { code: "NO_FILES_CHANGED" }
  | { code: "PROTECTED_FILE"; file: string; reason: ProtectedReason }
  | { code: "OUTSIDE_BRIEF"; file: string }
  | { code: "UNREPORTED"; file: string }
  | { code: "REPORTED_UNCHANGED"; file: string }
  | { code: "HEAD_MOVED"; base: string; head: string }
  | {
      code: "TEST_FAILED";
      command: string;
      ending: TestEnding;
      output: string;
    };

export type ChangeUsage =
  { code: "BAD_ARGUMENT"; argument: string } | { code: "REQUIRED_MISSING" };

function endingText(ending: TestEnding): string {
  switch (ending.code) {
    case "EXIT":
      return `exit ${ending.status}`;
    case "SIGNAL":
      return ending.signal;
    case "NOT_RUN":
      return failureMessage(ending.cause);
    default:
      return ending satisfies never;
  }
}

function problemText(problem: ChangeProblem): string {
  switch (problem.code) {
    case "NO_FILES_CHANGED":
      return "no files changed";
    case "PROTECTED_FILE":
      return `protected file changed: ${problem.file} (${protectedReasonText(problem.reason)})`;
    case "OUTSIDE_BRIEF":
      return `outside the brief: ${problem.file}`;
    case "UNREPORTED":
      return `changed but not reported: ${problem.file}`;
    case "REPORTED_UNCHANGED":
      return `reported but not changed: ${problem.file}`;
    case "HEAD_MOVED":
      return `HEAD moved from ${problem.base} to ${problem.head}`;
    case "TEST_FAILED":
      return `test command failed (${endingText(problem.ending)}): ${problem.command}\n${problem.output}`;
    default:
      return problem satisfies never;
  }
}

/** The whole stderr of a refused change: one `problem:` line (and a failed command's output) per problem. */
export const renderProblems = (problems: readonly ChangeProblem[]) =>
  `${problems.map((problem) => `problem: ${problemText(problem)}`).join("\n")}\n`;

/** The whole stderr of a usage refusal. */
export function renderUsage(usage: ChangeUsage): string {
  switch (usage.code) {
    case "BAD_ARGUMENT":
      return `bad argument: ${usage.argument}\n${USAGE}\n`;
    case "REQUIRED_MISSING":
      return `--base, --allow, --reported and --test are required\n${USAGE}\n`;
    default:
      return usage satisfies never;
  }
}

const plural = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

/** The stdout of a change that passed. */
export const renderOk = (files: number, tests: number) =>
  `ok: ${plural(files, "file")}, ${plural(tests, "test command")} passed\n`;

interface Options {
  base: string;
  allow: string[];
  reported: string[];
  test: string[];
}

function parseArgs(argv: string[]): Options {
  const options: Options = { base: "", allow: [], reported: [], test: [] };
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]?.replace(/^--/, "");
    const value = argv[index + 1];
    if (value === undefined)
      refuseUsage({ code: "BAD_ARGUMENT", argument: argv[index] ?? "" });
    if (name === "base") options.base = value;
    else if (name === "allow" || name === "reported" || name === "test")
      options[name].push(value);
    else refuseUsage({ code: "BAD_ARGUMENT", argument: argv[index] ?? "" });
  }
  if (
    !options.base ||
    !options.allow.length ||
    !options.reported.length ||
    !options.test.length
  )
    refuseUsage({ code: "REQUIRED_MISSING" });
  return options;
}

type Refusal =
  | { code: "USAGE"; usage: ChangeUsage }
  | { code: "PROBLEMS"; problems: ChangeProblem[] };

const refusalText = (refusal: Refusal) =>
  refusal.code === "USAGE"
    ? renderUsage(refusal.usage)
    : renderProblems(refusal.problems);

/** The check's answer when the change does not pass; the command below prints it and ends. */
class ChangeRefused extends Error {
  override readonly name = "ChangeRefused";
  readonly code: Refusal["code"];
  readonly detail: Refusal;
  constructor(detail: Refusal) {
    super(refusalText(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

function refuseUsage(refused: ChangeUsage): never {
  throw new ChangeRefused({ code: "USAGE", usage: refused });
}

function fail(problems: ChangeProblem[]): never {
  throw new ChangeRefused({ code: "PROBLEMS", problems });
}

/** The working tree, the index (a staged edit may be undone in the tree) and the new files, each against `base`. */
function filesOf(root: string, base: string) {
  const place = { root };
  return [
    ...new Set([
      ...changedFiles(place, base),
      ...stagedFiles(place, base),
      ...untrackedFiles(place),
    ]),
  ].sort();
}

function runTest(root: string, command: string) {
  const result = spawnSync(command, {
    cwd: root,
    shell: true,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: TEST_LIMIT_MS,
    killSignal: "SIGKILL",
  });
  if (result.status === 0) return;
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`
    .trimEnd()
    .split("\n")
    .slice(-OUTPUT_LINES)
    .join("\n");
  // A command that a signal ended has no exit code; name the signal instead.
  let ending: TestEnding;
  if (result.error) ending = { code: "NOT_RUN", cause: result.error };
  else if (result.status !== null)
    ending = { code: "EXIT", status: result.status };
  else if (result.signal !== null)
    ending = { code: "SIGNAL", signal: result.signal };
  else invariantBroken("spawnSync ended with no error, exit status or signal");
  fail([{ code: "TEST_FAILED", command, ending, output }]);
}

function checkChange(
  root: string,
  base: string,
  allowed: readonly ReturnType<typeof matcher>[],
  reported: ReadonlySet<string>
) {
  const files = filesOf(root, base);
  if (files.length === 0) fail([{ code: "NO_FILES_CHANGED" }]);
  const problems = files.flatMap((file) => {
    const found: ChangeProblem[] = [];
    const reason = protectedReason(file);
    if (reason) found.push({ code: "PROTECTED_FILE", file, reason });
    else if (!allowed.some((pattern) => pattern.test(file)))
      found.push({ code: "OUTSIDE_BRIEF", file });
    if (!reported.has(file)) found.push({ code: "UNREPORTED", file });
    return found;
  });
  for (const file of reported)
    if (!files.includes(file))
      problems.push({ code: "REPORTED_UNCHANGED", file });
  if (problems.length > 0) fail(problems);
  return files;
}

function checkWorkerChange() {
  const options = parseArgs(process.argv.slice(2));
  const root = checkoutRoot({ root: process.cwd() });
  const head = headCommit({ root });
  const base = commitOf({ root }, options.base);
  if (head !== base) fail([{ code: "HEAD_MOVED", base, head }]);

  const allowed = options.allow.map(matcher);
  const reported = new Set(options.reported);

  checkChange(root, base, allowed, reported);
  for (const command of options.test) runTest(root, command);
  const files = checkChange(root, base, allowed, reported);
  process.stdout.write(renderOk(files.length, options.test.length));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    checkWorkerChange();
  } catch (error) {
    if (!(error instanceof ChangeRefused)) throw error;
    process.stderr.write(refusalText(error.detail));
    process.exit(await afterOutput(error.code === "USAGE" ? 2 : 1));
  }
}
