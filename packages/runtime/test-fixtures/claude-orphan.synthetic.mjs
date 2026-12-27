// Synthetic leader exits on interrupt; child ignores TERM, holds the lifeline it was given and keeps running until it is killed.
// Usage: claude-orphan.synthetic.mjs <the lifeline statement, which sends "ready" once held> <claude arguments...>
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { endActed } from "@babojubot/process/fake-end";
if (process.argv.includes("--version")) {
  console.log("9.9.9 (Claude Code)");
  await endActed(0);
}
const child = spawn(
  process.execPath,
  ["-e", `process.on("SIGTERM", () => {}); ${process.argv[2]}`],
  { env: process.env, stdio: ["ignore", "ignore", "ignore", "ipc"] }
);
child.on("message", () => {
  console.log(
    JSON.stringify({ type: "system", subtype: "init", session_id: "orphan" })
  );
});
for await (const line of createInterface({ input: process.stdin }))
  if (JSON.parse(line).type === "control_request") await endActed(0);
