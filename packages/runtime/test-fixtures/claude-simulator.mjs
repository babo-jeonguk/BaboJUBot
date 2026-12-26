// Synthetic behavioral peer, NOT a recording or evidence about a real model.
// Exercises stdin, argv, session persistence, and local tool HTTP through a real child process.
import { createInterface } from "node:readline";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts/failure";
import { bind, recording } from "./recording.mjs";
import { endActed, FakeFault } from "@babojubot/process/fake-end";
const argv = process.argv
  .slice(2)
  .filter(
    (_, i, all) => all[i - 1] !== "--recording" && all[i] !== "--recording"
  );
/** @param {string} name */
const option = (name) => {
  const at = argv.indexOf(name);
  const value = at < 0 ? undefined : argv[at + 1];
  if (value === undefined)
    throw new FakeFault({ code: "SETTING_MISSING", setting: name });
  return value;
};
/** 시험이 이 프로그램에 주는 HOME(세션 메모를 둔다). */
function home() {
  const folder = process.env.HOME;
  if (!folder)
    throw new FakeFault({ code: "SETTING_MISSING", setting: "HOME" });
  return folder;
}
const out = (value) => process.stdout.write(JSON.stringify(value) + "\n");
if (argv.includes("--version")) {
  console.log("9.9.9 (Claude Code)");
  await endActed(0);
}
if (argv[0] === "auth") await endActed(0);
let id = argv.includes("--resume") ? option("--resume") : crypto.randomUUID();
if (id === "expired") {
  out({
    type: "result",
    subtype: "error_during_execution",
    errors: ["No conversation found with session ID: expired"],
  });
  await endActed(1);
}
// A fresh synthetic session has no note.
let note = await orIfMissing(
  () => readFile(path.join(home(), id + ".note"), "utf8"),
  hasErrorCode("ENOENT"),
  ""
);
const config = JSON.parse(await readFile(option("--mcp-config"), "utf8"))
  .mcpServers.organization;
const base = config.url.replace(/\/mcp$/, "");
let waiting = false;
let context;
async function reply(body) {
  const response = await fetch(base + "/messages", {
    method: "POST",
    headers: { ...config.headers, "content-type": "application/json" },
    body: JSON.stringify({
      body,
      conversationId: context.context.conversations[0].id,
    }),
  });
  if (!response.ok)
    throw new FakeFault({ code: "TOOL_REFUSED", status: response.status });
  out(
    recording
      ? bind(
          recording.frames.findLast((f) => f.type === "result"),
          id
        )
      : {
          type: "result",
          subtype: "success",
          session_id: id,
          usage: {
            input_tokens: 10,
            output_tokens: 2,
            cache_read_input_tokens: 0,
          },
          total_cost_usd: 0.001,
        }
  );
  await endActed(0);
}
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const input = JSON.parse(line);
  if (input.type === "control_request") {
    lines.close();
    break;
  }
  if (waiting) await reply(input.message.content);
  if (recording && input.message.content === "/compact") {
    for (const frame of recording.compact) out(bind(frame, id));
    process.stdin.pause();
    break;
  }
  context = JSON.parse(input.message.content);
  const body = context.wakeReasons[0].body ?? "";
  out(
    recording
      ? bind(
          recording.frames.find((f) => f.subtype === "init"),
          id
        )
      : { type: "system", subtype: "init", session_id: id }
  );
  for (const frame of recording?.frames ?? [])
    if (frame.subtype !== "init" && frame.type !== "result")
      out(bind(frame, id));
  if (body === "실행 유지 연습") continue;
  if (body === "끼워 넣기 연습") {
    waiting = true;
    continue;
  }
  if (body.startsWith("메모해 주세요: ")) {
    note = body.slice("메모해 주세요: ".length);
    await writeFile(path.join(home(), id + ".note"), note);
  }
  await reply(body === "세션 메모를 알려 주세요" ? note || "없음" : "완료");
}
