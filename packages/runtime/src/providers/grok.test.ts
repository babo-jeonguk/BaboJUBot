import type { Acquiring } from "@babojubot/process/test-cleanup";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { folderMakeMs } from "@babojubot/process/test-cleanup";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { createGrokProvider as unownedGrokProvider } from "./grok.ts";
import {
  acpOpening,
  acpOrganizationMcp,
  acpRpc,
  acpWorkspace,
  readRecordedFrames,
  runProviderAcpReplay,
  writeRecordingAcpPeer,
} from "./acp-test-support.ts";
import { required, request, runnerMs, grokCallLimits } from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";

// `grok agent --no-leader stdio` 대화를 재생한다. 프레임 순서는 ACP v1의 initialize, session/new(또는 session/load), session/prompt다.
const folders = testFolders();
/** 이 파일의 프로바이더 연결·실행 시도·트리를 같은 소유자에 맡기는 입구. */
const providers = providerOwnership(folders);
/**
 * 모델 목록 조회의 기대한 거절을 소유자의 `rejection`으로 받아 그 이유를 돌려준다(받지 않은 거절은 정리가 원인과 함께 알린다). 조회는
 * 가짜 프로그램 하나의 시작부터 끝까지라 보고하는 기다림 하나의 상한(`waitMs`)으로 기다린다.
 */
const modelRefusal = (listing: Acquiring<unknown>) =>
  folders.rejection(
    listing,
    grokCallLimits.listModels,
    "the model list was not refused"
  );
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

/** 정확한 CLI 인자 배열을 검증하는 가짜 `grok`을 만든다. 출력 직후 `process.exit()` 대신 `process.exitCode`로 자연 종료한다. */
async function createProbeFixture(root: string): Promise<string> {
  const program = path.join(root, "grok.mjs");
  await writeFile(
    program,
    [
      "const [mode, ...args] = process.argv.slice(2);",
      "if (JSON.stringify(args) !== JSON.stringify(['models'])) {",
      "  process.exitCode = 9;",
      "} else if (mode === 'signed-out') {",
      "  console.error('\\u001b[31mNot signed in\\u001b[0m');",
      "  process.exitCode = 1;",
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
      "  process.exitCode = 2;",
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
      folderMakeMs,
      "the Grok folder was not made"
    );
    const provider = createGrokProvider({ dataDir: root });
    expect(provider.isolatable).toBe(true);
    expect(provider.credentialRelay).toBeUndefined();
    expect(provider.models).toEqual([]);
  });

  it(
    "gives the organization tools to the session and allows the tool it asks for",
    async () => {
      const { result, activity } = await runProviderAcpReplay(
        folders,
        createGrokProvider,
        grokCallLimits,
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
    },
    runnerMs([folderMakeMs, grokCallLimits.execute])
  );

  it(
    "loads the previous session with organization MCP servers instead of starting another",
    async () => {
      const { result } = await runProviderAcpReplay(
        folders,
        createGrokProvider,
        grokCallLimits,
        {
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
        }
      );
      expect(result).toEqual({
        stopReason: "completed",
        error: null,
        summary: null,
        usage: null,
        nextSession: { id: "saved" },
      });
    },
    runnerMs([folderMakeMs, grokCallLimits.execute])
  );

  it(
    "fails the run without sending session/prompt when the chosen model is refused",
    async () => {
      const root = await folders.within(
        folders.make("grok-model-refused-"),
        folderMakeMs,
        "the Grok folder was not made"
      );
      const { script, logFile } = await writeRecordingAcpPeer(root, {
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
          command: [process.execPath, script],
        }).adapter.execute(
          {
            ...request(),
            model: "grok-4.5",
            workspace: acpWorkspace(root),
          },
          { signal: new AbortController().signal, emit: async () => {} }
        ),
        grokCallLimits.execute,
        "the run did not end"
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
    },
    runnerMs([folderMakeMs, grokCallLimits.execute])
  );
});

describe("Grok readiness and models", () => {
  it(
    "parses ANSI-colored bullet models while ignoring lowercase and uppercase prose bullets",
    async () => {
      const root = await folders.within(
        folders.make("grok-ready-"),
        folderMakeMs,
        "the Grok folder was not made"
      );
      const program = await createProbeFixture(root);
      const signal = new AbortController().signal;
      const provider = createGrokProvider({
        dataDir: root,
        command: [process.execPath, program, "ready"],
      });
      expect(
        await folders.within(
          provider.adapter.checkReadiness(signal),
          grokCallLimits.checkReadiness,
          "the readiness check did not end"
        )
      ).toEqual({
        status: "ready",
        reason: null,
      });
      expect(
        await folders.within(
          required(provider, "listModels")(signal),
          grokCallLimits.listModels,
          "the model list did not end"
        )
      ).toEqual([
        { id: "grok-4.7", label: "grok-4.7" },
        { id: "grok-4.5", label: "grok-4.5" },
      ]);
    },
    runnerMs([
      folderMakeMs,
      grokCallLimits.checkReadiness,
      grokCallLimits.listModels,
    ])
  );

  it(
    "accepts model-only exit-0 output with bracketed count headers and top-level JSON model arrays",
    async () => {
      const root = await folders.within(
        folders.make("grok-formats-"),
        folderMakeMs,
        "the Grok folder was not made"
      );
      const program = await createProbeFixture(root);
      const signal = new AbortController().signal;

      const modelsOnly = createGrokProvider({
        dataDir: root,
        id: "grok-models-only",
        command: [process.execPath, program, "models-only"],
      });
      expect(
        await folders.within(
          modelsOnly.adapter.checkReadiness(signal),
          grokCallLimits.checkReadiness,
          "the readiness check did not end"
        )
      ).toEqual({
        status: "ready",
        reason: null,
      });
      expect(
        await folders.within(
          required(modelsOnly, "listModels")(signal),
          grokCallLimits.listModels,
          "the model list did not end"
        )
      ).toEqual([{ id: "Grok-4.8", label: "Grok-4.8" }]);

      const digitless = createGrokProvider({
        dataDir: root,
        id: "grok-digitless",
        command: [process.execPath, program, "digitless-model"],
      });
      expect(
        await folders.within(
          digitless.adapter.checkReadiness(signal),
          grokCallLimits.checkReadiness,
          "the readiness check did not end"
        )
      ).toEqual({
        status: "ready",
        reason: null,
      });
      expect(
        await folders.within(
          required(digitless, "listModels")(signal),
          grokCallLimits.listModels,
          "the model list did not end"
        )
      ).toEqual([{ id: "grok-fast", label: "grok-fast" }]);

      const warned = createGrokProvider({
        dataDir: root,
        id: "grok-ready-warn",
        command: [process.execPath, program, "ready-stderr-warn"],
      });
      expect(
        await folders.within(
          warned.adapter.checkReadiness(signal),
          grokCallLimits.checkReadiness,
          "the readiness check did not end"
        )
      ).toEqual({
        status: "ready",
        reason: null,
      });

      const jsonArray = createGrokProvider({
        dataDir: root,
        id: "grok-json-array",
        command: [process.execPath, program, "json-array"],
      });
      expect(
        await folders.within(
          required(jsonArray, "listModels")(signal),
          grokCallLimits.listModels,
          "the model list did not end"
        )
      ).toEqual([{ id: "grok-json-1", label: "Grok JSON 1" }]);
    },
    runnerMs([
      folderMakeMs,
      4 * grokCallLimits.checkReadiness,
      3 * grokCallLimits.listModels,
    ])
  );

  it(
    "reports product_login_missing for ANSI-wrapped signed-out stderr and exit-0 auth prompts",
    async () => {
      const root = await folders.within(
        folders.make("grok-signed-out-"),
        folderMakeMs,
        "the Grok folder was not made"
      );
      const program = await createProbeFixture(root);
      const signal = new AbortController().signal;
      for (const [id, mode] of [
        ["grok-out", "signed-out"],
        ["grok-out-zero", "signed-out-zero"],
        ["grok-out-stderr", "signed-out-stderr"],
      ] as const) {
        const provider = createGrokProvider({
          dataDir: root,
          id,
          command: [process.execPath, program, mode],
        });
        expect(
          await folders.within(
            provider.adapter.checkReadiness(signal),
            grokCallLimits.checkReadiness,
            "the readiness check did not end"
          )
        ).toEqual({
          status: "not_ready",
          reason: "product_login_missing",
        });
      }
    },
    runnerMs([folderMakeMs, 3 * grokCallLimits.checkReadiness])
  );

  it(
    "fails closed with check_failed on help banners with bullets or non-zero failures",
    async () => {
      const root = await folders.within(
        folders.make("grok-fail-closed-"),
        folderMakeMs,
        "the Grok folder was not made"
      );
      const program = await createProbeFixture(root);
      const signal = new AbortController().signal;
      for (const [id, mode] of [
        ["grok-unknown", "unknown-help"],
        ["grok-expired", "expired-line"],
        ["grok-broken", "broken"],
      ] as const) {
        const provider = createGrokProvider({
          dataDir: root,
          id,
          command: [process.execPath, program, mode],
        });
        expect(
          await folders.within(
            provider.adapter.checkReadiness(signal),
            grokCallLimits.checkReadiness,
            "the readiness check did not end"
          )
        ).toEqual({
          status: "not_ready",
          reason: "check_failed",
        });
      }
    },
    runnerMs([folderMakeMs, 3 * grokCallLimits.checkReadiness])
  );

  it(
    "rejects empty model lists and reports program_missing for absent binaries",
    async () => {
      const root = await folders.within(
        folders.make("grok-missing-"),
        folderMakeMs,
        "the Grok folder was not made"
      );
      const program = await createProbeFixture(root);
      const signal = new AbortController().signal;
      const emptyModels = createGrokProvider({
        dataDir: root,
        id: "grok-empty",
        command: [process.execPath, program, "empty-models"],
      });
      expect(
        await modelRefusal(required(emptyModels, "listModels")(signal))
      ).toMatchObject({
        message: expect.stringContaining("Grok returned no models"),
      });
      const missing = createGrokProvider({
        dataDir: root,
        id: "grok-missing",
        command: [path.join(root, "missing-grok")],
      });
      expect(
        await folders.within(
          missing.adapter.checkReadiness(signal),
          grokCallLimits.checkReadiness,
          "the readiness check did not end"
        )
      ).toEqual({
        status: "not_ready",
        reason: "program_missing",
      });
    },
    runnerMs([
      folderMakeMs,
      grokCallLimits.listModels,
      grokCallLimits.checkReadiness,
    ])
  );
});
