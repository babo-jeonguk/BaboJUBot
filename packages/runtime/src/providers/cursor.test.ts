import { access, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { createCursorProvider as unownedCursorProvider } from "./cursor.ts";
import {
  acpOpening,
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

/** 정확한 CLI 인자 배열을 검증하는 가짜 `agent status`를 만든다. 출력 직후 `process.exit()` 대신 `process.exitCode`로 자연 종료한다. */
async function createStatusFixture(root: string): Promise<string> {
  const program = path.join(root, "cursor-status.mjs");
  await writeFile(
    program,
    [
      "const [mode, ...args] = process.argv.slice(2);",
      "const statusJson = JSON.stringify(args) === JSON.stringify(['status','--format','json']);",
      "const statusPlain = JSON.stringify(args) === JSON.stringify(['status']);",
      "if (mode === 'ready-json' && statusJson) {",
      "  console.log(JSON.stringify({ isAuthenticated: true, email: 'user@example.com' }));",
      "} else if (mode === 'ready-status-field' && statusJson) {",
      "  console.log(JSON.stringify({ status: 'authenticated' }));",
      "} else if (mode === 'ready-plain-with-stderr-json-note' && statusJson) {",
      "  console.log('You are logged in.');",
      "  console.error(JSON.stringify({ message: 'Authentication cache refreshed' }));",
      "} else if (mode === 'signed-out-json' && statusJson) {",
      "  console.log(JSON.stringify({ isAuthenticated: false, status: 'unauthenticated' }));",
      "} else if (mode === 'signed-out-json-stderr' && statusJson) {",
      "  console.error(JSON.stringify({ isAuthenticated: false }));",
      "} else if (mode === 'signed-out-json-nonzero' && statusJson) {",
      "  console.log(JSON.stringify({ isAuthenticated: false }));",
      "  process.exitCode = 1;",
      "} else if (mode === 'signed-out-error-json-nonzero' && statusJson) {",
      "  console.error(JSON.stringify({ error: 'Authentication required' }));",
      "  process.exitCode = 1;",
      "} else if (mode === 'mixed-json-and-plain-signed-out-nonzero' && statusJson) {",
      "  console.error(JSON.stringify({ level: 'error' }) + '\\nNot logged in');",
      "  process.exitCode = 1;",
      "} else if (mode === 'unknown-json' && statusJson) {",
      "  console.log(JSON.stringify({ status: 'unknown' }));",
      "} else if (mode === 'unknown-json-auth-note' && statusJson) {",
      "  console.log(JSON.stringify({ status: 'ok', message: 'Authentication method: oauth' }));",
      "} else if (mode === 'format-rejected' && statusJson) {",
      "  console.error(\"error: unknown option '--format'\");",
      "  process.exitCode = 2;",
      "} else if (mode === 'format-rejected' && statusPlain) {",
      "  console.log('You are logged in.');",
      "} else if (mode === 'format-rejected-auth-note' && statusJson) {",
      "  console.error(\"error: unknown option '--format'\");",
      "  process.exitCode = 2;",
      "} else if (mode === 'format-rejected-auth-note' && statusPlain) {",
      "  console.log('You are logged in.');",
      "  console.log('Authentication method: oauth');",
      "  console.error('warning: authentication cache refreshed');",
      "} else if (mode === 'signed-out-plain' && statusJson) {",
      "  console.error('Not logged in');",
      "  process.exitCode = 1;",
      "} else if (mode === 'auth-required' && statusJson) {",
      "  console.error('Authentication required.');",
      "  process.exitCode = 1;",
      "} else if (mode === 'nonzero-positive-json' && statusJson) {",
      "  console.log(JSON.stringify({ isAuthenticated: true }));",
      "  process.exitCode = 1;",
      "} else if (mode === 'nonzero-positive-plain' && statusJson) {",
      "  console.log('You are logged in.');",
      "  console.error('internal failure');",
      "  process.exitCode = 2;",
      "} else if (mode === 'stderr-ready-json' && statusJson) {",
      "  console.error(JSON.stringify({ isAuthenticated: true }));",
      "} else if (mode === 'broken' && statusJson) {",
      "  console.error('internal failure');",
      "  process.exitCode = 2;",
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
    const marker = path.join(root, "spawned.marker");
    const canary = path.join(root, "canary.mjs");
    await writeFile(
      canary,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");\n`
    );
    const result = await createCursorProvider({
      dataDir: root,
      command: [process.execPath, canary],
    }).adapter.execute(
      { ...request(), execution: "container", workspace: acpWorkspace(root) },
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
    await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("gives the organization tools to the session and allows the tool it asks for", async () => {
    const { result, activity } = await runProviderAcpReplay(
      folders,
      createCursorProvider,
      {
        prefix: "cursor-acp-",
        argv: { acp: true },
        steps: [
          ...acpOpening,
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

  it("negotiates parameterizedModelPicker, maps legacy auto to default, and stops when refused", async () => {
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
    expect(received[0]?.params).toMatchObject({
      clientCapabilities: {
        _meta: { parameterizedModelPicker: true },
      },
    });
    expect(received[2]?.params).toMatchObject({
      configId: "model",
      value: "default",
    });
  });

  it("passes non-auto ACP model ids through unchanged and completes when accepted", async () => {
    const root = await folders.make("cursor-model-passthrough-");
    const { script, logFile } = await writeRecordingAcpPeer(root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'saved' } });",
        "  else if (msg.method === 'session/set_config_option') out({ id: msg.id, result: {} });",
        "  else if (msg.method === 'session/prompt') out({ id: msg.id, result: { stopReason: 'end_turn' } });",
      ].join("\n"),
    });
    const result = await createCursorProvider({
      dataDir: root,
      command: [process.execPath, script],
    }).adapter.execute(
      {
        ...request(),
        model: "composer-2.5",
        workspace: acpWorkspace(root),
      },
      { signal: new AbortController().signal, emit: async () => {} }
    );
    expect(result).toEqual({
      stopReason: "completed",
      error: null,
      summary: null,
      usage: null,
      nextSession: { id: "saved" },
    });
    const received = await readRecordedFrames(logFile);
    expect(received.map((frame) => frame.method)).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/prompt",
    ]);
    expect(received[2]?.params).toMatchObject({
      configId: "model",
      value: "composer-2.5",
    });
  });
});

describe("Cursor readiness", () => {
  it("accepts authenticated status JSON, ignores extra account fields, and does not misclassify exit-0 stderr JSON notes", async () => {
    const root = await folders.make("cursor-ready-");
    const program = await createStatusFixture(root);
    const signal = new AbortController().signal;
    for (const [id, mode] of [
      ["cursor-ready-bool", "ready-json"],
      ["cursor-ready-status", "ready-status-field"],
      ["cursor-ready-stderr-note", "ready-plain-with-stderr-json-note"],
    ] as const) {
      const provider = createCursorProvider({
        dataDir: root,
        id,
        command: [process.execPath, program, mode],
      });
      await expect(provider.adapter.checkReadiness(signal)).resolves.toEqual({
        status: "ready",
        reason: null,
      });
    }
  });

  it("falls back to plain status when --format is rejected, without misclassifying benign auth notes", async () => {
    const root = await folders.make("cursor-plain-");
    const program = await createStatusFixture(root);
    const signal = new AbortController().signal;
    for (const [id, mode] of [
      ["cursor-plain", "format-rejected"],
      ["cursor-plain-note", "format-rejected-auth-note"],
    ] as const) {
      const provider = createCursorProvider({
        dataDir: root,
        id,
        command: [process.execPath, program, mode],
      });
      await expect(provider.adapter.checkReadiness(signal)).resolves.toEqual({
        status: "ready",
        reason: null,
      });
    }
  });

  it("reports product_login_missing for signed-out JSON (exit 0 and non-zero), plain refusals, and auth errors", async () => {
    const root = await folders.make("cursor-signed-out-");
    const program = await createStatusFixture(root);
    const signal = new AbortController().signal;
    for (const [id, mode] of [
      ["cursor-out", "signed-out-json"],
      ["cursor-out-stderr-json", "signed-out-json-stderr"],
      ["cursor-out-nonzero", "signed-out-json-nonzero"],
      ["cursor-out-error-nonzero", "signed-out-error-json-nonzero"],
      ["cursor-out-mixed-nonzero", "mixed-json-and-plain-signed-out-nonzero"],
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

  it("fails closed with check_failed on unknown JSON, benign exit-0 auth notes, stderr-only ready JSON, and non-zero exits even with positive output", async () => {
    const root = await folders.make("cursor-fail-closed-");
    const program = await createStatusFixture(root);
    const signal = new AbortController().signal;
    const warnSpy = folders.acquire(
      () => vi.spyOn(console, "warn").mockImplementation(() => {}),
      async (spy) => {
        spy.mockRestore();
      },
      "console.warn spy"
    );

    for (const [id, mode] of [
      ["cursor-unknown", "unknown-json"],
      ["cursor-unknown-note", "unknown-json-auth-note"],
      ["cursor-stderr-ready", "stderr-ready-json"],
      ["cursor-nonzero-json", "nonzero-positive-json"],
      ["cursor-nonzero-plain", "nonzero-positive-plain"],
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
    const logged = warnSpy.mock.calls.map(([message]) => String(message ?? ""));
    expect(logged.some((line) => line.includes("cursor-unknown"))).toBe(true);
    expect(logged.some((line) => line.includes("cursor-unknown-note"))).toBe(
      true
    );
    expect(logged.some((line) => line.includes("cursor-nonzero-json"))).toBe(
      true
    );
    expect(logged.some((line) => line.includes("cursor-broken"))).toBe(true);
  });

  it("reports program_missing when the binary does not exist", async () => {
    const root = await folders.make("cursor-missing-");
    const signal = new AbortController().signal;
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

describe("Cursor ACP model discovery", () => {
  it("lists full selectable models via cursor/list_available_models without mutating model settings", async () => {
    const root = await folders.make("cursor-models-ext-");
    const { script, logFile } = await writeRecordingAcpPeer(root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-1', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Auto' }] }] } });",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, result: { models: [{ value: 'default', name: 'Auto', configOptions: [] }, { value: 'composer-2.5', name: 'Composer 2.5', configOptions: [] }, { value: 'claude-haiku-4-5', name: 'Haiku 4.5', configOptions: [] }] } });",
      ].join("\n"),
    });
    const provider = createCursorProvider({
      dataDir: root,
      command: [process.execPath, script],
    });
    await expect(
      provider.listModels?.(new AbortController().signal)
    ).resolves.toEqual([
      { id: "default", label: "Auto" },
      { id: "composer-2.5", label: "Composer 2.5" },
      { id: "claude-haiku-4-5", label: "Haiku 4.5" },
    ]);
    const received = await readRecordedFrames(logFile);
    expect(received.map((frame) => frame.method)).toEqual([
      "initialize",
      "session/new",
      "cursor/list_available_models",
    ]);
    expect(received[0]?.params).toMatchObject({
      clientCapabilities: {
        _meta: { parameterizedModelPicker: true },
      },
    });
    expect(received[1]?.params).toMatchObject({ mcpServers: [] });
  });

  it("falls back to session/new configOptions (including grouped options and config_option_update) when cursor/list_available_models is unsupported", async () => {
    const root = await folders.make("cursor-models-config-");
    const { script, logFile } = await writeRecordingAcpPeer(root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') {",
        "    out({ method: 'session/update', params: { sessionId: 'probe-2', update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Auto' }, { group: 'Featured', name: 'Featured', options: [{ value: 'composer-2.5', name: 'Composer 2.5' }] }] }] } } });",
        "    out({ id: msg.id, result: { sessionId: 'probe-2', configOptions: [] } });",
        "  }",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, error: { code: -32601, message: 'Method not found' } });",
      ].join("\n"),
    });
    const provider = createCursorProvider({
      dataDir: root,
      command: [process.execPath, script],
    });
    await expect(
      provider.listModels?.(new AbortController().signal)
    ).resolves.toEqual([
      { id: "default", label: "Auto" },
      { id: "composer-2.5", label: "Composer 2.5" },
    ]);
    const received = await readRecordedFrames(logFile);
    expect(received.map((frame) => frame.method)).toEqual([
      "initialize",
      "session/new",
      "cursor/list_available_models",
    ]);
  });

  it("falls back to session/new models.availableModels when configOptions has no model entry", async () => {
    const root = await folders.make("cursor-models-available-");
    const { script } = await writeRecordingAcpPeer(root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-3', models: { currentModelId: 'default', availableModels: [{ modelId: 'default', name: 'Auto' }, { modelId: 'grok-4.6', name: 'Grok 4.6' }] }, configOptions: [] } });",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, error: { code: -32601, message: 'Method not found' } });",
      ].join("\n"),
    });
    const provider = createCursorProvider({
      dataDir: root,
      command: [process.execPath, script],
    });
    await expect(
      provider.listModels?.(new AbortController().signal)
    ).resolves.toEqual([
      { id: "default", label: "Auto" },
      { id: "grok-4.6", label: "Grok 4.6" },
    ]);
  });

  it("fails closed without fallback on non--32601 RPC errors and redacts raw peer error messages", async () => {
    const root = await folders.make("cursor-models-rpc-error-");
    const { script } = await writeRecordingAcpPeer(root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-err', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Auto' }] }] } });",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, error: { code: -32000, message: 'secret-account-token-xyz' } });",
      ].join("\n"),
    });
    const listModels = createCursorProvider({
      dataDir: root,
      id: "cursor-rpc-err",
      command: [process.execPath, script],
    }).listModels;
    if (!listModels) throw new Error("listModels missing");
    await expect(listModels(new AbortController().signal)).rejects.toThrow(
      /^Cursor model probe rejected \(code -32000\)$/
    );
  });

  it("rejects malformed or empty catalog responses and cancels unexpected permission requests during probe", async () => {
    const root = await folders.make("cursor-models-fail-");
    const malformed = await writeRecordingAcpPeer(root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-bad' } });",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, result: { models: [{ value: '', name: 'Broken' }] } });",
      ].join("\n"),
    });
    await expect(
      createCursorProvider({
        dataDir: root,
        id: "cursor-malformed",
        command: [process.execPath, malformed.script],
      }).listModels?.(new AbortController().signal)
    ).rejects.toThrow("ACP model catalog returned an unexpected shape");

    const emptyRoot = await folders.make("cursor-models-empty-");
    const empty = await writeRecordingAcpPeer(emptyRoot, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-empty' } });",
        "  else if (msg.method === 'cursor/list_available_models') {",
        "    promptId = msg.id;",
        "    out({ id: 99, method: 'session/request_permission', params: { sessionId: 'probe-empty', options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }] } });",
        "  } else if (msg.id === 99) {",
        "    out({ id: promptId, result: { models: [] } });",
        "  }",
      ].join("\n"),
    });
    await expect(
      createCursorProvider({
        dataDir: emptyRoot,
        id: "cursor-empty",
        command: [process.execPath, empty.script],
      }).listModels?.(new AbortController().signal)
    ).rejects.toThrow("Cursor returned no models");
    const emptyFrames = await readRecordedFrames(empty.logFile);
    expect(emptyFrames).toContainEqual({
      jsonrpc: "2.0",
      id: 99,
      result: { outcome: { outcome: "cancelled" } },
    });
  });

  it("reports an abort error and cleans up when the model probe signal aborts in flight", async () => {
    const root = await folders.make("cursor-models-abort-");
    const readyFile = path.join(root, "probe-waiting");
    const { script } = await writeRecordingAcpPeer(root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-wait' } });",
        `  else if (msg.method === 'cursor/list_available_models') { appendFileSync(${JSON.stringify(readyFile)}, 'ready\\n'); }`,
      ].join("\n"),
    });
    const controller = new AbortController();
    const listModels = createCursorProvider({
      dataDir: root,
      id: "cursor-abort",
      command: [process.execPath, script],
    }).listModels;
    if (!listModels) throw new Error("listModels missing");
    const pending = awaitedLater(listModels(controller.signal));
    await vi.waitFor(
      async () => {
        await access(readyFile);
      },
      { timeout: 5_000 }
    );
    controller.abort();
    await expect(pending).rejects.toThrow("Cursor model probe aborted");
  });
});
