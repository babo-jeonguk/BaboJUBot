import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasErrorCode } from "@babojubot/contracts";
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
    /** 멈추라고 보낸 대역 서버가 끝나고 출력이 닫힐 때까지. */
    MOCK_LLM_EXIT: Record<string, never>;
  }
}

const script = fileURLToPath(new URL("./mock-llm.ts", import.meta.url));
const announcement = /^mock-llm on (http:\/\/127\.0\.0\.1:\d+\/v1)$/;

const usage =
  "usage: node .agents/skills/reference-first/scripts/mock-llm.ts [--port <0-65535>] [--rules rules.json] [--log requests.jsonl]";

// 사용법·도움말 글은 사람이 읽는 계약이라 이 두 시험에서 통째로 본다.
test("refuses a missing, non-numeric or out-of-range port and unknown arguments before it listens", () => {
  for (const [args, why] of [
    [["--port"], "--port needs a value"],
    [["--port", "abc"], "--port abc is not a port (0-65535)"],
    [["--port", "1.5"], "--port 1.5 is not a port (0-65535)"],
    [["--port", "-1"], "--port -1 is not a port (0-65535)"],
    [["--port", "65536"], "--port 65536 is not a port (0-65535)"],
    [["--port", ""], "--port needs a value"],
    [["--rules"], "--rules needs a value"],
    [["--log"], "--log needs a value"],
    [["--nope", "x"], "--nope"],
    [["--port", "8787", "--port", "8788"], "--port given twice"],
  ] as const) {
    const result = spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      timeout: stageTierMs.step,
      killSignal: "SIGKILL",
    });
    if (result.error) throw result.error;
    // 종료 코드 2는 인수 거절만 쓴다. 듣기 시작했다는 줄도 없어야 한다.
    assert.deepEqual(
      {
        status: result.status,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
      },
      {
        status: 2,
        signal: null,
        stdout: "",
        stderr: `bad argument: ${why}\n${usage}\n`,
      },
      args.join(" ")
    );
  }
});

test("prints its help and does not listen", () => {
  const result = spawnSync(process.execPath, [script, "--help"], {
    encoding: "utf8",
    timeout: stageTierMs.step,
    killSignal: "SIGKILL",
  });
  if (result.error) throw result.error;
  assert.deepEqual(
    {
      status: result.status,
      signal: result.signal,
      stdout: result.stdout,
      stderr: result.stderr,
    },
    {
      status: 0,
      signal: null,
      stdout: `${[
        "OpenAI-compatible stand-in for a self-hosted reference app, so its AI states render without a real key.",
        usage,
        "Serves GET /v1/models and POST /v1/chat/completions (plain and stream: true). Point the app at",
        "http://127.0.0.1:<port>/v1 with key sk-dummy. The port is 8787 when not given; 0 takes a free one, and the line",
        '"mock-llm on <address>" names the port it got.',
        "",
        'rules.json is an array; the first rule whose `match` regex (case-insensitive; anchor it, "hang" matches "change") hits',
        "the last user message wins (a rule without `match` hits every message). Each rule answers with one of:",
        '  { "match": "^shorter", "reply": "A shorter sentence." }        normal answer',
        '  { "match": "^fail", "status": 500, "error": "upstream down" }   error status with an OpenAI-shaped error body',
        '  { "match": "^slow", "delay": 8000, "reply": "late" }            answer after a delay',
        '  { "match": "^empty", "reply": "" }                              empty content',
        '  { "match": "^hang", "hang": true }                              never answers (client timeout / cancel)',
        '  { "match": "^tool", "message": { "role": "assistant", "content": null, "tool_calls": [...] } }  raw message',
        'Without a matching rule the reply is "mock reply". "status" is 200 (with a reply or message) or an error status (400-599).',
        "A wrong argument ends with exit code 2. A rule whose fields are not these types, or that does not answer, answers 500 naming",
        "the rule; a request that is not a JSON object with a list of messages with roles answers 400, as the API does.",
      ].join("\n")}\n`,
      stderr: "",
    }
  );
});

/** 대역 서버를 띄우고 알린 주소를 돌려준다. `stop`은 멈추라고 보낸 뒤 끝과 출력 전체를 돌려준다. */
async function serve(owner: TieredOwner, args: string[]) {
  const child = owner.ownChild(() =>
    spawn(process.execPath, [script, "--port", "0", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    })
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const closed = owner.observe(child, "close");
  const lines = new OutputLines(child);
  const [line] = await owner.wait(
    owner.observe(lines, "line", { until: lineMatching(announcement) }),
    "MOCK_LLM_READY",
    { unless: owner.observe(lines, "end") }
  );
  const url =
    announcement.exec(line)?.[1] ??
    assert.fail(`mock-llm announced no address: ${line}`);
  return {
    url,
    stop: async () => {
      child.kill("SIGTERM");
      const [code, signal] = await owner.wait(closed, "MOCK_LLM_EXIT");
      return { code, signal, stdout, stderr };
    },
  };
}

/** 서버가 요청마다 쓰는 줄(받은 시각·모양·맞은 규칙·글). 시각은 그 줄에서 읽어 형만 본다. */
function served(
  stdout: string,
  url: string,
  requests: { mode: "plain" | "stream"; rule: number; text: string }[]
) {
  const lines = stdout.split("\n");
  const expected = requests.map(({ mode, rule, text }, index) => {
    const [at = ""] = (lines[index + 1] ?? "").split("\t");
    assert.ok(!Number.isNaN(Date.parse(at)), stdout);
    assert.equal(new Date(at).toISOString(), at, stdout);
    return [at, mode, `rule=${rule}`, JSON.stringify(text)].join("\t");
  });
  return [`mock-llm on ${url}`, ...expected, ""].join("\n");
}

const stoppedBy = (stdout: string, stderr: string) => ({
  code: null,
  signal: "SIGTERM",
  stdout,
  stderr,
});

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
    const server = await serve(owner, ["--rules", rules]);
    assert.doesNotMatch(server.url, /:0\/v1$/);
    const plain = await post(
      owner,
      server.url,
      JSON.stringify({ messages: [{ role: "user", content: "hello" }] })
    );
    // id와 created는 답한 시각에서 나온다. 답에서 읽어 형만 보고 나머지는 통째로 본다.
    const body: unknown = JSON.parse(plain.text);
    assert.ok(
      typeof body === "object" &&
        body !== null &&
        "id" in body &&
        typeof body.id === "string" &&
        "created" in body &&
        typeof body.created === "number",
      plain.text
    );
    assert.match(body.id, /^chatcmpl-mock-\d+$/);
    assert.ok(Number.isInteger(body.created), plain.text);
    assert.deepEqual(
      { status: plain.status, body },
      {
        status: 200,
        body: {
          id: body.id,
          object: "chat.completion",
          created: body.created,
          model: "mock-model",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "mock reply" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        },
      }
    );
    const down = {
      status: 503,
      text: JSON.stringify({
        error: { message: "down", type: "mock_error", code: 503 },
      }),
    };
    // 글이 없는 조각(이미지)은 맞출 글이 없을 뿐 잘못된 요청이 아니다.
    const parts = await post(
      owner,
      server.url,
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
    assert.deepEqual(parts, down);
    const failed = await post(
      owner,
      server.url,
      JSON.stringify({ messages: [{ role: "user", content: "fail now" }] })
    );
    assert.deepEqual(failed, down);
    const ended = await server.stop();
    assert.deepEqual(
      ended,
      stoppedBy(
        served(ended.stdout, server.url, [
          { mode: "plain", rule: -1, text: "hello" },
          { mode: "plain", rule: 0, text: "fail now" },
          { mode: "plain", rule: 0, text: "fail now" },
        ]),
        ""
      )
    );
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
    const server = await serve(owner, [
      "--rules",
      path.join(dir, "rules.json"),
    ]);
    const fieldType = (field: string, type: string) => ({
      code: "FIELD_TYPE",
      field,
      type,
    });
    const reasons: string[] = [];
    for (const [rule, why, reason] of [
      [
        { match: 1, reply: "a" },
        fieldType("match", "string"),
        "has a match that is not text",
      ],
      [
        { match: "^a", status: "500" },
        fieldType("status", "number"),
        "has a status that is not a number",
      ],
      [
        { match: "^a", delay: "1000" },
        fieldType("delay", "number"),
        "has a delay that is not a number",
      ],
      [
        { match: "^a", reply: 3 },
        fieldType("reply", "string"),
        "has a reply that is not text",
      ],
      [
        { match: "^a", hang: "yes" },
        fieldType("hang", "boolean"),
        "has a hang that is not true or false",
      ],
      [
        { match: "^a", message: "text" },
        fieldType("message", "object"),
        "has a message that is not an object",
      ],
      ["not a rule", { code: "NOT_OBJECT" }, "is not an object"],
      // 성공 상태만으로는 답이 없다. 오류 상태(400-599)만 status가 답이다.
      [
        { match: "^a", status: 200 },
        { code: "NO_ANSWER" },
        "does not answer (reply, message, an error status or hang)",
      ],
      [
        { match: "^a", status: 201, reply: "a" },
        { code: "STATUS_RANGE" },
        "has a status that is not 200 or an error status (400-599)",
      ],
      [
        { match: "^a", status: 99, error: "a" },
        { code: "STATUS_RANGE" },
        "has a status that is not 200 or an error status (400-599)",
      ],
      [
        { match: "^a", message: { role: "assistant", content: 3 } },
        { code: "MESSAGE_CONTENT_NOT_TEXT" },
        "has a message without tool_calls whose content is not text",
      ],
      // 도구 호출이 빈 목록인 메시지, 도구 호출과 함께 둔 글이 아닌 content도 답이 아니다.
      [
        {
          match: "^a",
          message: { role: "assistant", content: null, tool_calls: [] },
        },
        { code: "TOOL_CALLS_SHAPE" },
        "has tool_calls that are not a list of tool call objects",
      ],
      [
        {
          match: "^a",
          message: { role: "assistant", content: 3, tool_calls: [{ id: "c" }] },
        },
        { code: "CONTENT_BESIDE_TOOL_CALLS" },
        "has a message whose content beside tool_calls is not text or null",
      ],
    ] as const) {
      writeFileSync(path.join(dir, "rules.json"), JSON.stringify([rule]));
      const answer = await post(
        owner,
        server.url,
        JSON.stringify({ messages: [{ role: "user", content: "a" }] })
      );
      reasons.push(`mock-llm failed: rule 0 ${reason}\n`);
      // 본문은 식별 값으로 보고, 사람이 읽는 글은 아래 오류 출력 전체에서 한 번 본다.
      const { message, ...error } = errorOf(answer.text);
      assert.deepEqual(
        { status: answer.status, message: typeof message, error },
        {
          status: 500,
          message: "string",
          error: { type: "mock_failure", code: "broken_rule", rule: 0, why },
        },
        JSON.stringify(rule)
      );
    }
    // 규칙을 읽다 멈춘 요청은 받은 줄을 쓰지 않는다.
    const ended = await server.stop();
    assert.deepEqual(
      ended,
      stoppedBy(served(ended.stdout, server.url, []), reasons.join(""))
    );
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
    const server = await serve(owner, ["--rules", file]);
    const body = JSON.stringify({ messages: [{ role: "user", content: "a" }] });
    // 읽기·풀이 실패의 글은 Node가 만든다. 같은 실행 환경에서 같은 일을 해 기대 글을 얻는다.
    // 기다린 실패만 기대 글로 삼고, 다른 실패는 그대로 드러낸다.
    const failureOf = (
      work: () => unknown,
      expected: (error: unknown) => boolean
    ) => {
      try {
        work();
      } catch (error) {
        if (!expected(error) || !(error instanceof Error)) throw error;
        return error.message;
      }
      return assert.fail("the work did not fail");
    };
    const reasons: string[] = [];
    for (const [content, code, reason] of [
      [
        undefined,
        "RULES_UNREADABLE",
        failureOf(() => readFileSync(file, "utf8"), hasErrorCode("ENOENT")),
      ],
      [
        "not json",
        "RULES_NOT_JSON",
        failureOf(
          () => JSON.parse("not json"),
          (error) => error instanceof SyntaxError
        ),
      ],
      ["{}", "RULES_NOT_ARRAY", `the rules file is not an array: ${file}`],
    ] as const) {
      if (content !== undefined) writeFileSync(file, content);
      const answer = await post(owner, server.url, body);
      reasons.push(`mock-llm failed: ${reason}\n`);
      const { message, ...error } = errorOf(answer.text);
      assert.deepEqual(
        { status: answer.status, message: typeof message, error },
        {
          status: 500,
          message: "string",
          error: {
            type: "mock_failure",
            code: "broken_rules",
            why: { code, file },
          },
        },
        code
      );
    }
    const ended = await server.stop();
    assert.deepEqual(
      ended,
      stoppedBy(served(ended.stdout, server.url, []), reasons.join(""))
    );
  }
);

// OpenAI API처럼 요청의 모양이 틀리면 400이다.
ownedTest(
  "answers 400 to a request without a message list or with a stream flag that is not true or false",
  "quick",
  async (owner) => {
    const server = await serve(owner, []);
    for (const [body, message] of [
      ["", "the body is not a JSON object"],
      ["{}", "messages is not a list"],
      [JSON.stringify({ messages: "hi" }), "messages is not a list"],
      [
        JSON.stringify({ messages: [{ role: "user", content: 3 }] }),
        "a user message's content is not text or a list of parts",
      ],
      [
        JSON.stringify({ messages: [], stream: "yes" }),
        "stream is not true or false",
      ],
      ["[]", "the body is not a JSON object"],
      [
        JSON.stringify({ messages: [42] }),
        "message 0 is not an object with a role",
      ],
      [
        JSON.stringify({ messages: [{ content: "hi" }] }),
        "message 0 is not an object with a role",
      ],
      [
        JSON.stringify({ messages: [{ role: "user", content: [42] }] }),
        "a part of a user message is not an object",
      ],
      [
        JSON.stringify({
          messages: [{ role: "user", content: [{ type: "text", text: 3 }] }],
        }),
        "a part's text is not text",
      ],
    ] as const) {
      const answer = await post(owner, server.url, body);
      assert.deepEqual(
        answer,
        {
          status: 400,
          text: JSON.stringify({
            error: { message, type: "invalid_request_error" },
          }),
        },
        body
      );
    }
    const ended = await server.stop();
    assert.deepEqual(
      ended,
      stoppedBy(served(ended.stdout, server.url, []), "")
    );
  }
);
