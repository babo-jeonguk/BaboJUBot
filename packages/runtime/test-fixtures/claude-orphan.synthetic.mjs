// Synthetic leader exits on interrupt; child ignores TERM, leaves its pid and keeps running until it is killed.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { endActed } from "@babojubot/process/fake-end";
if (process.argv.includes("--version")) {
  console.log("9.9.9 (Claude Code)");
  await endActed(0);
}
const child = spawn(
  process.execPath,
  [
    "-e",
    `process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync(process.env.HOME+'/orphan-pid',String(process.pid)); process.send('ready'); setInterval(()=>{},1000);`,
  ],
  { env: process.env, stdio: ["ignore", "ignore", "ignore", "ipc"] }
);
child.on("message", () => {
  console.log(
    JSON.stringify({ type: "system", subtype: "init", session_id: "orphan" })
  );
});
for await (const line of createInterface({ input: process.stdin }))
  if (JSON.parse(line).type === "control_request") await endActed(0);
