import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ownedTest } from "@babojubot/process/owned-test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import {
  lineMatching,
  OutputLines,
  stageTierMs,
} from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 대역 서버가 듣는 주소를 알릴 때까지. */
    MOCK_LLM_READY: Record<string, never>;
    /** 대역 서버에 보낸 요청 하나의 답까지. */
    MOCK_LLM_REQUEST: Record<string, never>;
  }
}

const script = fileURLToPath(new URL("./mock-llm.ts", import.meta.url));
const announcement = /^mock-llm on (http:\/\/127\.0\.0\.1:\d+\/v1)$/;

test("refuses a missing, non-numeric or out-of-range port and unknown arguments before it listens", () => {
  const refusals = new Map<string, string>();
  for (const args of [
    ["--port"],
    ["--port", "abc"],
    ["--port", "1.5"],
    ["--port", "-1"],
    ["--port", "65536"],
    ["--port", ""],
    ["--rules"],
    ["--log"],
    ["--nope", "x"],
    ["--port", "8787", "--port", "8788"],
  ]) {
    const result = spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      timeout: stageTierMs.step,
      killSignal: "SIGKILL",
    });
    if (result.error) throw result.error;
    const shape = args.join(" ");
    // 종료 코드 2는 인수 거절만 쓴다. 듣기 시작했다는 줄도 없어야 한다.
    assert.deepEqual(
      { status: result.status, signal: result.signal, stdout: result.stdout },
      { status: 2, signal: null, stdout: "" },
      `${shape}: ${result.stderr}`
    );
    refusals.set(shape, result.stderr);
  }
  // 거절 글은 사람이 읽는 사용법 계약이라 한 곳에서 통째로 본다.
  assert.equal(
    refusals.get("--nope x"),
    "bad argument: --nope\nusage: node .agents/skills/reference-first/scripts/mock-llm.ts [--port <0-65535>] [--rules rules.json] [--log requests.jsonl]\n"
  );
});

test("prints its help and does not listen", () => {
  const help = execFileSync(process.execPath, [script, "--help"], {
    encoding: "utf8",
    timeout: stageTierMs.step,
    killSignal: "SIGKILL",
  });
  const lines = help.trimEnd().split("\n");
  assert.match(lines[0] ?? "", /^OpenAI-compatible stand-in/);
  assert.ok(lines.some((line) => line.startsWith("usage: node ")));
  assert.ok(lines.every((line) => !line.startsWith("import ")));
});

async function serve(owner: TieredOwner, args: string[]) {
  // 읽지 않는 오류 출력도 흘려보내 출력 닫힘이 막히지 않게 한다.
  const child = owner.ownChild(() =>
    spawn(process.execPath, [script, "--port", "0", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    })
  );
  child.stderr.resume();
  const lines = new OutputLines(child);
  const [line] = await owner.wait(
    owner.observe(lines, "line", { until: lineMatching(announcement) }),
    "MOCK_LLM_READY",
    { unless: owner.observe(lines, "end") }
  );
  return (
    announcement.exec(line)?.[1] ??
    assert.fail(`mock-llm announced no address: ${line}`)
  );
}

function errorOf(text: string): Record<string, unknown> {
  const answer: unknown = JSON.parse(text);
  assert.ok(
    typeof answer === "object" &&
      answer !== null &&
      "error" in answer &&
      typeof answer.error === "object" &&
      answer.error !== null,
    text
  );
  return { ...answer.error };
}

function post(owner: TieredOwner, url: string, body: string) {
  return owner.step(
    "MOCK_LLM_REQUEST",
    async (signal) => {
      const answer = await fetch(`${url}/chat/completions`, {
        method: "POST",
        body,
        signal,
      });
      return { status: answer.status, text: await answer.text() };
    },
    { cancel: { endMs: stageTierMs.step } }
  );
}

ownedTest(
  "listens on the port the system picks for port 0 and answers by its rules",
  "quick",
  async (owner) => {
    const dir = await owner.within(
      owner.make("babojubot-mock-llm-"),
      "SCRIPT_TEST_FOLDER"
    );
    const rules = path.join(dir, "rules.json");
    writeFileSync(
      rules,
      JSON.stringify([{ match: "^fail", status: 503, error: "down" }])
    );
    const url = await serve(owner, ["--rules", rules]);
    assert.doesNotMatch(url, /:0\/v1$/);
    const plain = await post(
      owner,
      url,
      JSON.stringify({ messages: [{ role: "user", content: "hello" }] })
    );
    assert.equal(plain.status, 200, plain.text);
    assert.match(plain.text, /"content":"mock reply"/);
    // 글이 없는 조각(이미지)은 맞출 글이 없을 뿐 잘못된 요청이 아니다.
    const parts = await post(
      owner,
      url,
      JSON.stringify({
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url" },
              { type: "text", text: "fail now" },
            ],
          },
        ],
      })
    );
    assert.equal(parts.status, 503, parts.text);
    const failed = await post(
      owner,
      url,
      JSON.stringify({ messages: [{ role: "user", content: "fail now" }] })
    );
    assert.equal(failed.status, 503, failed.text);
    assert.deepEqual(JSON.parse(failed.text), {
      error: { message: "down", type: "mock_error", code: 503 },
    });
  }
);

ownedTest(
  "answers 500 naming a rule whose fields are not the documented types",
  "quick",
  async (owner) => {
    const dir = await owner.within(
      owner.make("babojubot-mock-llm-"),
      "SCRIPT_TEST_FOLDER"
    );
    const url = await serve(owner, ["--rules", path.join(dir, "rules.json")]);
    const fieldType = (field: string, type: string) => ({
      code: "FIELD_TYPE",
      field,
      type,
    });
    for (const [rule, why] of [
      [{ match: 1, reply: "a" }, fieldType("match", "string")],
      [{ match: "^a", status: "500" }, fieldType("status", "number")],
      [{ match: "^a", delay: "1000" }, fieldType("delay", "number")],
      [{ match: "^a", reply: 3 }, fieldType("reply", "string")],
      [{ match: "^a", hang: "yes" }, fieldType("hang", "boolean")],
      [{ match: "^a", message: "text" }, fieldType("message", "object")],
      ["not a rule", { code: "NOT_OBJECT" }],
      // 성공 상태만으로는 답이 없다. 오류 상태(400-599)만 status가 답이다.
      [{ match: "^a", status: 200 }, { code: "NO_ANSWER" }],
      [{ match: "^a", status: 201, reply: "a" }, { code: "STATUS_RANGE" }],
      [{ match: "^a", status: 99, error: "a" }, { code: "STATUS_RANGE" }],
      [
        { match: "^a", message: { role: "assistant", content: 3 } },
        { code: "MESSAGE_CONTENT_NOT_TEXT" },
      ],
      // 도구 호출이 빈 목록인 메시지, 도구 호출과 함께 둔 글이 아닌 content도 답이 아니다.
      [
        {
          match: "^a",
          message: { role: "assistant", content: null, tool_calls: [] },
        },
        { code: "TOOL_CALLS_SHAPE" },
      ],
      [
        {
          match: "^a",
          message: { role: "assistant", content: 3, tool_calls: [{ id: "c" }] },
        },
        { code: "CONTENT_BESIDE_TOOL_CALLS" },
      ],
    ]) {
      writeFileSync(path.join(dir, "rules.json"), JSON.stringify([rule]));
      const answer = await post(
        owner,
        url,
        JSON.stringify({ messages: [{ role: "user", content: "a" }] })
      );
      assert.equal(answer.status, 500, JSON.stringify(rule));
      // 사람이 읽는 message 글은 빼고 식별 값만 본다.
      const { message, ...error } = errorOf(answer.text);
      assert.equal(typeof message, "string", answer.text);
      assert.deepEqual(
        error,
        { type: "mock_failure", code: "broken_rule", rule: 0, why },
        JSON.stringify(rule)
      );
    }
  }
);

ownedTest(
  "answers 500 naming a rules file it cannot use",
  "quick",
  async (owner) => {
    const dir = await owner.within(
      owner.make("babojubot-mock-llm-"),
      "SCRIPT_TEST_FOLDER"
    );
    const file = path.join(dir, "rules.json");
    const url = await serve(owner, ["--rules", file]);
    const body = JSON.stringify({ messages: [{ role: "user", content: "a" }] });
    for (const [content, code] of [
      [undefined, "RULES_UNREADABLE"],
      ["not json", "RULES_NOT_JSON"],
      ["{}", "RULES_NOT_ARRAY"],
    ]) {
      if (content !== undefined) writeFileSync(file, content);
      const answer = await post(owner, url, body);
      assert.equal(answer.status, 500, answer.text);
      // 사람이 읽는 message 글은 빼고 식별 값만 본다.
      const { message, ...error } = errorOf(answer.text);
      assert.equal(typeof message, "string", answer.text);
      assert.deepEqual(error, {
        type: "mock_failure",
        code: "broken_rules",
        why: { code, file },
      });
    }
  }
);

// OpenAI API처럼 요청의 모양이 틀리면 400이다.
ownedTest(
  "answers 400 to a request without a message list or with a stream flag that is not true or false",
  "quick",
  async (owner) => {
    const url = await serve(owner, []);
    for (const body of [
      "",
      "{}",
      JSON.stringify({ messages: "hi" }),
      JSON.stringify({ messages: [{ role: "user", content: 3 }] }),
      JSON.stringify({ messages: [], stream: "yes" }),
      "[]",
      JSON.stringify({ messages: [42] }),
      JSON.stringify({ messages: [{ content: "hi" }] }),
      JSON.stringify({ messages: [{ role: "user", content: [42] }] }),
      JSON.stringify({
        messages: [{ role: "user", content: [{ type: "text", text: 3 }] }],
      }),
    ]) {
      const answer = await post(owner, url, body);
      assert.equal(answer.status, 400, `${body}: ${answer.text}`);
      assert.equal(errorOf(answer.text).type, "invalid_request_error", body);
    }
  }
);
