// Synthetic peer, NOT a recording. Like Claude Code 2.1.317, on exit (also when interrupted) it appends a cumulative
// `cost-state` row to the session transcript; the last row per session wins.
// Scene (argv[2]): { "mode": "cancel" | "finish", "result"?: {...result frame}, "costState"?: {...cost-state fields} }.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import path from "node:path";
import { breakFake, endActed, FakeFault } from "@babojubot/process/fake-end";

const sceneFile = process.argv[2];
if (sceneFile === undefined)
  throw new FakeFault({
    code: "BAD_USAGE",
    usage: "claude-cost-state.synthetic <scene file> <args...>",
  });
const scene = JSON.parse(await readFile(sceneFile, "utf8"));
const args = process.argv.slice(3);
const resume = args.indexOf("--resume");
const id = resume >= 0 ? args[resume + 1] : "fresh-session";
const out = (value) => process.stdout.write(JSON.stringify(value) + "\n");
async function saveCost() {
  if (!scene.costState) return;
  const config = process.env.CLAUDE_CONFIG_DIR;
  if (!config)
    throw new FakeFault({
      code: "SETTING_MISSING",
      setting: "CLAUDE_CONFIG_DIR",
    });
  const folder = path.join(config, "projects/synthetic");
  await mkdir(folder, { recursive: true });
  await appendFile(
    path.join(folder, `${id}.jsonl`),
    JSON.stringify({ type: "cost-state", sessionId: id, ...scene.costState }) +
      "\n"
  );
}
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
await input.next();
out({ type: "system", subtype: "init", session_id: id });
if (scene.mode === "cancel") {
  // Wait for the interrupt, then save the cost like the real program does on exit.
  await input.next();
  await saveCost();
  await endActed(0);
}
// Or { "mode": "script", "frames": [...frames, or "save" to append the cost row], "untilStopped"?: true }.
// Script frames get the session id. With untilStopped it waits for the stop signal, saves and exits.
if (scene.mode === "script") {
  for (const frame of scene.frames) {
    if (frame === "save") await saveCost();
    else out({ session_id: id, ...frame });
  }
  if (!scene.untilStopped) await endActed(0);
  process.on("SIGTERM", () => {
    saveCost()
      .then(() => endActed(0))
      .catch(breakFake);
  });
  setInterval(() => {}, 1000);
} else {
  out({ type: "result", subtype: "success", session_id: id, ...scene.result });
  await saveCost();
  await endActed(0);
}
