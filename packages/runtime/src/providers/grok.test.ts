import { realClock } from "@babojubot/process";
import type { Acquiring } from "@babojubot/process/test-cleanup";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { createGrokProvider as unownedGrokProvider } from "./grok.ts";
import { ModelListFailure } from "./model-list-failure.ts";
import {
  acpOpening,
  acpOrganizationMcp,
  acpRpc,
  acpWorkspace,
  readRecordedFrames,
  runProviderAcpReplay,
  writeRecordingAcpPeer,
} from "./acp-test-support.ts";
import { actedEndImport, runtimeFakes } from "./fake-programs-support.ts";
import { request, grokCallLimits } from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Grok 시험 폴더가 만들어지기까지. */
    GROK_FOLDER: Record<string, never>;
    /** Grok 시험의 fixture 파일 쓰기. */
    GROK_IO: Record<string, never>;
    /** 맡긴 Grok 준비 확인이 끝나기까지. */
    GROK_READY: Record<string, never>;
    /** 맡긴 Grok 모델 목록 조회가 끝나기까지. */
    GROK_LIST: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
const providers = providerOwnership(folders);
const modelRefusal = (listing: Acquiring<unknown>) =>
  folders.rejection(listing, "GROK_LIST");
const createGrokProvider = providers.owning(
  unownedGrokProvider,
  grokCallLimits
);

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

async function createProbeFixture(root: string): Promise<string> {
  const program = path.join(root, "grok.mjs");
  await writeFile(
    program,
    [
      actedEndImport,
      "const [mode, ...args] = process.argv.slice(2);",
      "if (JSON.stringify(args) !== JSON.stringify(['models'])) {",
      "  process.exitCode = 9;",
      "} else if (mode === 'signed-out') {",
      "  console.error('\\u001b[31mNot signed in\\u001b[0m');",
      "  await endActed(1);",
      "} else if (mode === 'signed-out-zero') {",
      "  console.log('Not authenticated. You must be logged in.');",
      "} else if (mode === 'signed-out-stderr') {",
      "  console.error('Not signed in');",
      "} else if (mode === 'unknown-help') {",
      "  console.log('Usage: grok [options]');",
      "  console.log('  - Help');",
      "  console.log('  - Help (show usage)');",
      "  console.log('  - login   Sign in');",
      "  console.log('  - 1. Run diagnostics');",
      "  console.log('  - non-interactive mode');",
      "  console.log('  - v2 API enabled');",
      "} else if (mode === 'expired-line') {",
      "  console.log('Session expired (previously logged in as alice)');",
      "} else if (mode === 'ready-stderr-warn') {",
      "  console.log('You are logged in with grok.com.');",
      "  console.error('warning: telemetry failed');",
      "} else if (mode === 'broken') {",
      "  console.error('internal failure');",
      "  await endActed(2);",
      "} else if (mode === 'models-only') {",
      "  console.log('Available models [2]:');",
      "  console.log('  * Grok-4.8 (default)');",
      "} else if (mode === 'digitless-model') {",
      "  console.log('  * grok-fast (default)');",
      "} else if (mode === 'json-array') {",
      "  console.log(JSON.stringify([{ id: 'grok-json-1', name: 'Grok JSON 1' }]));",
      "} else if (mode === 'empty-models') {",
      "  console.log('You are logged in with grok.com.');",
      "} else if (mode === 'ready') {",
      "  console.log('You are logged in with grok.com.');",
      "  console.log('  - run grok login to switch accounts');",
      "  console.log('  - Run grok login to switch accounts');",
      "  console.log('  \\u001b[32m* grok-4.7 (default)\\u001b[0m');",
      "  console.log('  - grok-4.5');",
      "} else {",
      "  process.exitCode = 9;",
      "}",
      "",
    ].join("\n")
  );
  return program;
}

describe("Grok Build ACP", () => {
  it("declares isolatable: true so isolation mode fails closed without a verified relay", async () => {
    const root = await folders.within(
      folders.make("grok-meta-"),
      "GROK_FOLDER"
    );
    const provider = createGrokProvider({ dataDir: root, clock: realClock });
    expect(provider.isolatable).toBe(true);
    expect(provider.credentialRelay).toBeUndefined();
    expect(provider.models).toEqual([]);
  });

  it("gives the organization tools to the session and allows the tool it asks for", async () => {
    const { result, activity } = await runProviderAcpReplay(
      folders,
      createGrokProvider,
      {
        prefix: "grok-acp-",
        argv: { agent: true, "--no-leader": true, stdio: true },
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
    const { result } = await runProviderAcpReplay(folders, createGrokProvider, {
      prefix: "grok-load-",
      argv: { agent: true, "--no-leader": true, stdio: true },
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
    });
    expect(result).toEqual({
      stopReason: "completed",
      error: null,
      summary: null,
      usage: null,
      nextSession: { id: "saved" },
    });
  });

  it("fails the run without sending session/prompt when the chosen model is refused", async () => {
    const root = await folders.within(
      folders.make("grok-model-refused-"),
      "GROK_FOLDER"
    );
    const { script, logFile } = await writeRecordingAcpPeer(folders, root, {
      expectedArgs: ["agent", "--no-leader", "stdio"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'saved' } });",
        "  else if (msg.method === 'session/set_config_option') out({ id: msg.id, error: { message: 'model unavailable' } });",
      ].join("\n"),
    });
    const result = await folders.within(
      createGrokProvider({
        dataDir: root,
        command: fake.written(script),
        clock: realClock,
      }).adapter.execute(
        {
          ...request(),
          model: "grok-4.5",
          workspace: acpWorkspace(root),
        },
        { signal: new AbortController().signal, emit: async () => {} }
      ),
      "PROVIDER_EXECUTE"
    );
    expect(result).toEqual({
      stopReason: "failed",
      error: "고른 모델을 쓸 수 없어 실행하지 않았습니다.",
      summary: null,
      usage: null,
      nextSession: null,
    });
    const received = await readRecordedFrames(folders, logFile);
    expect(received.map((frame) => frame.method)).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
    ]);
  });
});

describe("Grok readiness and models", () => {
  it("parses ANSI-colored bullet models while ignoring lowercase and uppercase prose bullets", async () => {
    const root = await folders.within(
      folders.make("grok-ready-"),
      "GROK_FOLDER"
    );
    const program = await folders.step("GROK_IO", () =>
      createProbeFixture(root)
    );
    const signal = new AbortController().signal;
    const provider = createGrokProvider({
      dataDir: root,
      command: [...fake.written(program), "ready"],
      clock: realClock,
    });
    expect(
      await folders.within(
        provider.adapter.checkReadiness(signal),
        "GROK_READY"
      )
    ).toEqual({
      status: "ready",
      reason: null,
    });
    expect(
      await folders.within(provider.listModels(signal), "GROK_LIST")
    ).toEqual([
      { id: "grok-4.7", label: "grok-4.7" },
      { id: "grok-4.5", label: "grok-4.5" },
    ]);
  });

  it("accepts model-only exit-0 output with bracketed count headers and top-level JSON model arrays", async () => {
    const root = await folders.within(
      folders.make("grok-formats-"),
      "GROK_FOLDER"
    );
    const program = await folders.step("GROK_IO", () =>
      createProbeFixture(root)
    );
    const signal = new AbortController().signal;

    const modelsOnly = createGrokProvider({
      dataDir: root,
      id: "grok-models-only",
      command: [...fake.written(program), "models-only"],
      clock: realClock,
    });
    expect(
      await folders.within(
        modelsOnly.adapter.checkReadiness(signal),
        "GROK_READY"
      )
    ).toEqual({
      status: "ready",
      reason: null,
    });
    expect(
      await folders.within(modelsOnly.listModels(signal), "GROK_LIST")
    ).toEqual([{ id: "Grok-4.8", label: "Grok-4.8" }]);

    const digitless = createGrokProvider({
      dataDir: root,
      id: "grok-digitless",
      command: [...fake.written(program), "digitless-model"],
      clock: realClock,
    });
    expect(
      await folders.within(
        digitless.adapter.checkReadiness(signal),
        "GROK_READY"
      )
    ).toEqual({
      status: "ready",
      reason: null,
    });
    expect(
      await folders.within(digitless.listModels(signal), "GROK_LIST")
    ).toEqual([{ id: "grok-fast", label: "grok-fast" }]);

    const warned = createGrokProvider({
      dataDir: root,
      id: "grok-ready-warn",
      command: [...fake.written(program), "ready-stderr-warn"],
      clock: realClock,
    });
    expect(
      await folders.within(warned.adapter.checkReadiness(signal), "GROK_READY")
    ).toEqual({
      status: "ready",
      reason: null,
    });

    const jsonArray = createGrokProvider({
      dataDir: root,
      id: "grok-json-array",
      command: [...fake.written(program), "json-array"],
      clock: realClock,
    });
    expect(
      await folders.within(jsonArray.listModels(signal), "GROK_LIST")
    ).toEqual([{ id: "grok-json-1", label: "Grok JSON 1" }]);
  });

  it("reports product_login_missing for ANSI-wrapped signed-out stderr and exit-0 auth prompts", async () => {
    const root = await folders.within(
      folders.make("grok-signed-out-"),
      "GROK_FOLDER"
    );
    const program = await folders.step("GROK_IO", () =>
      createProbeFixture(root)
    );
    const signal = new AbortController().signal;
    for (const [id, mode] of [
      ["grok-out", "signed-out"],
      ["grok-out-zero", "signed-out-zero"],
      ["grok-out-stderr", "signed-out-stderr"],
    ] as const) {
      const provider = createGrokProvider({
        dataDir: root,
        id,
        command: [...fake.written(program), mode],
        clock: realClock,
      });
      expect(
        await folders.within(
          provider.adapter.checkReadiness(signal),
          "GROK_READY"
        )
      ).toEqual({
        status: "not_ready",
        reason: "product_login_missing",
      });
    }
  });

  it("fails closed with check_failed on help banners with bullets or non-zero failures", async () => {
    const root = await folders.within(
      folders.make("grok-fail-closed-"),
      "GROK_FOLDER"
    );
    const program = await folders.step("GROK_IO", () =>
      createProbeFixture(root)
    );
    const signal = new AbortController().signal;
    for (const [id, mode] of [
      ["grok-unknown", "unknown-help"],
      ["grok-expired", "expired-line"],
      ["grok-broken", "broken"],
    ] as const) {
      const provider = createGrokProvider({
        dataDir: root,
        id,
        command: [...fake.written(program), mode],
        clock: realClock,
      });
      expect(
        await folders.within(
          provider.adapter.checkReadiness(signal),
          "GROK_READY"
        )
      ).toEqual({
        status: "not_ready",
        reason: "check_failed",
      });
    }
  });

  it("rejects empty model lists and reports program_missing for absent binaries", async () => {
    const root = await folders.within(
      folders.make("grok-missing-"),
      "GROK_FOLDER"
    );
    const program = await folders.step("GROK_IO", () =>
      createProbeFixture(root)
    );
    const signal = new AbortController().signal;
    const emptyModels = createGrokProvider({
      dataDir: root,
      id: "grok-empty",
      command: [...fake.written(program), "empty-models"],
      clock: realClock,
    });
    expect(await modelRefusal(emptyModels.listModels(signal))).toEqual(
      failureOf(ModelListFailure, { code: "NO_MODELS" })
    );
    const missing = createGrokProvider({
      dataDir: root,
      id: "grok-missing",
      command: [path.join(root, "missing-grok")],
      clock: realClock,
    });
    expect(
      await folders.within(missing.adapter.checkReadiness(signal), "GROK_READY")
    ).toEqual({
      status: "not_ready",
      reason: "program_missing",
    });
  });
});
