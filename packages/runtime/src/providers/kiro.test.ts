import { realClock } from "@babojubot/process";
import type { Acquiring } from "@babojubot/process/test-cleanup";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { manualClock } from "@babojubot/process/test-support";
import {
  failureOf,
  neverAborted,
  testFolders,
} from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { createKiroProvider as unownedKiroProvider } from "./kiro.ts";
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
import {
  actedEndImport,
  fixtureFile,
  runtimeFakes,
} from "./fake-programs-support.ts";
import { pointsArgument } from "../../test-fixtures/fixture-point.ts";
import { sharedFixturePoints } from "./fixture-points-support.ts";
import { stoodFor, slowPoint } from "./slow-program-support.ts";
import { probeTimeoutMs } from "./process.ts";
import { request, kiroCallLimits } from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Kiro 시험 폴더가 만들어지기까지. */
    KIRO_FOLDER: Record<string, never>;
    /** Kiro 시험의 fixture 파일 쓰기. */
    KIRO_IO: Record<string, never>;
    /** 맡긴 Kiro 준비 확인이 끝나기까지. */
    KIRO_READY: Record<string, never>;
    /** 맡긴 Kiro 모델 목록 조회가 끝나기까지. */
    KIRO_MODELS: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
const providers = providerOwnership(folders);
const fixturePoints = sharedFixturePoints(folders);
const modelRefusal = (listing: Acquiring<unknown>) =>
  folders.rejection(listing, "KIRO_MODELS");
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

async function createProbeFixture(root: string): Promise<string> {
  const program = path.join(root, "kiro.mjs");
  await writeFile(
    program,
    [
      actedEndImport,
      `import { answerLate, enterFixturePoint, takePoints } from ${JSON.stringify(pathToFileURL(fixtureFile("fixture-point.ts")).href)};`,
      "const { points, rest: [mode, ...args] } = takePoints(process.argv.slice(2));",
      "const key = JSON.stringify(args);",
      "if (key === JSON.stringify(['whoami', '--format', 'json'])) {",
      "  if (mode === 'ready') console.log(JSON.stringify({ account: { provider: 'iam' } }));",
      "  else if (mode === 'signed-out-json') { console.log(JSON.stringify({ account: null })); await endActed(1); }",
      "  else if (mode === 'signed-out-json-stderr') { console.error(JSON.stringify({ account: null })); await endActed(1); }",
      "  else if (mode === 'signed-out-stderr') console.error('Not logged in');",
      "  else if (mode === 'unknown-json') console.log(JSON.stringify({}));",
      "  else if (mode === 'legacy-cli') { console.error(\"error: unexpected argument '--format' found\"); await endActed(2); }",
      "  else if (mode === 'legacy-stderr-warn') { console.error(\"error: unexpected argument '--format' found\"); await endActed(2); }",
      "  else if (mode === 'legacy-empty') { console.error(\"error: unexpected argument '--format' found\"); await endActed(2); }",
      "  else if (mode === 'legacy-slow') { await answerLate(points); console.error(\"error: unexpected argument '--format' found\"); await endActed(2); }",
      "  else if (mode === 'broken') { console.error('internal failure'); await endActed(2); }",
      "  else process.exitCode = 9;",
      "} else if (key === JSON.stringify(['whoami'])) {",
      "  if (mode === 'legacy-cli') console.log('Authenticated with IAM Identity Center');",
      "  else if (mode === 'legacy-stderr-warn') { console.log('Authenticated with IAM Identity Center'); console.error('warning: cache error'); }",
      "  else if (mode === 'legacy-empty') console.log('');",
      "  else if (mode === 'legacy-slow') await enterFixturePoint(points, 'plain', 'plain').released;",
      "  else process.exitCode = 9;",
      "} else if (key === JSON.stringify(['chat', '--list-models', '--format', 'json'])) {",
      "  if (mode === 'ready') console.log(JSON.stringify({ models: [{ model_id: 'auto', model_name: 'auto' }, { model_id: 'model-a', model_name: 'Model A' }] }, null, 2));",
      "  else if (mode === 'legacy-cli') { console.error(\"error: unexpected argument '--format' found\"); await endActed(2); }",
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
      "KIRO_FOLDER"
    );
    const provider = createKiroProvider({ dataDir: root, clock: realClock });
    expect(provider.isolatable).toBe(true);
    expect(provider.credentialRelay).toBeUndefined();
    expect(provider.models).toEqual([]);
  });

  it("gives the organization tools to the session and allows the tool it asks for", async () => {
    const { result, activity } = await runProviderAcpReplay(
      folders,
      createKiroProvider,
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
  });

  it("loads the previous session with organization MCP servers instead of starting another", async () => {
    const { result } = await runProviderAcpReplay(folders, createKiroProvider, {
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
      folders.make("kiro-model-refused-"),
      "KIRO_FOLDER"
    );
    const { script, logFile } = await writeRecordingAcpPeer(folders, root, {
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
        command: fake.written(script),
        clock: realClock,
      }).adapter.execute(
        {
          ...request(),
          model: "claude-haiku-5.5",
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

describe("Kiro readiness and models", () => {
  it("reports ready from structured whoami JSON and parses multi-line model JSON", async () => {
    const root = await folders.within(
      folders.make("kiro-ready-"),
      "KIRO_FOLDER"
    );
    const program = await folders.step("KIRO_IO", () =>
      createProbeFixture(root)
    );
    const signal = new AbortController().signal;
    const provider = createKiroProvider({
      dataDir: root,
      command: [...fake.written(program), "ready"],
      clock: realClock,
    });
    expect(
      await folders.within(
        provider.adapter.checkReadiness(signal),
        "KIRO_READY"
      )
    ).toEqual({
      status: "ready",
      reason: null,
    });
    expect(
      await folders.within(provider.listModels(signal), "KIRO_MODELS")
    ).toEqual([
      { id: "auto", label: "auto" },
      { id: "model-a", label: "Model A" },
    ]);
  });

  it("falls back to plain whoami and plain list-models when an older CLI rejects --format", async () => {
    const root = await folders.within(
      folders.make("kiro-legacy-"),
      "KIRO_FOLDER"
    );
    const program = await folders.step("KIRO_IO", () =>
      createProbeFixture(root)
    );
    const signal = new AbortController().signal;
    const provider = createKiroProvider({
      dataDir: root,
      id: "kiro-legacy",
      command: [...fake.written(program), "legacy-cli"],
      clock: realClock,
    });
    expect(
      await folders.within(
        provider.adapter.checkReadiness(signal),
        "KIRO_READY"
      )
    ).toEqual({
      status: "ready",
      reason: null,
    });
    expect(
      await folders.within(provider.listModels(signal), "KIRO_MODELS")
    ).toEqual([
      { id: "auto", label: "auto" },
      { id: "model-legacy-1", label: "model-legacy-1" },
    ]);
    const warned = createKiroProvider({
      dataDir: root,
      id: "kiro-legacy-warn",
      command: [...fake.written(program), "legacy-stderr-warn"],
      clock: realClock,
    });
    expect(
      await folders.within(warned.adapter.checkReadiness(signal), "KIRO_READY")
    ).toEqual({
      status: "ready",
      reason: null,
    });
  });

  it("gives the older spelling only what is left of one limit", async () => {
    const root = await folders.within(
      folders.make("kiro-legacy-slow-"),
      "KIRO_FOLDER"
    );
    const program = await folders.step("KIRO_IO", () =>
      createProbeFixture(root)
    );
    const clock = manualClock();
    const points = fixturePoints.scene();
    const provider = createKiroProvider({
      dataDir: root,
      id: "kiro-legacy-slow",
      command: [
        ...fake.written(program),
        "legacy-slow",
        pointsArgument(points.address),
      ],
      clock,
    });
    const checking = provider.adapter.checkReadiness(neverAborted);
    await stoodFor(points, slowPoint, clock, checking, 10_000);
    points.release(slowPoint);
    await points.reached("plain", "SLOW_PROGRAM_REACHED", {
      endsWith: checking,
    });
    expect(clock.untilNext()).toBe(probeTimeoutMs - 10_000);
    clock.advance(probeTimeoutMs - 10_000);
    expect(await folders.within(checking, "KIRO_READY")).toEqual({
      status: "not_ready",
      reason: "check_failed",
    });
  });

  it("reports product_login_missing when whoami JSON reports account: null or exit-0 stderr reports logged out", async () => {
    const root = await folders.within(
      folders.make("kiro-signed-out-"),
      "KIRO_FOLDER"
    );
    const program = await folders.step("KIRO_IO", () =>
      createProbeFixture(root)
    );
    const signal = new AbortController().signal;
    for (const [id, mode] of [
      ["kiro-out", "signed-out-json"],
      ["kiro-out-json-stderr", "signed-out-json-stderr"],
      ["kiro-out-stderr", "signed-out-stderr"],
    ] as const) {
      const provider = createKiroProvider({
        dataDir: root,
        id,
        command: [...fake.written(program), mode],
        clock: realClock,
      });
      expect(
        await folders.within(
          provider.adapter.checkReadiness(signal),
          "KIRO_READY"
        )
      ).toEqual({
        status: "not_ready",
        reason: "product_login_missing",
      });
    }
  });

  it("fails closed with check_failed on unrecognized JSON, empty plain stdout, or non-zero failure", async () => {
    const root = await folders.within(
      folders.make("kiro-fail-closed-"),
      "KIRO_FOLDER"
    );
    const program = await folders.step("KIRO_IO", () =>
      createProbeFixture(root)
    );
    const signal = new AbortController().signal;
    for (const [id, mode] of [
      ["kiro-unknown", "unknown-json"],
      ["kiro-empty-plain", "legacy-empty"],
      ["kiro-broken", "broken"],
    ] as const) {
      const provider = createKiroProvider({
        dataDir: root,
        id,
        command: [...fake.written(program), mode],
        clock: realClock,
      });
      expect(
        await folders.within(
          provider.adapter.checkReadiness(signal),
          "KIRO_READY"
        )
      ).toEqual({
        status: "not_ready",
        reason: "check_failed",
      });
    }
  });

  it("rejects empty model lists and reports program_missing for absent binaries", async () => {
    const root = await folders.within(
      folders.make("kiro-missing-"),
      "KIRO_FOLDER"
    );
    const program = await folders.step("KIRO_IO", () =>
      createProbeFixture(root)
    );
    const signal = new AbortController().signal;
    const emptyModels = createKiroProvider({
      dataDir: root,
      id: "kiro-empty",
      command: [...fake.written(program), "empty-models"],
      clock: realClock,
    });
    expect(await modelRefusal(emptyModels.listModels(signal))).toEqual(
      failureOf(ModelListFailure, { code: "NO_MODELS" })
    );
    const missing = createKiroProvider({
      dataDir: root,
      id: "kiro-missing",
      command: [path.join(root, "missing-kiro")],
      clock: realClock,
    });
    expect(
      await folders.within(missing.adapter.checkReadiness(signal), "KIRO_READY")
    ).toEqual({
      status: "not_ready",
      reason: "program_missing",
    });
  });
});
