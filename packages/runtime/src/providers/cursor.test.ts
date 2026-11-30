import { access, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { acquireListener, awaitedLater } from "@babojubot/process/test-cleanup";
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

// `probeAcpModels`의 정리 실패(`done.ended === false`) 경로를 결정적으로 검증하기 위해 `launchTree` 경계 대역을 건다.
vi.mock("@babojubot/process", async (original) =>
  (await import("./test-folders.ts")).owningLaunchTree(await original())
);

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
      "} else if (mode === 'ready-plain-logged-in-as' && statusJson) {",
      "  console.log('Logged in as alice@example.com');",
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
      "} else if (mode === 'unknown-json' && statusJson) {",
      "  console.log(JSON.stringify({ status: 'unknown' }));",
      "} else if (mode === 'unknown-json-auth-note' && statusJson) {",
      "  console.log(JSON.stringify({ status: 'ok', message: 'Authentication method: oauth' }));",
      "} else if (mode === 'conflict-bool-status' && statusJson) {",
      "  console.log(JSON.stringify({ isAuthenticated: true, status: 'unauthenticated' }));",
      "} else if (mode === 'wrong-type-bool-status' && statusJson) {",
      "  console.log(JSON.stringify({ isAuthenticated: 'false', status: 'authenticated' }));",
      "} else if (mode === 'array-wrapped-ready' && statusJson) {",
      "  console.log(JSON.stringify([{ isAuthenticated: true }]));",
      "} else if (mode === 'nested-ready' && statusJson) {",
      "  console.log(JSON.stringify({ outer: { isAuthenticated: true } }));",
      "} else if (mode === 'conflict-stdout-stderr' && statusJson) {",
      "  console.log(JSON.stringify({ isAuthenticated: true }));",
      "  console.error('Not logged in');",
      "} else if (mode === 'conflict-signed-out-vs-ready-stderr' && statusJson) {",
      "  console.log(JSON.stringify({ isAuthenticated: false }));",
      "  console.error(JSON.stringify({ isAuthenticated: true }));",
      "} else if (mode === 'conflict-ready-vs-invalid-stderr-json' && statusJson) {",
      "  console.log(JSON.stringify({ isAuthenticated: true }));",
      "  console.error(JSON.stringify({ isAuthenticated: true, status: 'unauthenticated' }));",
      "} else if (mode === 'ambiguous-plain-sentence' && statusJson) {",
      "  console.log('Check whether you are logged in.');",
      "} else if (mode === 'ambiguous-conditional-plain' && statusJson) {",
      "  console.log('You are logged in if the account is configured.');",
      "} else if (mode === 'ambiguous-example-plain' && statusJson) {",
      "  console.log('Logged in as an example only.');",
      "} else if (mode === 'ambiguous-sample-plain' && statusJson) {",
      "  console.log('Authenticated with a sample account.');",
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
      "} else if (mode === 'unrelated-invalid-and-format' && statusJson) {",
      "  console.error('invalid config');",
      "  console.error('Usage: agent status [--format json]');",
      "  process.exitCode = 2;",
      "} else if (mode === 'unrelated-invalid-and-format' && statusPlain) {",
      "  console.log('You are logged in.');",
      "} else if (mode === 'same-line-non-option-format' && statusJson) {",
      "  console.error('Invalid configuration while processing --format');",
      "  process.exitCode = 2;",
      "} else if (mode === 'same-line-non-option-format' && statusPlain) {",
      "  console.log('You are logged in.');",
      "} else if (mode === 'signed-out-plain' && statusJson) {",
      "  console.error('Not logged in');",
      "  process.exitCode = 1;",
      "} else if (mode === 'auth-required' && statusJson) {",
      "  console.error('Authentication required.');",
      "  process.exitCode = 1;",
      "} else if (mode === 'nonzero-array-401' && statusJson) {",
      "  console.log(JSON.stringify([{ accountId: 401 }]));",
      "  process.exitCode = 1;",
      "} else if (mode === 'nonzero-mixed-json-plain' && statusJson) {",
      "  console.error(JSON.stringify({ level: 'error' }) + '\\nNot logged in');",
      "  process.exitCode = 1;",
      "} else if (mode === 'nonzero-auth-note' && statusJson) {",
      "  console.error('Authentication cache refreshed');",
      "  process.exitCode = 2;",
      "} else if (mode === 'nonzero-multi-json' && statusJson) {",
      "  console.log(JSON.stringify({ level: 'info' }) + '\\n' + JSON.stringify({ isAuthenticated: false }));",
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

/** 자식이 요청을 보낼 때 `onHit`을 실행하고 즉시 응답하는 1회용 HTTP 게이트를 연다. */
async function openHttpGate(onHit: () => void): Promise<string> {
  const server = await acquireListener(
    folders,
    () =>
      http.createServer((_req, res) => {
        onHit();
        res.writeHead(200);
        res.end("ok");
      }),
    { port: 0, host: "127.0.0.1" },
    "the probe abort gate"
  );
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("missing gate port");
  return `http://127.0.0.1:${address.port}/`;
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
  it("accepts verified authenticated JSON and exact single-token plain status lines", async () => {
    const root = await folders.make("cursor-ready-");
    const program = await createStatusFixture(root);
    const signal = new AbortController().signal;
    for (const [id, mode] of [
      ["cursor-ready-bool", "ready-json"],
      ["cursor-ready-status", "ready-status-field"],
      ["cursor-ready-plain-as", "ready-plain-logged-in-as"],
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

  it("fails closed with check_failed and exact warnings on conflicting, malformed, ambiguous, or non-zero status output", async () => {
    const root = await folders.make("cursor-fail-closed-");
    const program = await createStatusFixture(root);
    const signal = new AbortController().signal;
    const warnSpy = folders.acquire(
      () => vi.spyOn(console, "warn"),
      async (spy) => {
        spy.mockRestore();
      },
      "console.warn observation spy"
    );

    const cases = [
      [
        "cursor-unknown",
        "unknown-json",
        "[provider] the cursor-unknown readiness check returned an unexpected status payload",
      ],
      [
        "cursor-unknown-note",
        "unknown-json-auth-note",
        "[provider] the cursor-unknown-note readiness check returned an unexpected status payload",
      ],
      [
        "cursor-conflict-bool",
        "conflict-bool-status",
        "[provider] the cursor-conflict-bool readiness check returned an unexpected status payload",
      ],
      [
        "cursor-wrong-type",
        "wrong-type-bool-status",
        "[provider] the cursor-wrong-type readiness check returned an unexpected status payload",
      ],
      [
        "cursor-array-ready",
        "array-wrapped-ready",
        "[provider] the cursor-array-ready readiness check returned an unexpected status payload",
      ],
      [
        "cursor-nested-ready",
        "nested-ready",
        "[provider] the cursor-nested-ready readiness check returned an unexpected status payload",
      ],
      [
        "cursor-conflict-streams",
        "conflict-stdout-stderr",
        "[provider] the cursor-conflict-streams readiness check returned conflicting stdout and stderr status",
      ],
      [
        "cursor-conflict-reverse",
        "conflict-signed-out-vs-ready-stderr",
        "[provider] the cursor-conflict-reverse readiness check returned conflicting stdout and stderr status",
      ],
      [
        "cursor-conflict-invalid-stderr",
        "conflict-ready-vs-invalid-stderr-json",
        "[provider] the cursor-conflict-invalid-stderr readiness check returned an unexpected status payload",
      ],
      [
        "cursor-ambiguous-plain",
        "ambiguous-plain-sentence",
        "[provider] the cursor-ambiguous-plain readiness check returned an unexpected response",
      ],
      [
        "cursor-ambiguous-conditional",
        "ambiguous-conditional-plain",
        "[provider] the cursor-ambiguous-conditional readiness check returned an unexpected response",
      ],
      [
        "cursor-ambiguous-example",
        "ambiguous-example-plain",
        "[provider] the cursor-ambiguous-example readiness check returned an unexpected response",
      ],
      [
        "cursor-ambiguous-sample",
        "ambiguous-sample-plain",
        "[provider] the cursor-ambiguous-sample readiness check returned an unexpected response",
      ],
      [
        "cursor-stderr-ready",
        "stderr-ready-json",
        "[provider] the cursor-stderr-ready readiness check returned an unexpected response",
      ],
      [
        "cursor-no-fallback-lines",
        "unrelated-invalid-and-format",
        "[provider] the cursor-no-fallback-lines readiness check failed (exit 2)",
      ],
      [
        "cursor-no-fallback-same-line",
        "same-line-non-option-format",
        "[provider] the cursor-no-fallback-same-line readiness check failed (exit 2)",
      ],
      [
        "cursor-nonzero-array-401",
        "nonzero-array-401",
        "[provider] the cursor-nonzero-array-401 readiness check failed (exit 1)",
      ],
      [
        "cursor-nonzero-mixed",
        "nonzero-mixed-json-plain",
        "[provider] the cursor-nonzero-mixed readiness check failed (exit 1)",
      ],
      [
        "cursor-nonzero-auth-note",
        "nonzero-auth-note",
        "[provider] the cursor-nonzero-auth-note readiness check failed (exit 2)",
      ],
      [
        "cursor-nonzero-multi-json",
        "nonzero-multi-json",
        "[provider] the cursor-nonzero-multi-json readiness check failed (exit 1)",
      ],
      [
        "cursor-nonzero-json",
        "nonzero-positive-json",
        "[provider] the cursor-nonzero-json readiness check failed (exit 1)",
      ],
      [
        "cursor-nonzero-plain",
        "nonzero-positive-plain",
        "[provider] the cursor-nonzero-plain readiness check failed (exit 2)",
      ],
      [
        "cursor-broken",
        "broken",
        "[provider] the cursor-broken readiness check failed (exit 2)",
      ],
    ] as const;

    for (const [id, mode] of cases) {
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
    expect(warnSpy.mock.calls).toEqual(
      cases.map(([, , expectedWarning]) => [expectedWarning])
    );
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

  it("rejects malformed fallback configOptions (entries, ids, duplicates, options), malformed updates, and malformed availableModels", async () => {
    const payloads = [
      [
        "flat-bad",
        {
          sessionId: "probe-flat",
          configOptions: [
            {
              id: "model",
              category: "model",
              options: [
                { value: "default", name: "Auto" },
                { value: "", name: "Broken" },
              ],
            },
          ],
          models: {
            availableModels: [{ modelId: "default", name: "Auto" }],
          },
        },
        undefined,
      ],
      [
        "group-bad",
        {
          sessionId: "probe-group",
          configOptions: [
            {
              id: "model",
              category: "model",
              options: [
                { value: "default", name: "Auto" },
                { group: "Featured", options: [{ value: "composer-2.5" }] },
              ],
            },
          ],
        },
        undefined,
      ],
      [
        "config-bad-type",
        {
          sessionId: "probe-cfg-bad",
          configOptions: "not-an-array",
          models: {
            availableModels: [{ modelId: "default", name: "Auto" }],
          },
        },
        undefined,
      ],
      [
        "model-entry-numeric-id",
        {
          sessionId: "probe-num-id",
          configOptions: [
            {
              category: "model",
              id: 123,
              options: [{ value: "default", name: "Auto" }],
            },
          ],
          models: {
            availableModels: [{ modelId: "old-model", name: "Old model" }],
          },
        },
        undefined,
      ],
      [
        "model-entry-missing-id",
        {
          sessionId: "probe-missing-id",
          configOptions: [
            {
              category: "model",
              options: [{ value: "default", name: "Auto" }],
            },
          ],
          models: {
            availableModels: [{ modelId: "old-model", name: "Old model" }],
          },
        },
        undefined,
      ],
      [
        "duplicate-model-entries",
        {
          sessionId: "probe-dup-model",
          configOptions: [
            {
              category: "model",
              id: "model-a",
              options: [{ value: "default", name: "Auto" }],
            },
            {
              category: "model",
              id: "model-b",
              options: [{ value: "composer-2.5", name: "Composer 2.5" }],
            },
          ],
        },
        undefined,
      ],
      [
        "non-object-config-entry",
        {
          sessionId: "probe-non-obj",
          configOptions: ["unexpected-entry"],
          models: {
            availableModels: [{ modelId: "old-model", name: "Old model" }],
          },
        },
        undefined,
      ],
      [
        "available-bad",
        {
          sessionId: "probe-avail-bad",
          configOptions: [],
          models: {
            availableModels: [
              { modelId: "default", name: "Auto" },
              { modelId: 123, name: "Broken" },
            ],
          },
        },
        undefined,
      ],
      [
        "invalid-update-overrides-session-new",
        {
          sessionId: "probe-bad-update",
          configOptions: [
            {
              id: "model",
              category: "model",
              options: [{ value: "default", name: "Auto" }],
            },
          ],
        },
        {
          sessionId: "probe-bad-update",
          update: {
            sessionUpdate: "config_option_update",
            configOptions: "not-an-array",
          },
        },
      ],
    ] as const;

    for (const [label, sessionResult, updateFrame] of payloads) {
      const root = await folders.make(`cursor-fallback-${label}-`);
      const { script } = await writeRecordingAcpPeer(root, {
        expectedArgs: ["acp"],
        body: [
          "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
          `  else if (msg.method === 'session/new') { out({ id: msg.id, result: ${JSON.stringify(sessionResult)} });${updateFrame ? ` out({ method: 'session/update', params: ${JSON.stringify(updateFrame)} });` : ""} }`,
          "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, error: { code: -32601, message: 'Method not found' } });",
        ].join("\n"),
      });
      const listModels = createCursorProvider({
        dataDir: root,
        id: `cursor-${label}`,
        command: [process.execPath, script],
      }).listModels;
      if (!listModels) throw new Error("listModels missing");
      await expect(listModels(new AbortController().signal)).rejects.toThrow(
        /^ACP session model list returned an unexpected shape$/
      );
    }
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
    ).rejects.toThrow(/^ACP model catalog returned an unexpected shape$/);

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
    ).rejects.toThrow(/^Cursor returned no models$/);
    const emptyFrames = await readRecordedFrames(empty.logFile);
    expect(emptyFrames).toContainEqual({
      jsonrpc: "2.0",
      id: 99,
      result: { outcome: { outcome: "cancelled" } },
    });
  });

  it("reports an abort error when cancelled in flight or after receiving models during cleanup", async () => {
    const inFlightRoot = await folders.make("cursor-models-abort-inflight-");
    const inFlightController = new AbortController();
    const inFlightGate = await openHttpGate(() => inFlightController.abort());
    const inFlight = await writeRecordingAcpPeer(inFlightRoot, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-wait' } });",
        `  else if (msg.method === 'cursor/list_available_models') { await fetch(${JSON.stringify(inFlightGate)}); }`,
      ].join("\n"),
    });
    const inFlightList = createCursorProvider({
      dataDir: inFlightRoot,
      id: "cursor-abort-inflight",
      command: [process.execPath, inFlight.script],
    }).listModels;
    if (!inFlightList) throw new Error("listModels missing");
    const pendingInFlight = awaitedLater(
      inFlightList(inFlightController.signal)
    );
    await expect(pendingInFlight).rejects.toThrow(
      /^Cursor model probe aborted$/
    );

    const cleanupRoot = await folders.make("cursor-models-abort-cleanup-");
    const cleanupController = new AbortController();
    const cleanupGate = await openHttpGate(() => cleanupController.abort());
    const cleanup = await writeRecordingAcpPeer(cleanupRoot, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-cleanup' } });",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, result: { models: [{ value: 'default', name: 'Auto', configOptions: [] }] } });",
      ].join("\n"),
      // `stdin`이 닫힌 뒤(= 클라이언트가 응답을 받고 `finally` 정리 진입) 게이트에 신호해 정리 중 취소를 발생시킨다.
      afterClose: `await fetch(${JSON.stringify(cleanupGate)});`,
    });
    const cleanupList = createCursorProvider({
      dataDir: cleanupRoot,
      id: "cursor-abort-cleanup",
      command: [process.execPath, cleanup.script],
    }).listModels;
    if (!cleanupList) throw new Error("listModels missing");
    await expect(cleanupList(cleanupController.signal)).rejects.toThrow(
      /^Cursor model probe aborted$/
    );
    const cleanupFrames = await readRecordedFrames(cleanup.logFile);
    expect(cleanupFrames.map((frame) => frame.method)).toEqual([
      "initialize",
      "session/new",
      "cursor/list_available_models",
    ]);
  });

  it("rejects the model probe when tree cleanup is not confirmed even after receiving models", async () => {
    const root = await folders.make("cursor-models-cleanup-fail-");
    const { script } = await writeRecordingAcpPeer(root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-stop-fail' } });",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, result: { models: [{ value: 'default', name: 'Auto', configOptions: [] }] } });",
      ].join("\n"),
    });
    const listModels = createCursorProvider({
      dataDir: root,
      id: "cursor-cleanup-fail",
      command: [process.execPath, script],
    }).listModels;
    if (!listModels) throw new Error("listModels missing");
    await expect(
      folders.treeScene({ failProductStop: "after-stopping" }, () =>
        listModels(new AbortController().signal)
      )
    ).rejects.toThrow(/^Cursor model probe cleanup failed \(TREE_LEFT\)$/);
  });
});
