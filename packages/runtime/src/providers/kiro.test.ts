import type { Acquiring } from "@babojubot/process/test-cleanup";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { folderMakeMs } from "@babojubot/process/test-cleanup";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { createKiroProvider as unownedKiroProvider } from "./kiro.ts";
import {
  acpOpening,
  acpOrganizationMcp,
  acpRpc,
  acpWorkspace,
  readRecordedFrames,
  runProviderAcpReplay,
  writeRecordingAcpPeer,
} from "./acp-test-support.ts";
import { required, request, runnerMs, kiroCallLimits } from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";

// `kiro-cli acp` 대화를 재생한다. 프레임 순서는 ACP v1의 initialize, session/new(또는 session/load), session/prompt다.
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
    kiroCallLimits.listModels,
    "the model list was not refused"
  );
const createKiroProvider = providers.owning(
  unownedKiroProvider,
  kiroCallLimits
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

/** 정확한 CLI 인자 배열을 검증하는 가짜 `kiro-cli`를 만든다. 출력 직후 `process.exit()` 대신 `process.exitCode`로 자연 종료한다. */
async function createProbeFixture(root: string): Promise<string> {
  const program = path.join(root, "kiro.mjs");
  await writeFile(
    program,
    [
      "const [mode, ...args] = process.argv.slice(2);",
      "const key = JSON.stringify(args);",
      "if (key === JSON.stringify(['whoami', '--format', 'json'])) {",
      "  if (mode === 'ready') console.log(JSON.stringify({ account: { provider: 'iam' } }));",
      "  else if (mode === 'signed-out-json') { console.log(JSON.stringify({ account: null })); process.exitCode = 1; }",
      "  else if (mode === 'signed-out-json-stderr') { console.error(JSON.stringify({ account: null })); process.exitCode = 1; }",
      "  else if (mode === 'signed-out-stderr') console.error('Not logged in');",
      "  else if (mode === 'unknown-json') console.log(JSON.stringify({}));",
      "  else if (mode === 'legacy-cli') { console.error(\"error: unexpected argument '--format' found\"); process.exitCode = 2; }",
      "  else if (mode === 'legacy-stderr-warn') { console.error(\"error: unexpected argument '--format' found\"); process.exitCode = 2; }",
      "  else if (mode === 'legacy-empty') { console.error(\"error: unexpected argument '--format' found\"); process.exitCode = 2; }",
      "  else if (mode === 'broken') { console.error('internal failure'); process.exitCode = 2; }",
      "  else process.exitCode = 9;",
      "} else if (key === JSON.stringify(['whoami'])) {",
      "  if (mode === 'legacy-cli') console.log('Authenticated with IAM Identity Center');",
      "  else if (mode === 'legacy-stderr-warn') { console.log('Authenticated with IAM Identity Center'); console.error('warning: cache error'); }",
      "  else if (mode === 'legacy-empty') console.log('');",
      "  else process.exitCode = 9;",
      "} else if (key === JSON.stringify(['chat', '--list-models', '--format', 'json'])) {",
      "  if (mode === 'ready') console.log(JSON.stringify({ models: [{ model_id: 'auto', model_name: 'auto' }, { model_id: 'model-a', model_name: 'Model A' }] }, null, 2));",
      "  else if (mode === 'legacy-cli') { console.error(\"error: unexpected argument '--format' found\"); process.exitCode = 2; }",
      "  else if (mode === 'empty-models') console.log(JSON.stringify({ models: [] }));",
      "  else process.exitCode = 9;",
      "} else if (key === JSON.stringify(['chat', '--list-models'])) {",
      "  if (mode === 'legacy-cli') { console.log('  * auto (default)'); console.log('  - model-legacy-1'); }",
      "  else process.exitCode = 9;",
      "} else {",
      "  process.exitCode = 9;",
      "}",
      "",
    ].join("\n")
  );
  return program;
}

describe("Kiro ACP", () => {
  it("declares isolatable: true so isolation mode fails closed without a verified relay", async () => {
    const root = await folders.within(
      folders.make("kiro-meta-"),
      folderMakeMs,
      "the Kiro folder was not made"
    );
    const provider = createKiroProvider({ dataDir: root });
    expect(provider.isolatable).toBe(true);
    expect(provider.credentialRelay).toBeUndefined();
    expect(provider.models).toEqual([]);
  });

  it(
    "gives the organization tools to the session and allows the tool it asks for",
    async () => {
      const { result, activity } = await runProviderAcpReplay(
        folders,
        createKiroProvider,
        kiroCallLimits,
        {
          prefix: "kiro-acp-",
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
    },
    runnerMs([folderMakeMs, kiroCallLimits.execute])
  );

  it(
    "loads the previous session with organization MCP servers instead of starting another",
    async () => {
      const { result } = await runProviderAcpReplay(
        folders,
        createKiroProvider,
        kiroCallLimits,
        {
          prefix: "kiro-load-",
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
    },
    runnerMs([folderMakeMs, kiroCallLimits.execute])
  );

  it(
    "fails the run without sending session/prompt when the chosen model is refused",
    async () => {
      const root = await folders.within(
        folders.make("kiro-model-refused-"),
        folderMakeMs,
        "the Kiro folder was not made"
      );
      const { script, logFile } = await writeRecordingAcpPeer(root, {
        expectedArgs: ["acp"],
        body: [
          "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
          "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'saved' } });",
          "  else if (msg.method === 'session/set_config_option') out({ id: msg.id, error: { message: 'model unavailable' } });",
        ].join("\n"),
      });
      const result = await folders.within(
        createKiroProvider({
          dataDir: root,
          command: [process.execPath, script],
        }).adapter.execute(
          {
            ...request(),
            model: "claude-haiku-5.5",
            workspace: acpWorkspace(root),
          },
          { signal: new AbortController().signal, emit: async () => {} }
        ),
        kiroCallLimits.execute,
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
    runnerMs([folderMakeMs, kiroCallLimits.execute])
  );
});

describe("Kiro readiness and models", () => {
  it(
    "reports ready from structured whoami JSON and parses multi-line model JSON",
    async () => {
      const root = await folders.within(
        folders.make("kiro-ready-"),
        folderMakeMs,
        "the Kiro folder was not made"
      );
      const program = await createProbeFixture(root);
      const signal = new AbortController().signal;
      const provider = createKiroProvider({
        dataDir: root,
        command: [process.execPath, program, "ready"],
      });
      expect(
        await folders.within(
          provider.adapter.checkReadiness(signal),
          kiroCallLimits.checkReadiness,
          "the readiness check did not end"
        )
      ).toEqual({
        status: "ready",
        reason: null,
      });
      expect(
        await folders.within(
          required(provider, "listModels")(signal),
          kiroCallLimits.listModels,
          "the model list did not end"
        )
      ).toEqual([
        { id: "auto", label: "auto" },
        { id: "model-a", label: "Model A" },
      ]);
    },
    runnerMs([
      folderMakeMs,
      kiroCallLimits.checkReadiness,
      kiroCallLimits.listModels,
    ])
  );

  it(
    "falls back to plain whoami and plain list-models when an older CLI rejects --format",
    async () => {
      const root = await folders.within(
        folders.make("kiro-legacy-"),
        folderMakeMs,
        "the Kiro folder was not made"
      );
      const program = await createProbeFixture(root);
      const signal = new AbortController().signal;
      const provider = createKiroProvider({
        dataDir: root,
        id: "kiro-legacy",
        command: [process.execPath, program, "legacy-cli"],
      });
      expect(
        await folders.within(
          provider.adapter.checkReadiness(signal),
          kiroCallLimits.checkReadiness,
          "the readiness check did not end"
        )
      ).toEqual({
        status: "ready",
        reason: null,
      });
      expect(
        await folders.within(
          required(provider, "listModels")(signal),
          kiroCallLimits.listModels,
          "the model list did not end"
        )
      ).toEqual([
        { id: "auto", label: "auto" },
        { id: "model-legacy-1", label: "model-legacy-1" },
      ]);
      const warned = createKiroProvider({
        dataDir: root,
        id: "kiro-legacy-warn",
        command: [process.execPath, program, "legacy-stderr-warn"],
      });
      expect(
        await folders.within(
          warned.adapter.checkReadiness(signal),
          kiroCallLimits.checkReadiness,
          "the readiness check did not end"
        )
      ).toEqual({
        status: "ready",
        reason: null,
      });
    },
    runnerMs([
      folderMakeMs,
      kiroCallLimits.checkReadiness,
      kiroCallLimits.listModels,
      kiroCallLimits.checkReadiness,
    ])
  );

  it(
    "reports product_login_missing when whoami JSON reports account: null or exit-0 stderr reports logged out",
    async () => {
      const root = await folders.within(
        folders.make("kiro-signed-out-"),
        folderMakeMs,
        "the Kiro folder was not made"
      );
      const program = await createProbeFixture(root);
      const signal = new AbortController().signal;
      for (const [id, mode] of [
        ["kiro-out", "signed-out-json"],
        ["kiro-out-json-stderr", "signed-out-json-stderr"],
        ["kiro-out-stderr", "signed-out-stderr"],
      ] as const) {
        const provider = createKiroProvider({
          dataDir: root,
          id,
          command: [process.execPath, program, mode],
        });
        expect(
          await folders.within(
            provider.adapter.checkReadiness(signal),
            kiroCallLimits.checkReadiness,
            "the readiness check did not end"
          )
        ).toEqual({
          status: "not_ready",
          reason: "product_login_missing",
        });
      }
    },
    runnerMs([folderMakeMs, 3 * kiroCallLimits.checkReadiness])
  );

  it(
    "fails closed with check_failed on unrecognized JSON, empty plain stdout, or non-zero failure",
    async () => {
      const root = await folders.within(
        folders.make("kiro-fail-closed-"),
        folderMakeMs,
        "the Kiro folder was not made"
      );
      const program = await createProbeFixture(root);
      const signal = new AbortController().signal;
      for (const [id, mode] of [
        ["kiro-unknown", "unknown-json"],
        ["kiro-empty-plain", "legacy-empty"],
        ["kiro-broken", "broken"],
      ] as const) {
        const provider = createKiroProvider({
          dataDir: root,
          id,
          command: [process.execPath, program, mode],
        });
        expect(
          await folders.within(
            provider.adapter.checkReadiness(signal),
            kiroCallLimits.checkReadiness,
            "the readiness check did not end"
          )
        ).toEqual({
          status: "not_ready",
          reason: "check_failed",
        });
      }
    },
    runnerMs([folderMakeMs, 3 * kiroCallLimits.checkReadiness])
  );

  it(
    "rejects empty model lists and reports program_missing for absent binaries",
    async () => {
      const root = await folders.within(
        folders.make("kiro-missing-"),
        folderMakeMs,
        "the Kiro folder was not made"
      );
      const program = await createProbeFixture(root);
      const signal = new AbortController().signal;
      const emptyModels = createKiroProvider({
        dataDir: root,
        id: "kiro-empty",
        command: [process.execPath, program, "empty-models"],
      });
      expect(
        await modelRefusal(required(emptyModels, "listModels")(signal))
      ).toMatchObject({
        message: expect.stringContaining("Kiro returned no models"),
      });
      const missing = createKiroProvider({
        dataDir: root,
        id: "kiro-missing",
        command: [path.join(root, "missing-kiro")],
      });
      expect(
        await folders.within(
          missing.adapter.checkReadiness(signal),
          kiroCallLimits.checkReadiness,
          "the readiness check did not end"
        )
      ).toEqual({
        status: "not_ready",
        reason: "program_missing",
      });
    },
    runnerMs([
      folderMakeMs,
      kiroCallLimits.listModels,
      kiroCallLimits.checkReadiness,
    ])
  );
});
