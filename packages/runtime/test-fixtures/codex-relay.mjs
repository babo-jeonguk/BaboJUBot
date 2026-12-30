// Synthetic Codex stand-in for the credential relay tests; no model or network requests beyond the given relay.
// Like Codex with a ChatGPT login and a custom provider (`requires_openai_auth`), it calls `<base_url>/responses`
// of the `babojubot_relay` provider given with `-c`. On 200 the turn completes; otherwise it retries once and stays.
import { createInterface } from "node:readline";
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import {
  breakFake,
  endActed,
  expectSubcommand,
  FakeFault,
} from "@babojubot/process/fake-end";
import { enterFixturePoint, takePoints } from "./fixture-point.ts";
import { modelStatus } from "./model-status.ts";

const { points, rest: args } = takePoints(process.argv.slice(2));
const ownFlags = new Set(["--never-start-thread", "--die-on-thread"]);
expectSubcommand(
  args.filter((arg) => !ownFlags.has(arg)),
  "app-server"
);
function codexHome() {
  const folder = process.env.CODEX_HOME;
  if (!folder)
    throw new FakeFault({ code: "SETTING_MISSING", setting: "CODEX_HOME" });
  return folder;
}
const out = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
const provider = args.find((arg) =>
  arg.startsWith("model_providers.babojubot_relay=")
);
const baseUrl = provider ? /base_url="([^"]+)"/.exec(provider)?.[1] : undefined;
// It reads the access token (and the account id, when present) from CODEX_HOME/auth.json and logs the login it saw to
// CODEX_HOME/seen-auth.jsonl. Inside a container a per-attempt file may be mounted over that auth.json; the fake docker
// lists its mounts.
const loginAt = path.join(codexHome(), "auth.json");
const mounted = JSON.parse(process.env.FAKE_DOCKER_MOUNTS ?? "[]").find(
  (mount) => mount.target === loginAt
);
const login = JSON.parse(await readFile(mounted?.source ?? loginAt, "utf8"));
await appendFile(
  path.join(codexHome(), "seen-auth.jsonl"),
  JSON.stringify({
    login,
    args,
    refreshUrl: process.env.CODEX_REFRESH_TOKEN_URL_OVERRIDE ?? null,
  }) + "\n"
);

const threadId = "relay-thread",
  turnId = "relay-turn";
let completed = false;
const call = () =>
  modelStatus(
    fetch(`${baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${login.tokens.access_token}`,
        "content-type": "application/json",
        ...(login.tokens.account_id
          ? { "chatgpt-account-id": login.tokens.account_id }
          : {}),
      },
      body: JSON.stringify({ model: "synthetic", input: [] }),
    })
  );

const answered = async () => (await call()) === 200 || (await call()) === 200;

async function runTurn() {
  if (!(await answered())) return;
  out({
    method: "thread/tokenUsage/updated",
    params: {
      threadId,
      tokenUsage: {
        total: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 },
      },
    },
  });
  out({
    method: "turn/completed",
    params: { threadId, turn: { id: turnId, status: "completed" } },
  });
  completed = true;
}

const input = createInterface({ input: process.stdin });
/** @param {string} line */
async function take(line) {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.method === "initialize") out({ id: frame.id, result: {} });
  else if (frame.method === "thread/resume")
    throw new FakeFault({ code: "UNEXPECTED_REQUEST", request: line });
  else if (frame.method === "thread/start") {
    // Both flags first tell the test that `thread/start` arrived. Then `--never-start-thread` leaves it unanswered, and
    // `--die-on-thread` ends (code 1) instead of answering it.
    if (args.some((arg) => ownFlags.has(arg))) {
      if (points === undefined)
        throw new FakeFault({ code: "SETTING_MISSING", setting: "--points" });
      await enterFixturePoint(points, "thread/start").recorded;
      if (args.includes("--die-on-thread")) await endActed(1);
      return;
    }
    out({ id: frame.id, result: { thread: { id: threadId } } });
  } else if (frame.method === "turn/start") {
    out({ id: frame.id, result: { turn: { id: turnId } } });
    await runTurn();
  } else if (typeof frame.id === "number") out({ id: frame.id, result: {} });
}
input.on("line", (line) => {
  take(line).catch(breakFake);
});
// Whatever the relay answered, it stays until the input closes; then it exits 1 unless the turn completed.
input.on("close", () => {
  endActed(completed ? 0 : 1).catch(breakFake);
});
