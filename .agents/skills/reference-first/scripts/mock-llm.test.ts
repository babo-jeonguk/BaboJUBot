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
    assert.equal(result.signal, null, `${shape}: ${result.stderr}`);
    assert.equal(result.status, 2, `${shape}: ${result.stderr}`);
    assert.match(result.stderr, /^bad argument: /m, shape);
    assert.match(result.stderr, /^usage: node /m, shape);
    assert.doesNotMatch(result.stdout, /mock-llm on/, shape);
  }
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

function errorType(text: string): unknown {
  const answer: unknown = JSON.parse(text);
  assert.ok(
    typeof answer === "object" &&
      answer !== null &&
      "error" in answer &&
      typeof answer.error === "object" &&
      answer.error !== null &&
      "type" in answer.error,
    text
  );
  return answer.error.type;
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
    assert.match(failed.text, /"message":"down"/);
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
    for (const rule of [
      { match: 1, reply: "a" },
      { match: "^a", status: "500" },
      { match: "^a", delay: "1000" },
      { match: "^a", reply: 3 },
      { match: "^a", hang: "yes" },
      { match: "^a", message: "text" },
      "not a rule",
      // 성공 상태만으로는 답이 없다. 오류 상태(400-599)만 status가 답이다.
      { match: "^a", status: 200 },
      { match: "^a", status: 201, reply: "a" },
      { match: "^a", status: 99, error: "a" },
      // 도구 호출이 빈 목록인 메시지, 도구 호출과 함께 둔 글이 아닌 content도 답이 아니다.
      {
        match: "^a",
        message: { role: "assistant", content: null, tool_calls: [] },
      },
      {
        match: "^a",
        message: { role: "assistant", content: 3, tool_calls: [{ id: "c" }] },
      },
    ]) {
      writeFileSync(path.join(dir, "rules.json"), JSON.stringify([rule]));
      const answer = await post(
        owner,
        url,
        JSON.stringify({ messages: [{ role: "user", content: "a" }] })
      );
      assert.equal(answer.status, 500, JSON.stringify(rule));
      assert.match(answer.text, /rule 0/, JSON.stringify(rule));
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
      assert.equal(errorType(answer.text), "invalid_request_error", body);
    }
  }
);
