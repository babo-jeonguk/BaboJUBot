import { access, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import type { Clock } from "@babojubot/process";
import { acquireListener } from "@babojubot/process/test-cleanup";
import { watchDiagnostics, manualClock } from "@babojubot/process/test-support";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { runtimeFakes } from "./fake-programs-support.ts";
import {
  acpWorkspace,
  readRecordedFrames,
  writeRecordingAcpPeer,
} from "./acp-test-support.ts";
import { cancelGraceMs } from "./acp-connection.ts";
import { createAntigravityProvider as unownedAntigravityProvider } from "./antigravity.ts";
import { ModelListFailure } from "./model-list-failure.ts";
import { request, required, antigravityCallLimits } from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Antigravity ACP 시험 폴더가 만들어지기까지. */
    AGY_ACP_FOLDER: Record<string, never>;
    /** 맡긴 Antigravity 모델 목록 조회가 끝나기까지. */
    AGY_LIST: Record<string, never>;
    /** Antigravity ACP 시험의 입력 파일·결과 파일·목록 읽기. */
    AGY_ACP_IO: Record<string, never>;
  }
}

// 프레임 모양은 agy 1.5.4의 실제 출력을 따른다.
const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
const providers = providerOwnership(folders);
const createAntigravityProvider = providers.owning(
  unownedAntigravityProvider,
  antigravityCallLimits
);
const rpc = (id: number, body: Record<string, unknown>) => ({
  frame: { jsonrpc: "2.0", id, ...body },
});
const update = (text: unknown, messageId?: string) => ({
  frame: {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "saved",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
        messageId,
      },
    },
  },
});
const opening = [
  { input: { method: "initialize" } },
  rpc(1, { result: { protocolVersion: 1 } }),
  {
    input: {
      method: "session/new",
      params: {
        mcpServers: [
          {
            type: "http",
            name: "organization",
            headers: [
              { name: "Authorization", value: "Bearer private-run-token" },
            ],
          },
        ],
      },
    },
  },
  rpc(2, { result: { sessionId: "saved" } }),
];
async function run(
  steps: Record<string, unknown>[],
  options: { model?: string; previousSession?: { id: string } } = {}
) {
  const root = await folders.within(folders.make("agy-acp-"), "AGY_ACP_FOLDER");
  const fixture = path.join(root, "fixture.json");
  await folders.step("AGY_ACP_IO", () =>
    writeFile(
      fixture,
      JSON.stringify({
        version: "9.9.9",
        argv: { acp: true, "--dangerously-skip-permissions": true },
        steps,
      })
    )
  );
  const result = await folders.within(
    createAntigravityProvider({
      dataDir: root,
      command: [...fake("replay.mjs"), fixture],
    }).adapter.execute(
      {
        ...request(),
        ...options,
        workspace: { cwd: root, organization: root, personal: root, peers: [] },
      },
      { signal: new AbortController().signal, emit: async () => {} }
    ),
    "PROVIDER_EXECUTE"
  );
  return { result, root };
}
/** 프로그램이 받은 프레임을 남긴다. */
async function runPeer(
  body: string[],
  {
    signal = new AbortController().signal,
    model,
    afterClose,
    clock,
  }: {
    signal?: AbortSignal;
    model?: string;
    afterClose?: string;
    clock?: Clock;
  } = {}
) {
  const root = await folders.within(
    folders.make("agy-peer-"),
    "AGY_ACP_FOLDER"
  );
  const { script, logFile } = await writeRecordingAcpPeer(folders, root, {
    body: body.join("\n"),
    ...(afterClose && { afterClose }),
  });
  const result = await folders.within(
    createAntigravityProvider({
      dataDir: root,
      command: fake.written(script),
      ...(clock && { clock }),
    }).adapter.execute(
      {
        ...request(),
        ...(model && { model }),
        workspace: acpWorkspace(root),
      },
      { signal, emit: async () => {} }
    ),
    "PROVIDER_EXECUTE"
  );
  return { result, received: await readRecordedFrames(folders, logFile) };
}
/** 실패를 알린 실행이 본 요청의 답까지 받았는지 가른다. 답 없이 끝난 실행은 사용량이 없다. */
const sentUsage = {
  inputTokens: 7,
  outputTokens: 2,
  cachedReadTokens: 3,
  cachedWriteTokens: 0,
};
const readUsage = {
  inputTokens: 7,
  outputTokens: 2,
  cacheReadTokens: 3,
  cacheWriteTokens: 0,
  costUsd: null,
};
const prompt = {
  input: { method: "session/prompt", params: { sessionId: "saved" } },
};

it("gives the organization tools only to the ACP session, writes nothing into the workspace, and takes the usage as the program counts it", async () => {
  const { result, root } = await run([
    ...opening,
    prompt,
    update("완료"),
    rpc(3, {
      result: {
        stopReason: "end_turn",
        // 입력은 이미 캐시 읽기를 뺀 값이다(1.5.4).
        usage: {
          inputTokens: 10,
          outputTokens: 4,
          cachedReadTokens: 5,
          cachedWriteTokens: 0,
          thoughtTokens: 0,
          totalTokens: 19,
        },
      },
    }),
    { inputEnd: true },
    { exit: 0 },
  ]);
  expect(result.stopReason).toBe("completed");
  expect(result.nextSession?.id).toBe("saved");
  expect(result.usage).toEqual({
    inputTokens: 10,
    outputTokens: 4,
    cacheReadTokens: 5,
    cacheWriteTokens: 0,
    costUsd: null,
  });
  const missingAgents = await folders.rejection(
    folders.acquire(
      () => access(path.join(root, ".agents")),
      "ends by itself",
      "the absent .agents folder"
    ),
    "AGY_ACP_IO"
  );
  expect({
    code: (missingAgents as NodeJS.ErrnoException).code,
    path: (missingAgents as NodeJS.ErrnoException).path,
  }).toEqual({ code: "ENOENT", path: path.join(root, ".agents") });
});

it.each([
  "Unknown model ID",
  // 거절의 글에 되돌아온 모델 이름은 로그인 문제가 아니다.
  "Unknown model: authentication-test",
])(
  "does not run on another model when the chosen one is refused as %j",
  async (message) => {
    const { result } = await run(
      [
        ...opening,
        {
          input: {
            method: "session/set_model",
            params: { sessionId: "saved", modelId: "gone-model" },
          },
        },
        rpc(3, { error: { code: -32602, message } }),
        // 본 요청을 보내지 않고 입력을 닫는다.
        { inputEnd: true },
        { exit: 0 },
      ],
      { model: "gone-model" }
    );
    expect(result).toEqual({
      stopReason: "failed",
      error: "고른 모델을 쓸 수 없어 실행하지 않았습니다.",
      summary: null,
      usage: null,
      nextSession: null,
    });
  }
);

describe.each(["Authentication required", "Please log in to continue"])(
  "a request the program refuses with %j",
  (message) => {
    const refused = (id: number) =>
      rpc(id, { error: { code: -32000, message } });
    const initialized = opening.slice(0, 2);

    it.each([
      ["initialize", [refused(1)], {}],
      ["session/new", [...initialized, refused(2)], {}],
      [
        "session/load",
        [...initialized, refused(2)],
        { previousSession: { id: "saved" } },
      ],
      ["session/set_model", [...opening, refused(3)], { model: "chosen" }],
      ["session/prompt", [...opening, refused(3)], {}],
    ])("needs a login after %s", async (method, steps, options) => {
      const { result } = await run(
        [
          ...steps.slice(0, -1),
          { input: { method } },
          ...steps.slice(-1),
          // 다른 요청을 더 보내지 않고 입력을 닫는다.
          { inputEnd: true },
          { exit: 0 },
        ],
        options
      );
      expect(result).toEqual({
        stopReason: "failed",
        error: expect.any(String),
        errorCode: "login_required",
        summary: null,
        usage: null,
        nextSession: null,
      });
    });
  }
);

describe("a turn the program ends with its error notice", () => {
  /** 1.5.8까지의 문구다. 이유는 `--log-file`의 기록에만 남는다. */
  const withoutReason = "\n⚠ Agent execution terminated due to error.\n";
  /** 실제 프로그램은 실행 오류를 실패 종료로 알리지 않고 메시지 하나와 end_turn만 보낸다. */
  async function failing(log: string, notice = withoutReason) {
    const root = await folders.within(
      folders.make("agy-acp-error-"),
      "AGY_ACP_FOLDER"
    );
    const script = path.join(root, "agy.mjs");
    await folders.step("AGY_ACP_IO", () =>
      writeFile(
        script,
        `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const at = args.indexOf("--log-file");
if (at < 0) throw new Error("no log file");
const out = (v) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...v }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") out({ id, result: { protocolVersion: 1 } });
  else if (method === "session/new") out({ id, result: { sessionId: "saved" } });
  else if (method === "session/prompt") {
    appendFileSync(args[at + 1], ${JSON.stringify(log)} + "\\n");
    out({ method: "session/update", params: { sessionId: "saved", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ${JSON.stringify(notice)} } } } });
    out({ id, result: { stopReason: "end_turn", usage: ${JSON.stringify(sentUsage)} } });
  }
}`
      )
    );
    return folders.within(
      createAntigravityProvider({
        dataDir: root,
        command: fake.written(script),
      }).adapter.execute(
        {
          ...request(),
          workspace: {
            cwd: root,
            organization: root,
            personal: root,
            peers: [],
          },
        },
        { signal: new AbortController().signal, emit: async () => {} }
      ),
      "PROVIDER_EXECUTE"
    );
  }

  it("fails the run, and needs a login when the program's log says the login was refused", async () => {
    expect(
      await failing(
        "agent executor error: generating and executing: UNAUTHENTICATED (code 401)"
      )
    ).toEqual({
      stopReason: "failed",
      error: expect.any(String),
      errorCode: "login_required",
      summary: null,
      usage: readUsage,
      nextSession: null,
    });
  });

  it("fails the run without blaming the login when the log says something else", async () => {
    const result = await failing(
      "agent executor error: RESOURCE_EXHAUSTED (code 429)"
    );
    expect(result).toEqual({
      stopReason: "failed",
      error: expect.any(String),
      summary: null,
      usage: readUsage,
      nextSession: null,
    });
  });

  it("does not take a number in the program's log for a refused login", async () => {
    const result = await failing(
      "W1224 17:22:21.962433     401 cache.go:303] Cache(peopleInfo): refresh failed",
      "\n⚠ INTERNAL (code 500): refused\n"
    );
    expect(result.stopReason).toBe("failed");
    expect(result.errorCode).toBeUndefined();
    expect(result.usage).toEqual(readUsage);
  });
});

describe("an error notice that gives its reason", () => {
  /** 상류가 보낸 글이다. 결과와 서버 로그에 옮기면 안 된다. */
  const upstreamText = "upstream-detail";
  // 앞의 다섯은 1.6.1이 상류의 실패마다 낸 문구다.
  it.each([
    [[`\n⚠ INVALID_ARGUMENT (code 400): ${upstreamText}\n`], undefined],
    [[`\n⚠ UNAUTHENTICATED (code 401): ${upstreamText}\n`], "login_required"],
    [[`\n⚠ PERMISSION_DENIED (code 403): ${upstreamText}\n`], undefined],
    [[`\n⚠ RESOURCE_EXHAUSTED (code 429): ${upstreamText}\n`], undefined],
    [
      [
        "\n⚠ There was a network issue connecting to the server, please try again.\n",
      ],
      undefined,
    ],
    [
      ["", "\n", `⚠ UNAUTHENTICATED (code 401): ${upstreamText}\n`],
      "login_required",
    ],
    [
      ["\n⚠ UNAUTHENTICATED (co", `de 401): ${upstreamText}\n`],
      "login_required",
    ],
    [
      [`\n⚠ INTERNAL (code 500): ${upstreamText} 401 unauthorized\n`],
      undefined,
    ],
    [
      [
        `\n⚠ UNAUTHENTICATED (code 401): ${upstreamText} Agent execution terminated due to error\n`,
      ],
      "login_required",
    ],
  ])("fails the run on %j", async (pieces, errorCode) => {
    const logged = watchDiagnostics(folders, "warn", "error");
    const { result } = await run([
      ...opening,
      prompt,
      update("before ", "step-1"),
      ...pieces.map((text) => update(text, "step-3")),
      rpc(3, { result: { stopReason: "end_turn", usage: sentUsage } }),
      { inputEnd: true },
      { exit: 0 },
    ]);
    expect(result.stopReason).toBe("failed");
    expect(result.errorCode).toBe(errorCode);
    expect(result.nextSession).toBeNull();
    expect(result.usage).toEqual(readUsage);
    expect(JSON.stringify(result)).not.toContain(upstreamText);
    expect(logged.text()).not.toContain(upstreamText);
  });

  it.each([
    [
      "the model writes the same mark inside its answer",
      [
        update("Done.", "step-1"),
        update("\n⚠ Two tests were skipped.\n", "step-1"),
      ],
    ],
    [
      "the program goes on with another message",
      [
        update("\n⚠ INTERNAL (code 500): refused\n", "step-1"),
        update("Done.", "step-3"),
      ],
    ],
  ])("completes the run when %s", async (_, messages) => {
    const { result } = await run([
      ...opening,
      prompt,
      ...messages,
      rpc(3, { result: { stopReason: "end_turn" } }),
      { inputEnd: true },
      { exit: 0 },
    ]);
    expect(result.stopReason).toBe("completed");
    expect(result.nextSession?.id).toBe("saved");
  });
});

it("reads message content that is not a text as an empty text", async () => {
  // 글로 바꿔 읽거나 건너뛰어 앞 메시지를 마지막으로 두면 오류 알림이 된다.
  const notice = "\n⚠ Agent execution terminated due to error.";
  const { result } = await run([
    ...opening,
    prompt,
    update(notice, "step-1"),
    update([notice], "step-3"),
    rpc(3, { result: { stopReason: "end_turn" } }),
  ]);
  expect(result).toEqual({
    stopReason: "completed",
    error: null,
    summary: null,
    usage: null,
    nextSession: { id: "saved" },
  });
});

describe("an answer outside the protocol", () => {
  it.each([
    ["no result", { id: 3 }],
    ["no version", { id: 3, result: {}, jsonrpc: undefined }],
    ["an empty method", { id: 3, method: "", result: {} }],
  ])("does not run on an unconfirmed model: %s", async (_name, answer) => {
    const line = JSON.stringify({ jsonrpc: "2.0", ...answer }) + "\n";
    const { result, received } = await runPeer(
      [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'saved' } });",
        `  else if (msg.method === 'session/set_model') process.stdout.write(${JSON.stringify(line)});`,
        "  else if (msg.method === 'session/prompt') out({ id: msg.id, result: { stopReason: 'end_turn' } });",
      ],
      { model: "chosen" }
    );
    expect(received.map((frame) => frame.method)).toEqual([
      "initialize",
      "session/new",
      "session/set_model",
    ]);
    expect(result).toMatchObject({ stopReason: "failed", nextSession: null });
  });

  it.each([
    [
      "another protocol version",
      { initialize: { protocolVersion: 2 }, session: { sessionId: "saved" } },
      ["initialize"],
    ],
    [
      "no protocol version",
      { initialize: {}, session: { sessionId: "saved" } },
      ["initialize"],
    ],
    [
      "no session id",
      { initialize: { protocolVersion: 1 }, session: {} },
      ["initialize", "session/new"],
    ],
    [
      "an empty session id",
      { initialize: { protocolVersion: 1 }, session: { sessionId: "" } },
      ["initialize", "session/new"],
    ],
  ])(
    "sends nothing further after %s",
    async (_name, { initialize, session }, sent) => {
      const { result, received } = await runPeer([
        `  if (msg.method === 'initialize') out({ id: msg.id, result: ${JSON.stringify(initialize)} });`,
        `  else if (msg.method === 'session/new') out({ id: msg.id, result: ${JSON.stringify(session)} });`,
        "  else if (msg.method === 'session/prompt') out({ id: msg.id, result: { stopReason: 'end_turn' } });",
      ]);
      expect(received.map((frame) => frame.method)).toEqual(sent);
      expect(result).toMatchObject({ stopReason: "failed", nextSession: null });
    }
  );
});

describe("requests from the program", () => {
  const ask = (id: string, body: object) => ({
    frame: { jsonrpc: "2.0", id, ...body },
  });
  const permission = (...kinds: string[]) => ({
    method: "session/request_permission",
    params: {
      sessionId: "saved",
      options: kinds.map((kind) => ({ optionId: kind, kind, name: kind })),
    },
  });
  const done = rpc(3, { result: { stopReason: "end_turn" } });

  it("allows a tool once before it allows it for good, and refuses what it does not support", async () => {
    const { result } = await run([
      ...opening,
      prompt,
      ask("tool", permission("allow_always", "allow_once")),
      {
        input: {
          id: "tool",
          result: { outcome: { outcome: "selected", optionId: "allow_once" } },
        },
      },
      ask("file", { method: "fs/read_text_file", params: {} }),
      { input: { id: "file", error: { code: -32601 } } },
      done,
    ]);
    expect(result).toMatchObject({ stopReason: "completed" });
  });

  it.each([
    ["cancels", [["allow_always"]], { outcome: "cancelled" }],
    [
      "takes the next one",
      [["allow_always"], "allow_always"],
      { outcome: "selected", optionId: "option-1" },
    ],
  ])(
    "does not read an option whose kind is not a text, and %s",
    async (_name, kinds, outcome) => {
      const options = kinds.map((kind, i) => ({
        optionId: `option-${i}`,
        kind,
        name: "option",
      }));
      const { result, received } = await runPeer([
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'saved' } });",
        `  else if (msg.method === 'session/prompt') { promptId = msg.id; out(${JSON.stringify({ id: "ask", method: "session/request_permission", params: { sessionId: "saved", options } })}); }`,
        "  else if (msg.id === 'ask') out({ id: promptId, result: { stopReason: 'end_turn' } });",
      ]);
      expect(received.at(-1)).toEqual({
        jsonrpc: "2.0",
        id: "ask",
        result: { outcome },
      });
      expect(result).toMatchObject({ stopReason: "completed" });
    }
  );

  /** 프로그램이 이 주소를 부르면 `onHit`를 하고 답한다. */
  const trigger = async (onHit: () => void) => {
    const server = await acquireListener(
      folders,
      () =>
        http.createServer((_request, response) => {
          onHit();
          response.end();
        }),
      { port: 0, host: "127.0.0.1" },
      "a trigger the program calls"
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("the trigger server has no port");
    return `await fetch('http://127.0.0.1:${address.port}/');`;
  };
  const late = `out(${JSON.stringify({ id: "late", ...permission("allow_once") })});`;
  const lastAnswer = `out({ id: promptId, result: { stopReason: 'cancelled', usage: ${JSON.stringify(sentUsage)} } });`;
  const cancelledPeer = (stop: string, onCancel: string) => [
    "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
    "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'saved' } });",
    `  else if (msg.method === 'session/prompt') { promptId = msg.id; ${stop} }`,
    `  else if (msg.method === 'session/cancel') { ${onCancel} }`,
  ];

  it("refuses a permission and still takes the answer while the grace after a cancel runs", async () => {
    const cancel = new AbortController();
    // 시험이 움직이지 않으므로 유예는 지나지 않는다.
    const clock = manualClock();
    const stop = await trigger(() => cancel.abort());
    const { result, received } = await runPeer(
      [
        ...cancelledPeer(stop, late),
        `  else if (msg.id === 'late') ${lastAnswer}`,
      ],
      { signal: cancel.signal, clock }
    );
    expect(received.at(-1)).toEqual({
      jsonrpc: "2.0",
      id: "late",
      result: { outcome: { outcome: "cancelled" } },
    });
    // 사용량은 취소를 알린 뒤 온 본 요청의 답에만 있다.
    expect(result).toMatchObject({ stopReason: "cancelled", usage: readUsage });
    expect(clock.scheduled()).toEqual([]);
  });

  it("closes when the grace after a cancel runs out, and uses nothing that comes later", async () => {
    const cancel = new AbortController();
    const clock = manualClock();
    const stop = await trigger(() => cancel.abort());
    let limits: number[] = [];
    // 프로그램이 취소를 받고 답을 붙잡은 때에 유예를 지나게 한다.
    const passGrace = await trigger(() => {
      limits = clock.scheduled();
      clock.advance(cancelGraceMs);
    });
    const { result, received } = await runPeer(cancelledPeer(stop, passGrace), {
      signal: cancel.signal,
      clock,
      afterClose: `${late} ${lastAnswer} appendFileSync(logFile, '{"method":"answered late"}\\n');`,
    });
    expect(limits).toEqual([cancelGraceMs]);
    expect(received.map(({ method }) => method)).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
      "session/cancel",
      "answered late",
    ]);
    expect(result).toMatchObject({ stopReason: "cancelled", usage: null });
  });
});

describe("usage numbers outside the contract", () => {
  it("leaves only the numbers outside the contract unreported", async () => {
    const warn = watchDiagnostics(folders, "warn");
    const { result } = await run([
      ...opening,
      prompt,
      rpc(3, {
        result: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 1.5,
            outputTokens: -1,
            cachedReadTokens: 5,
            cachedWriteTokens: 0,
          },
        },
      }),
      { inputEnd: true },
      { exit: 0 },
    ]);
    expect(result.stopReason).toBe("completed");
    expect(result.usage).toEqual({
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: 5,
      cacheWriteTokens: 0,
      costUsd: null,
    });
    expect(warn.seen()).toEqual(
      ["inputTokens", "outputTokens"].map((field) => ({
        event: "provider.usage-unreported",
        fields: { provider: "antigravity", field, reason: "invalid_value" },
      }))
    );
  });

  it("reports no usage when the program ends without a result", async () => {
    const { result } = await run([...opening, prompt, { exit: 0 }]);
    expect(result).toEqual({
      stopReason: "failed",
      error: expect.any(String),
      usage: null,
      summary: null,
      nextSession: null,
    });
  });
});

describe("the model list", () => {
  const printing = async (output: string) => {
    const root = await folders.within(
      folders.make("agy-models-"),
      "AGY_ACP_FOLDER"
    );
    const program = path.join(root, "models.mjs");
    await folders.step("AGY_ACP_IO", () =>
      writeFile(program, `process.stdout.write(${JSON.stringify(output)});`)
    );
    return required(
      createAntigravityProvider({
        dataDir: root,
        command: fake.written(program),
      }),
      "listModels"
    );
  };
  const { signal } = new AbortController();

  it("reads one model from each line that names one", async () => {
    const list = await printing("one\tOne\nnotice\n");
    expect(await folders.within(list(signal), "AGY_LIST")).toEqual([
      { id: "one", label: "One" },
    ]);
  });

  it.each([
    ["nothing", ""],
    ["no line that names a model", "Sign in to see models\n"],
  ])("fails when the program prints %s", async (_name, output) => {
    const list = await printing(output);
    expect(await folders.rejection(list(signal), "AGY_LIST")).toEqual(
      failureOf(ModelListFailure, { code: "NO_MODELS" })
    );
  });
});
