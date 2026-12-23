// Synthetic Codex app-server peer; no model calls or external network requests.
// Usage: codex-peer.synthetic.mjs <script.json> [args...]; script is { log, steps, lifeline?, points, prefix }.
// steps: { "<method>": [step, ...] }; each request waits at its fixture point and answers (last repeats).
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { afterOutput } from "../../../scripts/exit-after-output.ts";
import { enterFixturePoint, isPointAddress } from "./fixture-point.ts";

const usage = "usage: codex-peer.synthetic.mjs <script.json> [arguments...]";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("codex-cli 9.9.9");
  process.exit(await afterOutput(0));
}
if (args.includes("login")) process.exit(await afterOutput(0));
const [scriptFile] = args;
if (scriptFile === undefined) throw new Error(usage);
const script = JSON.parse(readFileSync(scriptFile, "utf8"));
if (
  !isPointAddress(script.points) ||
  typeof script.prefix !== "string" ||
  script.prefix === ""
)
  throw new Error(usage);
const out = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
/** 이름은 상대가 보낸 프레임에서 오므로 일반 객체 대신 Map에 센다. */
const seen = new Map();
/** 받은 요청의 기록을 이어 가는 약속. 프로그램이 끝나기 전에 모두 세어지기를 기다린다. */
const pending = { recorded: Promise.resolve() };

async function failed(error) {
  process.stderr.write(String(error) + "\n");
  process.exit(await afterOutput(70));
}

async function exitAfterRecorded(code) {
  try {
    await pending.recorded;
  } catch (error) {
    return failed(error);
  }
  process.exit(await afterOutput(code));
}

function answer(frame, step) {
  if (!step.silent)
    out(
      step.error
        ? { id: frame.id, error: step.error }
        : { id: frame.id, result: step.result ?? {} }
    );
  for (const extra of step.frames ?? []) out(extra);
  if (step.exit !== undefined) return exitAfterRecorded(step.exit);
}

// It logs every input line (first its pid) and handles lines as they arrive, so a held answer does not hold back the
// next line. It exits when its input closes after the requests it received are recorded.
function serve() {
  appendFileSync(script.log, JSON.stringify({ pid: process.pid }) + "\n");
  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    if (!line.trim()) return;
    appendFileSync(script.log, line + "\n");
    const frame = JSON.parse(line);
    if (frame.id === undefined) return;
    const steps = Object.hasOwn(script.steps, frame.method)
      ? script.steps[frame.method]
      : [{}];
    const index = seen.get(frame.method) ?? 0;
    seen.set(frame.method, index + 1);
    const step = steps[Math.min(index, steps.length - 1)];
    // A step { holdUntil?, result?, error?, silent?, frames?, exit? } waits at its fixture point (holdUntil gates its answer), then
    // answers with `error` or `result` (default `{}`) unless `silent`, writes `frames`, and exits with `exit`.
    const pass = enterFixturePoint(
      script.points,
      `codex:${script.prefix}${frame.method}`,
      step.holdUntil === undefined
        ? undefined
        : `${script.prefix}${step.holdUntil}`
    );
    pending.recorded = awaitedLater(
      Promise.all([pending.recorded, pass.recorded]).then(() => {})
    );
    pass.released.then(() => answer(frame, step)).catch(failed);
  });
  input.on("close", () => {
    exitAfterRecorded(0).catch(failed);
  });
}
// With `lifeline: { module, port, prefix }` it holds a connection named `<prefix><pid>` to the test's lifeline server and logs its pid only
// once the server took that name, so every logged program has a connection and its end shows as that connection closing.
if (script.lifeline) {
  const { hold } = await import(pathToFileURL(script.lifeline.module).href);
  hold(script.lifeline.port, `${script.lifeline.prefix}${process.pid}`, serve);
} else serve();
