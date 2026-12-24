// Synthetic peer that behaves like a real CLI on a bad day: banners, big lines, slow answers, untidy exits.
// Not a recording. Usage: quirky-cli.synthetic.mjs <claude|codex|antigravity> <variant> [adapter arguments...]
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { afterOutput } from "../../../scripts/exit-after-output.ts";
import { answerLate, takePoints } from "./fixture-point.ts";

const [kind, variant] = process.argv.slice(2);
const { points, rest: args } = takePoints(process.argv.slice(4));
const out = (value) => process.stdout.write(JSON.stringify(value) + "\n");
if (args.includes("--version")) {
  if (variant === "version-fails") process.exit(await afterOutput(3));
  console.log("anything 1.2.3");
  process.exit(await afterOutput(0));
}
if (args[0] === "login")
  process.exit(await afterOutput(variant === "no-file-login" ? 1 : 0));
if (args[0] === "auth")
  process.exit(await afterOutput(variant === "logged-out" ? 1 : 0));
// 이전 세션으로는 어떤 문구로든 시작하지 못하는 프로그램. 문구에 기대지 않는다는 것을 확인한다.
const resuming = args.includes("--resume") || args.includes("resume");
if (variant === "fails-on-resume" && resuming) {
  console.error("Something unexpected happened with that conversation.");
  process.exit(await afterOutput(1));
}
if (args[0] === "models") {
  if (variant === "logged-out") {
    console.error(
      "Error: Please sign in to view available models. Launch the CLI without arguments to sign in."
    );
    process.exit(await afterOutput(1));
  }
  if (variant === "offline") {
    console.error("Error: could not reach the service.");
    process.exit(await afterOutput(1));
  }
  console.log("model-one\tModel One");
  process.exit(await afterOutput(0));
}
if (variant === "banner")
  console.log("A new version is available. Run the update command.");
const input = createInterface({ input: process.stdin });
const finish = async () => {
  if (variant === "exits-1") process.exit(await afterOutput(1));
  // 결과를 낸 뒤 입력이 닫혀도 머문다. 지점을 받았으면 시험이 보낼 때 끝나고, 아니면 끌 때까지 남는다.
  if (variant === "slow-exit") {
    setInterval(() => {}, 1000);
    for await (const _ of input) continue;
    if (points === undefined) await new Promise(() => {});
    await answerLate(points);
  }
  process.exit(await afterOutput(0));
};

if (kind === "claude")
  for await (const _ of input) {
    if (variant === "slow-start") await answerLate(points);
    out({ type: "system", subtype: "init", session_id: "session-one" });
    // 실제 프로그램이 인증에 실패할 때 내는 출력이다. subtype이 success인 데 주의한다.
    if (variant === "auth-fail") {
      out({
        type: "assistant",
        error: "authentication_failed",
        message: {
          content: [{ type: "text", text: "Failed to authenticate" }],
        },
      });
      out({
        type: "result",
        subtype: "success",
        is_error: true,
        api_error_status: 401,
        result: "Failed to authenticate. API Error: 401 Invalid bearer token",
        session_id: "session-one",
        usage: { input_tokens: 0, output_tokens: 0 },
        total_cost_usd: 0,
      });
      process.exit(await afterOutput(1));
    }
    if (variant === "api-error") {
      out({
        type: "result",
        subtype: "success",
        is_error: true,
        api_error_status: 500,
        result: "API Error: 500 Internal server error",
        session_id: "session-one",
        usage: { input_tokens: 0, output_tokens: 0 },
        total_cost_usd: 0,
      });
      process.exit(await afterOutput(1));
    }
    if (variant === "waits-for-steer") {
      for await (const _steer of input) break;
    }
    if (variant === "long-line")
      out({
        type: "assistant",
        message: {
          content: [{ type: "text", text: "x".repeat(5 * 1024 * 1024) }],
        },
      });
    out({
      type: "result",
      subtype: "success",
      session_id: "session-one",
      usage: { input_tokens: 1, output_tokens: 1 },
      total_cost_usd: 0.001,
    });
    await finish();
  }

if (kind === "codex" && args.includes("exec")) {
  for await (const _ of input) break;
  out({ type: "thread.started", thread_id: "thread-one" });
  if (variant === "auth-fail") {
    out({
      type: "error",
      message: "unexpected status 401 Unauthorized: Missing bearer",
    });
    out({
      type: "turn.failed",
      error: { message: "unexpected status 401 Unauthorized: Missing bearer" },
    });
    process.exit(await afterOutput(1));
  }
  // 실제 프로그램은 재개한 세션의 누적 사용량을 낸다.
  if (variant === "cumulative") {
    out({
      type: "turn.completed",
      usage: resuming
        ? {
            input_tokens: 76549,
            cached_input_tokens: 69632,
            cache_write_input_tokens: 0,
            output_tokens: 591,
          }
        : {
            input_tokens: 43619,
            cached_input_tokens: 38400,
            cache_write_input_tokens: 0,
            output_tokens: 461,
          },
    });
    await finish();
  }
  out({
    type: "turn.completed",
    usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 },
  });
  await finish();
}

if (kind === "codex")
  for await (const line of input) {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize") out({ id, result: {} });
    if (method === "thread/resume") {
      if (variant === "fails-on-resume")
        out({ id, error: { code: -1, message: "that went badly" } });
      else out({ id, result: { thread: { id: "thread-one" } } });
    }
    if (method === "thread/start") {
      if (variant === "slow-answer") await answerLate(points);
      out({ id, result: { thread: { id: "thread-one" } } });
    }
    if (method === "turn/start") {
      out({ id, result: { turn: { id: "turn-one" } } });
      if (variant === "auth-fail") {
        out({
          method: "turn/completed",
          params: {
            threadId: "thread-one",
            turn: {
              id: "turn-one",
              status: "failed",
              error: { message: "unexpected status 401 Unauthorized" },
            },
          },
        });
        continue;
      }
      // 끼워 넣기에 답하지 않는 프로그램. 받은 끼워 넣기는 작업 폴더의 `steers-received.jsonl`에 남긴다. 턴은 adapter가
      // 끼워 넣기 응답을 기다리다 그만두고 대화 기록을 읽으러 온 뒤에 끝낸다(그 읽기에도 답하지 않는다). 시간 창에 기대지 않는다.
      if (variant === "ignores-steer") continue;
      out({
        method: "turn/completed",
        params: {
          threadId: "thread-one",
          turn: { id: "turn-one", status: "completed" },
        },
      });
      if (variant === "exits-1" || variant === "slow-exit") await finish();
    }
    if (variant === "ignores-steer" && method === "turn/steer")
      appendFileSync(
        "steers-received.jsonl",
        JSON.stringify({ messageId: params.clientUserMessageId }) + "\n"
      );
    if (variant === "ignores-steer" && method === "thread/read")
      out({
        method: "turn/completed",
        params: {
          threadId: "thread-one",
          turn: { id: "turn-one", status: "completed" },
        },
      });
  }

if (kind === "antigravity")
  for await (const line of input) {
    const { id, method } = JSON.parse(line);
    const answer = (body) => out({ jsonrpc: "2.0", id, ...body });
    if (method === "initialize") {
      if (variant === "slow-start") await answerLate(points);
      answer({ result: { protocolVersion: 1 } });
    } else if (method === "session/new" || method === "session/load") {
      // 실제 프로그램(1.5.4)이 로그인 없이 세션을 열 때 내는 오류다.
      if (variant === "logged-out")
        answer({ error: { code: -32000, message: "Authentication required" } });
      else answer({ result: { sessionId: "conversation-one" } });
    } else if (method === "session/prompt") {
      answer({ result: { stopReason: "end_turn" } });
      await finish();
    } else if (id !== undefined) answer({ result: {} });
  }
