// Synthetic Codex on this machine for the login refresh tests; no network requests.
// Usage: codex-refresh.mjs <log file> <ok|slow|fail|fail-once|silent|exit|stall> [--points=<address>].
// As `app-server` it answers initialize, and `account/read` with `refreshToken: true` as the mode says.
import { createInterface } from "node:readline";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts/failure";
import {
  access,
  appendFile,
  readFile,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { afterOutput } from "../../../scripts/exit-after-output.ts";
import { answerLate, enterFixturePoint, takePoints } from "./fixture-point.ts";

const {
  points,
  rest: [logArgument, mode = "ok", ...rest],
} = takePoints(process.argv.slice(2));
if (rest.includes("--version")) {
  console.log("codex-cli 9.9.9");
  process.exit(await afterOutput(0));
}
if (rest.includes("login")) process.exit(await afterOutput(0));
if (logArgument === undefined)
  throw new Error("usage: codex-refresh.mjs <log> [mode] ...");
const log = logArgument;
function codexHome() {
  const folder = process.env.CODEX_HOME;
  if (!folder) throw new Error("synthetic: CODEX_HOME is not set");
  return folder;
}
const out = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
const standAt = async (point) => {
  if (points === undefined)
    throw new Error("synthetic: stall needs the fixture points");
  await enterFixturePoint(points, point, point).released;
};
const jwt = (claims) =>
  [{ alg: "none" }, claims]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".") + ".sig";

// ok/slow write a new login whose access token expires in an hour through the CODEX_HOME/auth.json link onto its
// target (like Codex: a new file renamed over the target), and append a line to the log. slow first stands at the slow point.
async function refresh() {
  const target = await realpath(path.join(codexHome(), "auth.json"));
  const login = JSON.parse(await readFile(target, "utf8"));
  if (mode === "slow") await answerLate(points);
  const count =
    // 처음 갱신이면 기록이 없다. 그 밖의 읽기 실패는 숨기지 않는다.
    (await orIfMissing(() => readFile(log, "utf8"), hasErrorCode("ENOENT"), ""))
      .split("\n")
      .filter(Boolean).length + 1;
  login.tokens.access_token = jwt({
    exp: Math.floor(Date.now() / 1000) + 3600,
    sub: `refreshed-${count}`,
  });
  login.tokens.refresh_token = `rotated-refresh-${count}`;
  login.last_refresh = new Date().toISOString();
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(login), { mode: 0o600 });
  await rename(temporary, target);
  await appendFile(log, `${count}\n`);
}

const input = createInterface({ input: process.stdin });
input.on("line", async (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.method === "initialize") {
    if (mode === "stall") await standAt("refresh:initialize");
    out({ id: frame.id, result: {} });
  } else if (frame.method === "account/read") {
    if (frame.params?.refreshToken !== true) {
      out({ id: frame.id, result: { account: null } });
      return;
    }
    // silent never answers `account/read`, exit ends (code 1) instead of answering it, and stall stands at a point
    // of its own before answering initialize and `account/read`. fail answers with an error and changes nothing; fail-once fails like fail the
    // first time (leaving `<log>.failed`) and refreshes like ok after that.
    if (mode === "silent") return;
    if (mode === "exit") process.exit(await afterOutput(1));
    if (mode === "stall") await standAt("refresh:account");
    if (mode === "fail-once") {
      const marker = `${log}.failed`;
      if (
        !(await access(marker).then(
          () => true,
          () => false
        ))
      ) {
        await writeFile(marker, "");
        out({
          id: frame.id,
          error: { code: -32000, message: "refresh failed" },
        });
        return;
      }
    }
    if (mode === "fail") {
      out({ id: frame.id, error: { code: -32000, message: "refresh failed" } });
      return;
    }
    await refresh();
    out({ id: frame.id, result: { account: { type: "chatgpt" } } });
  } else if (typeof frame.id === "number") out({ id: frame.id, result: {} });
});
input.on("close", async () => process.exit(await afterOutput(0)));
