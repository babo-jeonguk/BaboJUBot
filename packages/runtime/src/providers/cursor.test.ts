import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createCursorProvider as unownedCursorProvider } from "./cursor.ts";
import {
  acpOrganizationMcp,
  acpRpc,
  acpWorkspace,
  readRecordedFrames,
  runProviderAcpReplay,
  writeRecordingAcpPeer,
} from "./acp-test-support.ts";
import { request } from "./test-support.ts";
import { testFolders } from "./test-folders.ts";

// `agent acp` 대화를 재생한다. 프레임 순서는 ACP v1의 initialize, session/new(또는 session/load), session/prompt다.
const folders = testFolders();
const createCursorProvider = folders.owning(unownedCursorProvider);

const prompt = {
  input: { method: "session/prompt", params: { sessionId: "saved" } },
};
const permission = {
  frame: {
    jsonrpc: "2.0",
    id: 50,
    method: "session/request_permission",
    params: {
      sessionId: "saved",
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow" },
        { optionId: "reject", kind: "reject_once", name: "Deny" },
      ],
    },
  },
};
const allowed = {
  input: {
    id: 50,
    result: { outcome: { outcome: "selected", optionId: "allow" } },
  },
};
const opened = [
  { input: { method: "initialize" } },
  acpRpc(1, { result: { protocolVersion: 1 } }),
  { input: { method: "session/new", params: acpOrganizationMcp } },
  acpRpc(2, { result: { sessionId: "saved" } }),
];

/** 정확한 CLI 인자 배열을 검증하는 가짜 `agent`를 만든다. 출력 직후 `process.exit()` 대신 `process.exitCode`로 자연 종료한다. */
async function createProbeFixture(root: string): Promise<string> {
  const program = path.join(root, "cursor-probe.mjs");
  await writeFile(
    program,
    [
      "const [mode, ...args] = process.argv.slice(2);",
      "const statusJson = JSON.stringify(args) === JSON.stringify(['status','--format','json']);",
      "const statusPlain = JSON.stringify(args) === JSON.stringify(['status']);",
      "const models = JSON.stringify(args) === JSON.stringify(['models']);",
      "if (mode === 'ready-json' && statusJson) {",
      "  console.log(JSON.stringify({ isAuthenticated: true }));",
      "} else if (mode === 'signed-out-json' && statusJson) {",
      "  console.log(JSON.stringify({ isAuthenticated: false, status: 'unauthenticated' }));",
      "} else if (mode === 'unknown-json' && statusJson) {",
      "  console.log(JSON.stringify({ status: 'unknown' }));",
      "} else if (mode === 'format-rejected' && statusJson) {",
      "  console.error(\"error: unknown option '--format'\");",
      "  process.exitCode = 2;",
      "} else if (mode === 'format-rejected' && statusPlain) {",
      "  console.log('You are logged in.');",
      "} else if (mode === 'signed-out-plain' && statusJson) {",
      "  console.error('Not logged in');",
      "  process.exitCode = 1;",
      "} else if (mode === 'auth-required' && statusJson) {",
      "  console.error('Authentication required.');",
      "  process.exitCode = 1;",
      "} else if (mode === 'broken' && statusJson) {",
      "  console.error('internal failure');",
      "  process.exitCode = 2;",
      "} else if (mode === 'models-dash' && models) {",
      "  console.log('auto - Automatic');",
      "  console.log('composer-2 - Composer');",
      "} else if (mode === 'models-json' && models) {",
      "  console.log(JSON.stringify([{ id: 'auto', name: 'Auto' }]));",
      "} else if (mode === 'models-bullet' && models) {",
      "  console.log('  * composer-2 (default)');",
      "} else if (mode === 'models-help' && models) {",
      "  console.log('Usage: agent models');",
      "  console.log('  - Help');",
      "} else {",
      "  process.exitCode = 9;",
      "}",
      "",
    ].join("\n")
  );
  return program;
}

describe("Cursor Agent ACP", () => {
  it("declares isolatable: true so isolation mode fails closed without a verified relay", async () => {
    const root = await folders.make("cursor-meta-");
    const provider = createCursorProvider({ dataDir: root });
    expect(provider.isolatable).toBe(true);
    expect(provider.credentialRelay).toBeUndefined();
    expect(provider.models).toEqual([]);
    if (provider.login === undefined) throw new Error("login command missing");
    expect(provider.login.args).toEqual(["login"]);
  });

  it("refuses container execution before starting the program", async () => {
    const root = await folders.make("cursor-container-");
    const result = await createCursorProvider({
      dataDir: root,
    }).adapter.execute(
      { ...request(), execution: "container" },
      { signal: new AbortController().signal, emit: async () => {} }
    );
    expect(result).toEqual({
      stopReason: "failed",
      error:
        "이 프로바이더 연결은 격리 실행에서 쓸 인증 중계가 아직 검증되지 않아 실행하지 않았습니다.",
      summary: null,
      usage: null,
      nextSession: null,
    });
  });

  it("gives the organization tools to the session and allows the tool it asks for", async () => {
    const { result, activity } = await runProviderAcpReplay(
      folders,
      createCursorProvider,
      {
        prefix: "cursor-acp-",
        argv: { acp: true },
        steps: [
          ...opened,
          prompt,
          {
            frame: {
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "saved",
                update: { sessionUpdate: "tool_call", title: "send_message" },
              },
            },
          },
          permission,
          allowed,
          acpRpc(3, { result: { stopReason: "end_turn" } }),
        ],
      }
    );
    expect(result).toEqual({
      stopReason: "completed",
      error: null,
      summary: null,
      usage: null,
      nextSession: { id: "saved" },
    });
    expect(activity).toEqual([
      { type: "progress", text: "프로바이더가 작업을 시작했습니다." },
    ]);
  });

  it("loads the previous session with organization MCP servers instead of starting another", async () => {
    const { result } = await runProviderAcpReplay(
      folders,
      createCursorProvider,
      {
        prefix: "cursor-load-",
        argv: { acp: true },
        steps: [
          { input: { method: "initialize" } },
          acpRpc(1, { result: { protocolVersion: 1 } }),
          {
            input: {
              method: "session/load",
              params: { sessionId: "saved", ...acpOrganizationMcp },
            },
          },
          acpRpc(2, { result: {} }),
          prompt,
          acpRpc(3, { result: { stopReason: "end_turn" } }),
        ],
        patch: { previousSession: { id: "saved" } },
      }
    );
    expect(result).toEqual({
      stopReason: "completed",
      error: null,
      summary: null,
      usage: null,
      nextSession: { id: "saved" },
    });
  });

  it("fails the run without sending session/prompt when the chosen model is refused", async () => {
    const root = await folders.make("cursor-model-refused-");
    const { script, logFile } = await writeRecordingAcpPeer(root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'saved' } });",
        "  else if (msg.method === 'session/set_config_option') out({ id: msg.id, error: { message: 'model unavailable' } });",
      ].join("\n"),
    });
    const result = await createCursorProvider({
      dataDir: root,
      command: [process.execPath, script],
    }).adapter.execute(
      {
        ...request(),
        model: "auto",
        workspace: acpWorkspace(root),
      },
      { signal: new AbortController().signal, emit: async () => {} }
    );
    expect(result).toEqual({
      stopReason: "failed",
      error: "고른 모델을 쓸 수 없어 실행하지 않았습니다.",
      summary: null,
      usage: null,
      nextSession: null,
    });
    const received = await readRecordedFrames(logFile);
    expect(received.map((frame) => frame.method)).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
    ]);
    expect(received[2]?.params).toMatchObject({
      configId: "model",
      value: "default[]",
    });
  });

  it("passes a model id other than auto through unchanged", async () => {
    const root = await folders.make("cursor-model-passthrough-");
    const { script, logFile } = await writeRecordingAcpPeer(root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'saved' } });",
        "  else if (msg.method === 'session/set_config_option') out({ id: msg.id, error: { message: 'model unavailable' } });",
      ].join("\n"),
    });
    await createCursorProvider({
      dataDir: root,
      command: [process.execPath, script],
    }).adapter.execute(
      {
        ...request(),
        model: "gpt-5.2",
        workspace: acpWorkspace(root),
      },
      { signal: new AbortController().signal, emit: async () => {} }
    );
    const received = await readRecordedFrames(logFile);
    expect(received[2]?.params).toMatchObject({
      configId: "model",
      value: "gpt-5.2",
    });
  });
});

describe("Cursor readiness and models", () => {
  it("accepts an authenticated status object and ignores account fields it does not need", async () => {
    const root = await folders.make("cursor-ready-");
    const program = await createProbeFixture(root);
    const signal = new AbortController().signal;
    const provider = createCursorProvider({
      dataDir: root,
      command: [process.execPath, program, "ready-json"],
    });
    await expect(provider.adapter.checkReadiness(signal)).resolves.toEqual({
      status: "ready",
      reason: null,
    });
  });

  it("falls back to a plain logged-in line when the format flag is rejected", async () => {
    const root = await folders.make("cursor-plain-");
    const program = await createProbeFixture(root);
    const signal = new AbortController().signal;
    const provider = createCursorProvider({
      dataDir: root,
      command: [process.execPath, program, "format-rejected"],
    });
    await expect(provider.adapter.checkReadiness(signal)).resolves.toEqual({
      status: "ready",
      reason: null,
    });
  });

  it("reports product_login_missing for a signed-out object, a plain refusal, and an auth error", async () => {
    const root = await folders.make("cursor-signed-out-");
    const program = await createProbeFixture(root);
    const signal = new AbortController().signal;
    for (const [id, mode] of [
      ["cursor-out", "signed-out-json"],
      ["cursor-plain-out", "signed-out-plain"],
      ["cursor-auth", "auth-required"],
    ] as const) {
      const provider = createCursorProvider({
        dataDir: root,
        id,
        command: [process.execPath, program, mode],
      });
      await expect(provider.adapter.checkReadiness(signal)).resolves.toEqual({
        status: "not_ready",
        reason: "product_login_missing",
      });
    }
  });

  it("fails closed on an unknown status object or a non-auth failure", async () => {
    const root = await folders.make("cursor-fail-closed-");
    const program = await createProbeFixture(root);
    const signal = new AbortController().signal;
    for (const [id, mode] of [
      ["cursor-unknown", "unknown-json"],
      ["cursor-broken", "broken"],
    ] as const) {
      const provider = createCursorProvider({
        dataDir: root,
        id,
        command: [process.execPath, program, mode],
      });
      await expect(provider.adapter.checkReadiness(signal)).resolves.toEqual({
        status: "not_ready",
        reason: "check_failed",
      });
    }
  });

  it("reads dash, JSON, and bullet model lists and rejects help text and a missing program", async () => {
    const root = await folders.make("cursor-models-");
    const program = await createProbeFixture(root);
    const signal = new AbortController().signal;
    const dashed = createCursorProvider({
      dataDir: root,
      id: "cursor-dash",
      command: [process.execPath, program, "models-dash"],
    });
    await expect(dashed.listModels?.(signal)).resolves.toEqual([
      { id: "auto", label: "Automatic" },
    ]);
    const json = createCursorProvider({
      dataDir: root,
      id: "cursor-json",
      command: [process.execPath, program, "models-json"],
    });
    await expect(json.listModels?.(signal)).resolves.toEqual([
      { id: "auto", label: "Auto" },
    ]);
    const bullet = createCursorProvider({
      dataDir: root,
      id: "cursor-bullet",
      command: [process.execPath, program, "models-bullet"],
    });
    await expect(bullet.listModels?.(signal)).rejects.toThrow(
      "Cursor returned no models"
    );
    const help = createCursorProvider({
      dataDir: root,
      id: "cursor-help",
      command: [process.execPath, program, "models-help"],
    });
    await expect(help.listModels?.(signal)).rejects.toThrow(
      "Cursor returned no models"
    );
    const missing = createCursorProvider({
      dataDir: root,
      id: "cursor-missing",
      command: [path.join(root, "missing-agent")],
    });
    await expect(missing.adapter.checkReadiness(signal)).resolves.toEqual({
      status: "not_ready",
      reason: "program_missing",
    });
  });
});
