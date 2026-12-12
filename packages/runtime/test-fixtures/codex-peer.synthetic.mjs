// Synthetic Codex app-server peer; no model or network requests.
// Usage: codex-peer.synthetic.mjs <script.json> [adapter arguments...], the script being { log, steps, lifeline? }.
// steps: { "<method>": [step, ...] }; each request takes its method's next step (the last repeats, no steps means `{}`).
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterOutput } from "../../../scripts/exit-after-output.ts";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("codex-cli 9.9.9");
  process.exit(await afterOutput(0));
}
if (args.includes("login")) process.exit(await afterOutput(0));
const [scriptFile] = args;
if (scriptFile === undefined)
  throw new Error(
    "usage: codex-peer.synthetic.mjs <script.json> [arguments...]"
  );
const script = JSON.parse(readFileSync(scriptFile, "utf8"));
const scriptFolder = path.dirname(scriptFile);
const out = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
/** 이름은 상대가 보낸 프레임에서 오므로 일반 객체 대신 Map에 센다. */
const seen = new Map();
// It logs every input line (first its pid) and handles lines as they arrive, so a delayed step does not hold back the
// next line. It exits when its input closes.
function serve() {
  appendFileSync(script.log, JSON.stringify({ pid: process.pid }) + "\n");
  const input = createInterface({ input: process.stdin });
  input.on("line", async (line) => {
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
    // A step { holdUntil?, delayMs?, result?, error?, silent?, frames?, exit? } waits until the file `holdUntil` next to the script exists and `delayMs`,
    // answers with `error`, or `result` (default `{}`) unless `silent`, then writes `frames` and exits with `exit`.
    if (step.holdUntil) {
      const release = path.join(scriptFolder, step.holdUntil);
      while (!existsSync(release)) await new Promise((r) => setTimeout(r, 10));
    }
    if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
    if (!step.silent)
      out(
        step.error
          ? { id: frame.id, error: step.error }
          : { id: frame.id, result: step.result ?? {} }
      );
    for (const extra of step.frames ?? []) out(extra);
    if (step.exit !== undefined) process.exit(await afterOutput(step.exit));
  });
  input.on("close", async () => process.exit(await afterOutput(0)));
}
// With `lifeline: { module, port, prefix }` it holds a connection named `<prefix><pid>` to the test's lifeline server and logs its pid only
// once the server took that name, so every logged program has a connection and its end shows as that connection closing.
if (script.lifeline) {
  const { hold } = await import(pathToFileURL(script.lifeline.module).href);
  hold(script.lifeline.port, `${script.lifeline.prefix}${process.pid}`, serve);
} else serve();
