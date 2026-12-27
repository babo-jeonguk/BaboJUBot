import { access, readFile, realpath, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  acquireListener,
  type Acquiring,
} from "@babojubot/process/test-cleanup";
import {
  loggedDiagnostics,
  manualClock,
} from "@babojubot/process/test-support";
import { failureOf, ownedSpy, testFolders } from "@babojubot/process/testing";
import { createCursorProvider as unownedCursorProvider } from "./cursor.ts";
import {
  ProtocolClosed,
  ProtocolTimeout,
  ProtocolViolation,
} from "./json-rpc-connection.ts";
import { ModelListFailure } from "./model-list-failure.ts";
import { probeTimeoutMs } from "./process.ts";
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
import { required, request, cursorCallLimits } from "./test-support.ts";
import { acquireLifelines } from "@babojubot/process/lifelines";
import { providerOwnership, type LaunchedLeader } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Cursor 시험 폴더가 만들어지기까지. */
    CURSOR_FOLDER: Record<string, never>;
    /** Cursor 시험의 fixture·marker·상태 파일 읽기·쓰기. */
    CURSOR_IO: Record<string, never>;
    /** 맡긴 Cursor 준비 확인이 끝나기까지. */
    CURSOR_READY: Record<string, never>;
    /** 맡긴 Cursor 모델 목록 조회가 끝나기까지. */
    CURSOR_LIST: Record<string, never>;
  }
}

// `probeAcpModels`의 정리 실패(`done.ended === false`) 경로를 결정적으로 검증하기 위해 `launchTree` 경계 대역을 건다.
vi.mock("@babojubot/process", async (original) =>
  (await import("./test-folders.ts")).owningLaunchTree(await original())
);

const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
const providers = providerOwnership(folders);
const createCursorProvider = providers.owning(
  unownedCursorProvider,
  cursorCallLimits
);
/** 조회는 가짜 ACP 프로그램 하나의 시작부터 끝까지라 그 연결의 모델 목록 상한(`cursorCallLimits.listModels`)으로 기다린다. */
const refusal = (models: Acquiring<unknown>) =>
  folders.rejection(models, "CURSOR_LIST");
const listing = (provider: ReturnType<typeof createCursorProvider>) =>
  required(provider, "listModels")(new AbortController().signal);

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

type StatusAnswer = { stdout?: string; stderr?: string; code?: number };
const json = (value: unknown) => `${JSON.stringify(value)}\n`;
const statusAnswers = {
  "ready-json": {
    stdout: json({ isAuthenticated: true, email: "user@example.com" }),
  },
  "ready-status-field": { stdout: json({ status: "authenticated" }) },
  "ready-both-fields": {
    stdout: json({ isAuthenticated: true, status: "authenticated" }),
  },
  "signed-out-json": {
    stdout: json({ isAuthenticated: false, status: "unauthenticated" }),
  },
  "signed-out-status-field": { stdout: json({ status: "unauthenticated" }) },
  "signed-out-json-nonzero": {
    stdout: json({ isAuthenticated: false }),
    code: 1,
  },
  // 아래는 모두 판정할 수 없는 답이다.
  "unknown-status": { stdout: json({ status: "unknown" }) },
  "no-auth-field": { stdout: json({ email: "user@example.com" }) },
  "conflict-bool-status": {
    stdout: json({ isAuthenticated: true, status: "unauthenticated" }),
  },
  "wrong-type-bool": { stdout: json({ isAuthenticated: "true" }) },
  "array-wrapped": { stdout: json([{ isAuthenticated: true }]) },
  "nested-ready": { stdout: json({ outer: { isAuthenticated: true } }) },
  "ready-with-message": {
    stdout: json({ isAuthenticated: true, message: "Welcome back" }),
  },
  "ready-with-null-error": {
    stdout: json({ isAuthenticated: true, error: null }),
  },
  "signed-out-with-ready-message": {
    stdout: json({ isAuthenticated: false, message: "You are logged in." }),
  },
  "signed-out-with-error": {
    stdout: json({ isAuthenticated: false, error: "Not logged in" }),
  },
  "two-json-lines": {
    stdout: json({ level: "info" }) + json({ isAuthenticated: true }),
  },
  "plain-ready": { stdout: "You are logged in.\n" },
  "plain-logged-in-as": { stdout: "Logged in as alice@example.com\n" },
  "false-then-ready": { stdout: "false\nYou are logged in.\n" },
  "ready-on-stderr": { stderr: json({ isAuthenticated: true }) },
  "signed-out-on-stderr": { stderr: json({ isAuthenticated: false }) },
  "ready-with-stderr-401": {
    stdout: json({ isAuthenticated: true }),
    stderr: "401 Unauthorized\n",
  },
  "ready-with-stderr-notice": {
    stdout: json({ isAuthenticated: true }),
    stderr: "warning: authentication cache refreshed\n",
  },
  "signed-out-with-stderr": {
    stdout: json({ isAuthenticated: false }),
    stderr: "Not logged in\n",
  },
  // 공백·줄바꿈만 있어도 stderr에 낸 출력이다.
  "ready-with-newline-stderr": {
    stdout: json({ isAuthenticated: true }),
    stderr: "\n",
  },
  "signed-out-with-blank-stderr": {
    stdout: json({ isAuthenticated: false }),
    stderr: " \t\r\n",
  },
  "format-rejected": {
    stderr: "error: unknown option '--format'\n",
    code: 2,
  },
  "signed-out-plain-nonzero": { stderr: "Not logged in\n", code: 1 },
  "ready-json-nonzero": { stdout: json({ isAuthenticated: true }), code: 1 },
  broken: { stderr: "internal failure\n", code: 2 },
} satisfies Record<string, StatusAnswer>;
type StatusMode = keyof typeof statusAnswers;

/** 그 밖의 인자에는 `You are logged in.`을 내어, 평문 재시도가 없다는 것을 판정 결과와 호출 기록 양쪽으로 드러낸다. */
async function createStatusFixture(
  root: string
): Promise<{ program: string; calls: string }> {
  const program = path.join(root, "cursor-status.mjs");
  const calls = path.join(root, "cursor-status-calls.jsonl");
  await writeFile(
    program,
    [
      actedEndImport,
      "import { appendFileSync } from 'node:fs';",
      `const answers = ${JSON.stringify(statusAnswers)};`,
      "const [mode, ...args] = process.argv.slice(2);",
      `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');`,
      "const answer = Object.hasOwn(answers, mode) ? answers[mode] : undefined;",
      "if (answer && JSON.stringify(args) === JSON.stringify(['status', '--format', 'json'])) {",
      "  if (answer.stdout) process.stdout.write(answer.stdout);",
      "  if (answer.stderr) process.stderr.write(answer.stderr);",
      "  await endActed(answer.code ?? 0);",
      "} else if (JSON.stringify(args) === JSON.stringify(['status', '--format', 'json'])) {",
      "  process.exitCode = 9;",
      "} else {",
      "  process.stdout.write('You are logged in.\\n');",
      "}",
      "",
    ].join("\n")
  );
  return { program, calls };
}

async function statusCalls(calls: string): Promise<unknown[]> {
  return (await readFile(calls, "utf8"))
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line): unknown => JSON.parse(line));
}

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
    const root = await folders.within(
      folders.make("cursor-meta-"),
      "CURSOR_FOLDER"
    );
    const provider = createCursorProvider({ dataDir: root });
    expect(provider.isolatable).toBe(true);
    expect(provider.credentialRelay).toBeUndefined();
    expect(provider.models).toEqual([]);
    if (provider.login === undefined) throw new Error("login command missing");
    expect(provider.login.args).toEqual(["login"]);
  });

  it("refuses container execution before starting the program", async () => {
    const root = await folders.within(
      folders.make("cursor-container-"),
      "CURSOR_FOLDER"
    );
    const marker = path.join(root, "spawned.marker");
    const canary = path.join(root, "canary.mjs");
    await folders.step("CURSOR_IO", () =>
      writeFile(
        canary,
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");\n`
      )
    );
    const result = await folders.within(
      createCursorProvider({
        dataDir: root,
        command: fake.written(canary),
      }).adapter.execute(
        {
          ...request(),
          execution: "container",
          workspace: acpWorkspace(root),
        },
        { signal: new AbortController().signal, emit: async () => {} }
      ),
      "PROVIDER_EXECUTE"
    );
    expect(result).toEqual({
      stopReason: "failed",
      error:
        "이 프로바이더 연결은 격리 실행에서 쓸 인증 중계가 아직 검증되지 않아 실행하지 않았습니다.",
      summary: null,
      usage: null,
      nextSession: null,
    });
    const missing = await folders.rejection(
      folders.acquire(
        () => access(marker),
        "ends by itself",
        "the canary marker"
      ),
      "CURSOR_IO"
    );
    expect({
      code: (missing as NodeJS.ErrnoException).code,
      path: (missing as NodeJS.ErrnoException).path,
    }).toEqual({ code: "ENOENT", path: marker });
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
    const root = await folders.within(
      folders.make("cursor-model-refused-"),
      "CURSOR_FOLDER"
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
      createCursorProvider({
        dataDir: root,
        command: fake.written(script),
      }).adapter.execute(
        {
          ...request(),
          model: "auto",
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
    expect(received[0]?.params).toEqual({
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        _meta: { parameterizedModelPicker: true },
      },
      clientInfo: { name: "babojubot", version: "0.0.0" },
    });
    expect(received[2]?.params).toEqual({
      sessionId: "saved",
      configId: "model",
      value: "default",
    });
  });

  it("passes non-auto ACP model ids through unchanged and completes when accepted", async () => {
    const root = await folders.within(
      folders.make("cursor-model-passthrough-"),
      "CURSOR_FOLDER"
    );
    const { script, logFile } = await writeRecordingAcpPeer(folders, root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'saved' } });",
        "  else if (msg.method === 'session/set_config_option') out({ id: msg.id, result: {} });",
        "  else if (msg.method === 'session/prompt') out({ id: msg.id, result: { stopReason: 'end_turn' } });",
      ].join("\n"),
    });
    const result = await folders.within(
      createCursorProvider({
        dataDir: root,
        command: fake.written(script),
      }).adapter.execute(
        {
          ...request(),
          model: "composer-2.5",
          workspace: acpWorkspace(root),
        },
        { signal: new AbortController().signal, emit: async () => {} }
      ),
      "PROVIDER_EXECUTE"
    );
    expect(result).toEqual({
      stopReason: "completed",
      error: null,
      summary: null,
      usage: null,
      nextSession: { id: "saved" },
    });
    const received = await readRecordedFrames(folders, logFile);
    expect(received.map((frame) => frame.method)).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/prompt",
    ]);
    expect(received[2]?.params).toEqual({
      sessionId: "saved",
      configId: "model",
      value: "composer-2.5",
    });
  });
});

describe("Cursor readiness", () => {
  const checkModes = async (
    prefix: string,
    modes: readonly StatusMode[]
  ): Promise<{ results: [string, unknown][]; calls: unknown[] }> => {
    const root = await folders.within(folders.make(prefix), "CURSOR_FOLDER");
    const fixture = await folders.step("CURSOR_IO", () =>
      createStatusFixture(root)
    );
    const results: [string, unknown][] = [];
    for (const mode of modes)
      results.push([
        mode,
        await folders.within(
          createCursorProvider({
            dataDir: root,
            id: `cursor-${mode}`,
            command: [...fake.written(fixture.program), mode],
          }).adapter.checkReadiness(new AbortController().signal),
          "CURSOR_READY"
        ),
      ]);
    return {
      results,
      calls: await folders.step("CURSOR_IO", () => statusCalls(fixture.calls)),
    };
  };

  it("accepts only a known authenticated status object with nothing on stderr", async () => {
    const modes = [
      "ready-json",
      "ready-status-field",
      "ready-both-fields",
    ] as const;
    const { results } = await checkModes("cursor-ready-", modes);
    expect(results).toEqual(
      modes.map((mode) => [mode, { status: "ready", reason: null }])
    );
  });

  it("reports product_login_missing only for a known unauthenticated status object", async () => {
    const modes = [
      "signed-out-json",
      "signed-out-status-field",
      "signed-out-json-nonzero",
    ] as const;
    const { results } = await checkModes("cursor-signed-out-", modes);
    expect(results).toEqual(
      modes.map((mode) => [
        mode,
        { status: "not_ready", reason: "product_login_missing" },
      ])
    );
  });

  const failClosedCases = [
    ["unknown-status", 0],
    ["no-auth-field", 0],
    ["conflict-bool-status", 0],
    ["wrong-type-bool", 0],
    ["array-wrapped", 0],
    ["nested-ready", 0],
    ["ready-with-message", 0],
    ["ready-with-null-error", 0],
    ["signed-out-with-ready-message", 0],
    ["signed-out-with-error", 0],
    ["two-json-lines", 0],
    ["plain-ready", 0],
    ["plain-logged-in-as", 0],
    ["false-then-ready", 0],
    ["ready-on-stderr", 0],
    ["signed-out-on-stderr", 0],
    ["ready-with-stderr-401", 0],
    ["ready-with-stderr-notice", 0],
    ["signed-out-with-stderr", 0],
    ["ready-with-newline-stderr", 0],
    ["signed-out-with-blank-stderr", 0],
    ["format-rejected", 2],
    ["signed-out-plain-nonzero", 1],
    ["ready-json-nonzero", 1],
    ["broken", 2],
  ] as const;

  it("fails closed on every other answer and never retries with plain status", async () => {
    const warnSpy = ownedSpy(folders, () => vi.spyOn(console, "warn"));
    const { results, calls } = await checkModes(
      "cursor-fail-closed-",
      failClosedCases.map(([mode]) => mode)
    );
    expect(results).toEqual(
      failClosedCases.map(([mode]) => [
        mode,
        { status: "not_ready", reason: "check_failed" },
      ])
    );
    expect(loggedDiagnostics(warnSpy.mock.calls)).toEqual(
      failClosedCases.map(([mode, code]) => {
        switch (code) {
          case 0:
            return {
              event: "provider.readiness-answer-unexpected",
              fields: { connectionId: `cursor-${mode}` },
            };
          case 1:
          case 2:
            return {
              event: "provider.readiness-check-failed",
              fields: {
                connectionId: `cursor-${mode}`,
                failure: { code: "EXITED", exitCode: code },
              },
              cause: "EXITED",
            };
        }
      })
    );
    expect(calls).toEqual(
      failClosedCases.map(() => ["status", "--format", "json"])
    );
  });

  it("reports program_missing when the binary does not exist", async () => {
    const root = await folders.within(
      folders.make("cursor-missing-"),
      "CURSOR_FOLDER"
    );
    const signal = new AbortController().signal;
    const missing = createCursorProvider({
      dataDir: root,
      id: "cursor-missing",
      command: [path.join(root, "missing-agent")],
    });
    expect(
      await folders.within(
        missing.adapter.checkReadiness(signal),
        "CURSOR_READY"
      )
    ).toEqual({
      status: "not_ready",
      reason: "program_missing",
    });
  });
});

describe("Cursor readiness that did not end on its own", () => {
  it("reports check_failed when the check was cancelled, even if a valid signed-out status was already printed", async () => {
    const root = await folders.within(
      folders.make("cursor-status-aborted-"),
      "CURSOR_FOLDER"
    );
    const controller = new AbortController();
    const gate = await openHttpGate(() => controller.abort());
    const program = path.join(root, "cursor-status-aborted.mjs");
    // 유효한 로그아웃 상태 객체를 낸 뒤 취소를 부르고 끝나지 않는다. 남은 출력은 취소로 끊긴 실행의 것이라 로그인 상태가 아니다.
    // 출력만으로는 product_login_missing이 되는 답이어야 취소가 앞서는지 확인된다.
    await folders.step("CURSOR_IO", () =>
      writeFile(
        program,
        [
          // 출력이 파이프에 다 넘어간 뒤에 취소를 부른다.
          `await new Promise((resolve) => process.stdout.write(${JSON.stringify(JSON.stringify({ isAuthenticated: false }))}, resolve));`,
          `await fetch(${JSON.stringify(gate)});`,
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n")
      )
    );
    const warnSpy = ownedSpy(folders, () => vi.spyOn(console, "warn"));
    expect(
      await folders.within(
        createCursorProvider({
          dataDir: root,
          id: "cursor-aborted",
          command: fake.written(program),
        }).adapter.checkReadiness(controller.signal),
        "CURSOR_READY"
      )
    ).toEqual({ status: "not_ready", reason: "check_failed" });
    // 끝낸 신호는 운영체제와 끄기 시점에 따라 아는 세 모양 중 하나다(process.test.ts의 취소 시험과 같다).
    expect(loggedDiagnostics(warnSpy.mock.calls)).toEqual([
      {
        event: "provider.readiness-check-failed",
        fields: {
          connectionId: "cursor-aborted",
          failure: {
            code: "STOPPED",
            stopped: "aborted",
            signal: expect.toBeOneOf([null, "SIGTERM", "SIGKILL"]),
          },
        },
        cause: "STOPPED",
      },
    ]);
  });
});

describe("Cursor ACP model discovery", () => {
  it("lists full selectable models via cursor/list_available_models without mutating model settings", async () => {
    const root = await folders.within(
      folders.make("cursor-models-ext-"),
      "CURSOR_FOLDER"
    );
    const { script, logFile } = await writeRecordingAcpPeer(folders, root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-1', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Auto' }] }] } });",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, result: { models: [{ value: 'default', name: 'Auto', configOptions: [] }, { value: 'composer-2.5', name: 'Composer 2.5', configOptions: [] }, { value: 'claude-haiku-4-5', name: 'Haiku 4.5', configOptions: [] }] } });",
      ].join("\n"),
    });
    const provider = createCursorProvider({
      dataDir: root,
      command: fake.written(script),
    });
    expect(await folders.within(listing(provider), "CURSOR_LIST")).toEqual([
      { id: "default", label: "Auto" },
      { id: "composer-2.5", label: "Composer 2.5" },
      { id: "claude-haiku-4-5", label: "Haiku 4.5" },
    ]);
    const received = await readRecordedFrames(folders, logFile);
    const probeCwd = await folders.step("CURSOR_IO", () => realpath(tmpdir()));
    expect(received.map((frame) => frame.method)).toEqual([
      "initialize",
      "session/new",
      "cursor/list_available_models",
    ]);
    expect(received[0]?.params).toEqual({
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        _meta: { parameterizedModelPicker: true },
      },
      clientInfo: { name: "babojubot", version: "0.0.0" },
    });
    expect(received[1]?.params).toEqual({ cwd: probeCwd, mcpServers: [] });
    expect(received[2]).toEqual({
      jsonrpc: "2.0",
      id: 3,
      method: "cursor/list_available_models",
      params: {},
    });
  });

  it("falls back to session/new configOptions (including grouped options and config_option_update) when cursor/list_available_models is unsupported", async () => {
    const root = await folders.within(
      folders.make("cursor-models-config-"),
      "CURSOR_FOLDER"
    );
    const { script, logFile } = await writeRecordingAcpPeer(folders, root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') {",
        "    out({ method: 'session/update', params: { sessionId: 'probe-2', update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'agent', options: [{ value: 'agent', name: 'Agent' }] }, { id: 'model', category: 'model', type: 'select', currentValue: 'default', options: [{ group: 'Default', name: 'Default', options: [{ value: 'default', name: 'Auto' }] }, { group: 'Featured', name: 'Featured', options: [{ value: 'composer-2.5', name: 'Composer 2.5' }, { value: 'm'.repeat(200), name: 'Longest id' }] }] }] } } });",
        "    out({ id: msg.id, result: { sessionId: 'probe-2', configOptions: [] } });",
        "  }",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, error: { code: -32601, message: 'Method not found' } });",
      ].join("\n"),
    });
    const provider = createCursorProvider({
      dataDir: root,
      command: fake.written(script),
    });
    expect(await folders.within(listing(provider), "CURSOR_LIST")).toEqual([
      { id: "default", label: "Auto" },
      { id: "composer-2.5", label: "Composer 2.5" },
      { id: "m".repeat(200), label: "Longest id" },
    ]);
    const received = await readRecordedFrames(folders, logFile);
    expect(received.map((frame) => frame.method)).toEqual([
      "initialize",
      "session/new",
      "cursor/list_available_models",
    ]);
  });

  it("falls back to session/new models.availableModels when configOptions has no model entry", async () => {
    const root = await folders.within(
      folders.make("cursor-models-available-"),
      "CURSOR_FOLDER"
    );
    const { script } = await writeRecordingAcpPeer(folders, root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-3', models: { currentModelId: 'default', availableModels: [{ modelId: 'default', name: 'Auto' }, { modelId: 'grok-4.6', name: 'Grok 4.6' }] }, configOptions: [] } });",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, error: { code: -32601, message: 'Method not found' } });",
      ].join("\n"),
    });
    const provider = createCursorProvider({
      dataDir: root,
      command: fake.written(script),
    });
    expect(await folders.within(listing(provider), "CURSOR_LIST")).toEqual([
      { id: "default", label: "Auto" },
      { id: "grok-4.6", label: "Grok 4.6" },
    ]);
  });

  /** 모델 목록 대신 쓰는 세션 답(`configOptions`·갱신·`availableModels`)이 잘못된 회차들. */
  const fallbackPayloads = [
    [
      "flat-bad",
      {
        sessionId: "probe-flat",
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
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
            type: "select",
            // 이름 없는 선택지 하나 말고는 정상인 묶음 목록이다.
            options: [
              {
                group: "featured",
                name: "Featured",
                options: [{ value: "composer-2.5" }],
              },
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
            type: "select",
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
            type: "select",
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
            type: "select",
            id: "model-a",
            options: [{ value: "default", name: "Auto" }],
          },
          {
            category: "model",
            type: "select",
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
    // 식별자 없는 항목이 섞이면 모델 항목이 없다고 믿을 수 없다. `id` 말고는 정상인 항목이다.
    [
      "config-entry-without-id",
      {
        sessionId: "probe-no-id",
        configOptions: [{ category: "thought_level", type: "select" }],
        models: {
          availableModels: [{ modelId: "old-model", name: "Old model" }],
        },
      },
      undefined,
    ],
    [
      "choice-with-nested-options",
      {
        sessionId: "probe-choice-group",
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            options: [{ value: "default", name: "Auto", options: [] }],
          },
        ],
      },
      undefined,
    ],
    [
      "group-with-value",
      {
        sessionId: "probe-group-value",
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            options: [
              {
                group: "Featured",
                name: "Featured",
                value: "featured",
                options: [{ value: "composer-2.5", name: "Composer 2.5" }],
              },
            ],
          },
        ],
      },
      undefined,
    ],
    [
      "config-choice-too-long",
      {
        sessionId: "probe-config-long",
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            options: [{ value: "m".repeat(201), name: "Too long" }],
          },
        ],
      },
      undefined,
    ],
    [
      "available-too-long",
      {
        sessionId: "probe-available-long",
        models: {
          availableModels: [{ modelId: "m".repeat(201), name: "Too long" }],
        },
      },
      undefined,
    ],
    [
      "update-entry-without-id",
      {
        sessionId: "probe-update-no-id",
        models: {
          availableModels: [{ modelId: "old-model", name: "Old model" }],
        },
      },
      {
        sessionId: "probe-update-no-id",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [{ category: "thought_level", type: "select" }],
        },
      },
    ],
    // 모델 항목을 가르는 필드가 깨진 항목, 고르기가 아닌 모델 항목, 선택지와 묶음을 섞은 목록.
    [
      "non-model-entry-bad-category",
      {
        sessionId: "probe-bad-category",
        configOptions: [{ id: "mode", category: 5, type: "select" }],
        models: {
          availableModels: [{ modelId: "old-model", name: "Old model" }],
        },
      },
      undefined,
    ],
    [
      "non-model-entry-without-type",
      {
        sessionId: "probe-no-type",
        configOptions: [{ id: "mode", category: "mode" }],
        models: {
          availableModels: [{ modelId: "old-model", name: "Old model" }],
        },
      },
      undefined,
    ],
    [
      "model-entry-not-select",
      {
        sessionId: "probe-boolean-model",
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "boolean",
            options: [{ value: "default", name: "Auto" }],
          },
        ],
      },
      undefined,
    ],
    [
      "choices-and-groups-mixed",
      {
        sessionId: "probe-mixed",
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            options: [
              { value: "default", name: "Auto" },
              {
                group: "Featured",
                name: "Featured",
                options: [{ value: "composer-2.5", name: "Composer 2.5" }],
              },
            ],
          },
        ],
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
            type: "select",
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

  it.each(fallbackPayloads)(
    "rejects malformed fallback configOptions (%s): entries, ids, duplicates, options, updates, or availableModels",
    async (label, sessionResult, updateFrame) => {
      const root = await folders.within(
        folders.make(`cursor-fallback-${label}-`),
        "CURSOR_FOLDER"
      );
      const { script } = await writeRecordingAcpPeer(folders, root, {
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
        command: fake.written(script),
      }).listModels;
      if (!listModels) throw new Error("listModels missing");
      expect(await refusal(listModels(new AbortController().signal))).toEqual(
        failureOf(ModelListFailure, { code: "SESSION_LIST_SHAPE" })
      );
    }
  );

  it("fails closed without fallback on non--32601 RPC errors and redacts raw peer error messages", async () => {
    const root = await folders.within(
      folders.make("cursor-models-rpc-error-"),
      "CURSOR_FOLDER"
    );
    const { script } = await writeRecordingAcpPeer(folders, root, {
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
      command: fake.written(script),
    }).listModels;
    if (!listModels) throw new Error("listModels missing");
    expect(await refusal(listModels(new AbortController().signal))).toEqual(
      failureOf(ModelListFailure, { code: "REJECTED", rpcCode: -32000 })
    );
  });

  /** 모델 목록 답(`cursor/list_available_models`)이 잘못된 회차들. */
  const malformedCatalogs = [
    // 빈 ID 말고는 정상인 모델이다. 다른 필수 값이 빠지면 빈 ID 검증 없이도 거절된다.
    [
      "empty-id",
      { models: [{ value: "", name: "Broken", configOptions: [] }] },
    ],
    // 계약(`modelIdSchema`)의 200자를 넘는 ID와 선택지·묶음이 섞인 항목.
    [
      "too-long",
      {
        models: [
          { value: "m".repeat(201), name: "Too long", configOptions: [] },
        ],
      },
    ],
    // Cursor 확장 목록의 모델은 그 모델의 설정 목록을 함께 낸다.
    [
      "without-config-options",
      { models: [{ value: "default", name: "Auto" }] },
    ],
    [
      "choice-with-options",
      {
        models: [
          {
            value: "default",
            name: "Auto",
            options: [],
            configOptions: [],
          },
        ],
      },
    ],
  ] as const;

  it.each(malformedCatalogs)(
    "rejects a malformed catalog response (%s)",
    async (label, catalog) => {
      const root = await folders.within(
        folders.make(`cursor-models-fail-${label}-`),
        "CURSOR_FOLDER"
      );
      const malformed = await writeRecordingAcpPeer(folders, root, {
        expectedArgs: ["acp"],
        body: [
          "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
          "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-bad' } });",
          `  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, result: ${JSON.stringify(catalog)} });`,
        ].join("\n"),
      });
      expect(
        await refusal(
          listing(
            createCursorProvider({
              dataDir: root,
              id: `cursor-malformed-${label}`,
              command: fake.written(malformed.script),
            })
          )
        )
      ).toEqual(failureOf(ModelListFailure, { code: "CATALOG_SHAPE" }));
    }
  );

  it("rejects an empty catalog and cancels unexpected permission requests during probe", async () => {
    const emptyRoot = await folders.within(
      folders.make("cursor-models-empty-"),
      "CURSOR_FOLDER"
    );
    const empty = await writeRecordingAcpPeer(folders, emptyRoot, {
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
    expect(
      await refusal(
        listing(
          createCursorProvider({
            dataDir: emptyRoot,
            id: "cursor-empty",
            command: fake.written(empty.script),
          })
        )
      )
    ).toEqual(failureOf(ModelListFailure, { code: "NO_MODELS" }));
    const emptyFrames = await readRecordedFrames(folders, empty.logFile);
    // 권한 요청에는 취소 하나만 답한다. 같은 요청 번호로 `selected`가 함께 가면 실패한다.
    expect(emptyFrames.filter((frame) => frame.id === 99)).toEqual([
      {
        jsonrpc: "2.0",
        id: 99,
        result: { outcome: { outcome: "cancelled" } },
      },
    ]);
  });

  it("reports an abort error, not the folder it cannot make, when already cancelled", async () => {
    const root = await folders.within(
      folders.make("cursor-models-cancelled-"),
      "CURSOR_FOLDER"
    );
    const dataDir = path.join(root, "a-file");
    await folders.step("CURSOR_IO", () => writeFile(dataDir, ""));
    const provider = createCursorProvider({
      dataDir,
      id: "cursor-cancelled",
      command: [path.join(root, "never-started")],
    });
    expect(
      await refusal(required(provider, "listModels")(AbortSignal.abort()))
    ).toEqual(failureOf(ModelListFailure, { code: "ABORTED" }));
  });

  it("reports an abort error when cancelled in flight", async () => {
    const inFlightRoot = await folders.within(
      folders.make("cursor-models-abort-inflight-"),
      "CURSOR_FOLDER"
    );
    const inFlightController = new AbortController();
    const inFlightGate = await openHttpGate(() => inFlightController.abort());
    const inFlight = await writeRecordingAcpPeer(folders, inFlightRoot, {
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
      command: fake.written(inFlight.script),
    }).listModels;
    if (!inFlightList) throw new Error("listModels missing");
    const pendingInFlight = inFlightList(inFlightController.signal);
    expect(await refusal(pendingInFlight)).toEqual(
      failureOf(ModelListFailure, { code: "ABORTED" })
    );
  });

  it("reports an abort error when cancelled after receiving models during cleanup", async () => {
    const cleanupRoot = await folders.within(
      folders.make("cursor-models-abort-cleanup-"),
      "CURSOR_FOLDER"
    );
    const cleanupController = new AbortController();
    const cleanupGate = await openHttpGate(() => cleanupController.abort());
    const cleanup = await writeRecordingAcpPeer(folders, cleanupRoot, {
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
      command: fake.written(cleanup.script),
    }).listModels;
    if (!cleanupList) throw new Error("listModels missing");
    expect(await refusal(cleanupList(cleanupController.signal))).toEqual(
      failureOf(ModelListFailure, { code: "ABORTED" })
    );
    const cleanupFrames = await readRecordedFrames(folders, cleanup.logFile);
    expect(cleanupFrames.map((frame) => frame.method)).toEqual([
      "initialize",
      "session/new",
      "cursor/list_available_models",
    ]);
  });

  it("rejects the model probe when tree cleanup is not confirmed after it handled a valid list", async () => {
    const root = await folders.within(
      folders.make("cursor-models-cleanup-fail-"),
      "CURSOR_FOLDER"
    );
    const { script } = await writeRecordingAcpPeer(folders, root, {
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
      command: fake.written(script),
    }).listModels;
    if (!listModels) throw new Error("listModels missing");
    // 같은 peer의 응답은 정리가 성공하면 목록이 된다. 그래서 아래 실패는 응답 해석이 아니라 정리 실패에서 온다.
    expect(
      await folders.within(
        listModels(new AbortController().signal),
        "CURSOR_LIST"
      )
    ).toEqual([{ id: "default", label: "Auto" }]);
    expect(
      await refusal(
        providers.treeScene({ failProductStop: "after-stopping" }, () =>
          listModels(new AbortController().signal)
        )
      )
    ).toEqual(
      failureOf(ModelListFailure, {
        code: "CLEANUP_FAILED",
        causes: ["TREE_LEFT"],
      })
    );
  });

  it("keeps the first failure when cleanup also fails and reports the cleanup failure separately", async () => {
    const root = await folders.within(
      folders.make("cursor-models-both-fail-"),
      "CURSOR_FOLDER"
    );
    const { script } = await writeRecordingAcpPeer(folders, root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-both-fail' } });",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, result: { models: 'not-a-list' } });",
      ].join("\n"),
    });
    const listModels = createCursorProvider({
      dataDir: root,
      id: "cursor-both-fail",
      command: fake.written(script),
    }).listModels;
    if (!listModels) throw new Error("listModels missing");
    const warnSpy = ownedSpy(folders, () => vi.spyOn(console, "warn"));
    expect(
      await refusal(
        providers.treeScene({ failProductStop: "after-stopping" }, () =>
          listModels(new AbortController().signal)
        )
      )
    ).toEqual(failureOf(ModelListFailure, { code: "CATALOG_SHAPE" }));
    expect(loggedDiagnostics(warnSpy.mock.calls)).toEqual([
      {
        event: "provider.model-probe-not-ended",
        fields: { provider: "Cursor", causes: ["TREE_LEFT"] },
        cause: "CLEANUP_FAILED",
      },
    ]);
  });

  const probeOptions =
    "[{ id: 'model', category: 'model', type: 'select', options: [{ value: 'default', name: 'Auto' }] }]";
  /** 프로그램이 입력이 닫힌 뒤에 남기는 기록. */
  const markLine = (method: string) =>
    `appendFileSync(logFile, ${JSON.stringify(`${JSON.stringify({ method })}\n`)});`;
  describe.each([
    [
      "its own catalog",
      "{ id: msg.id, result: { models: [{ value: 'default', name: 'Auto', configOptions: [] }] } }",
    ],
    [
      "the session after -32601",
      "{ id: msg.id, error: { code: -32601, message: 'Method not found' } }",
    ],
  ])("the list from %s", (_source, answer) => {
    it.each([
      {
        ending: "a failure code",
        killed: false,
        end: (last: string) => `${last} await endActed(3);`,
        after: ["ending", "still running"],
        exitCode: 3,
      },
      {
        // 끝을 적은 뒤에도 살아 있던 프로그램을 시험이 그 트리의 핸들로 끝낸다.
        ending: "a kill",
        killed: true,
        end: (_last: string, hold: string) => hold,
        after: ["ending"],
        // Windows에는 신호로 끝난 표시가 없고 종료 코드 1로 끝난다(감독 실행기의 `kill-leader`).
        exitCode: process.platform === "win32" ? 1 : undefined,
      },
    ])(
      "stands when the program ends with $ending after sending it",
      async ({ killed, end, after, exitCode }) => {
        const lifelines = await acquireLifelines(folders);
        const hold = lifelines.hold("ending");
        const root = await folders.within(
          folders.make("cursor-models-ending-"),
          "CURSOR_FOLDER"
        );
        const { script, logFile } = await writeRecordingAcpPeer(folders, root, {
          expectedArgs: ["acp"],
          body: [
            "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
            `  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-ending', configOptions: ${probeOptions} } });`,
            `  else if (msg.method === 'cursor/list_available_models') out(${answer});`,
          ].join("\n"),
          afterClose: `${markLine("ending")} ${end(markLine("still running"), hold)}`,
        });
        const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
        let tree: LaunchedLeader;
        const listed = providers.treeScene(
          { launched: (launched) => (tree = launched) },
          () =>
            listing(
              createCursorProvider({
                dataDir: root,
                id: "cursor-ending",
                command: fake.written(script),
              })
            )
        );
        if (killed) {
          await lifelines.connected("ending");
          tree!.killLeader();
        }
        const models = await folders.within(listed, "CURSOR_LIST");
        // 프로그램이 그 끝을 실제로 겪었다.
        const received = await readRecordedFrames(folders, logFile);
        expect(received.map((frame) => frame.method)).toEqual([
          "initialize",
          "session/new",
          "cursor/list_available_models",
          ...after,
        ]);
        expect(loggedDiagnostics(warned.mock.calls)).toEqual(
          exitCode === undefined
            ? []
            : [{ event: "provider.program-exited", fields: { exitCode } }]
        );
        expect(models).toEqual([{ id: "default", label: "Auto" }]);
      }
    );
  });

  it("keeps the list when the program asks for a permission right after it", async () => {
    const root = await folders.within(
      folders.make("cursor-models-ask-after-"),
      "CURSOR_FOLDER"
    );
    const { script } = await writeRecordingAcpPeer(folders, root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-ask-after' } });",
        "  else if (msg.method === 'cursor/list_available_models') {",
        "    out({ id: msg.id, result: { models: [{ value: 'default', name: 'Auto', configOptions: [] }] } });",
        "    out({ id: 99, method: 'session/request_permission', params: { sessionId: 'probe-ask-after', options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }] } });",
        "  }",
      ].join("\n"),
    });
    expect(
      await folders.within(
        listing(
          createCursorProvider({
            dataDir: root,
            id: "cursor-ask-after",
            command: fake.written(script),
          })
        ),
        "CURSOR_LIST"
      )
    ).toEqual([{ id: "default", label: "Auto" }]);
  });

  it("names the closed connection when the program ends without answering", async () => {
    const root = await folders.within(
      folders.make("cursor-models-no-answer-"),
      "CURSOR_FOLDER"
    );
    const { script } = await writeRecordingAcpPeer(folders, root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-no-answer' } });",
        "  else if (msg.method === 'cursor/list_available_models') process.exit(0);",
      ].join("\n"),
    });
    expect(
      await refusal(
        listing(
          createCursorProvider({
            dataDir: root,
            id: "cursor-no-answer",
            command: fake.written(script),
          })
        )
      )
    ).toEqual(failureOf(ProtocolClosed, { by: "exited" }));
  });

  it("limits the wait for the answers, not the cleanup after them", async () => {
    const clock = manualClock();
    const passLimit = await openHttpGate(() => clock.advance(probeTimeoutMs));
    const peer = async (
      label: string,
      files: { catalog: string; afterClose?: string }
    ) => {
      const root = await folders.within(
        folders.make(`cursor-models-limit-${label}-`),
        "CURSOR_FOLDER"
      );
      const { script } = await writeRecordingAcpPeer(folders, root, {
        expectedArgs: ["acp"],
        body: [
          "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
          "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-limit' } });",
          `  else if (msg.method === 'cursor/list_available_models') ${files.catalog}`,
        ].join("\n"),
        ...(files.afterClose && { afterClose: files.afterClose }),
      });
      return createCursorProvider({
        dataDir: root,
        id: `cursor-limit-${label}`,
        command: fake.written(script),
        clock,
      });
    };
    const pass = `await fetch(${JSON.stringify(passLimit)});`;
    const waiting = await peer("waiting", { catalog: pass });
    expect(await refusal(listing(waiting))).toEqual(
      failureOf(ProtocolTimeout, { method: "cursor/list_available_models" })
    );
    const cleaning = await peer("cleaning", {
      catalog:
        "out({ id: msg.id, result: { models: [{ value: 'default', name: 'Auto', configOptions: [] }] } });",
      afterClose: pass,
    });
    const before = clock.now();
    expect(await folders.within(listing(cleaning), "CURSOR_LIST")).toEqual([
      { id: "default", label: "Auto" },
    ]);
    // 정리하는 동안 시한이 실제로 지났다.
    expect(clock.now() - before).toBe(probeTimeoutMs);
  });

  /** 규약 밖의 JSON-RPC 답(초기화·목록 요청)과 그 회차에 보낸 요청들. */
  const outsideAnswers = [
    // `result`도 `error`도 없는 initialize 답, 협상 결과가 아닌 initialize 답.
    ["initialize-without-result", "{ id: msg.id }", undefined, ["initialize"]],
    [
      "initialize-without-version",
      "{ id: msg.id, result: {} }",
      undefined,
      ["initialize"],
    ],
    [
      "initialize-other-version",
      "{ id: msg.id, result: { protocolVersion: 2 } }",
      undefined,
      ["initialize"],
    ],
    // `result`와 `-32601` 오류를 함께 가진 답은 미지원 답이 아니다. 구형 목록으로 넘어가지 않는다.
    [
      "catalog-result-and-error",
      "{ id: msg.id, result: { protocolVersion: 1 } }",
      "{ id: msg.id, result: { models: [] }, error: { code: -32601, message: 'Method not found' } }",
      ["initialize", "session/new", "cursor/list_available_models"],
    ],
    [
      "initialize-without-jsonrpc",
      "{ id: msg.id, result: { protocolVersion: 1 }, jsonrpc: undefined }",
      undefined,
      ["initialize"],
    ],
    // `method`가 있는 프레임은 값이 비어도 정상 답이 아니다.
    ...["null", "''", "0"].map(
      (method) =>
        [
          `catalog-method-${method === "''" ? "empty" : method}`,
          "{ id: msg.id, result: { protocolVersion: 1 } }",
          `{ id: msg.id, method: ${method}, result: { models: [{ value: 'default', name: 'Auto', configOptions: [] }] } }`,
          ["initialize", "session/new", "cursor/list_available_models"],
        ] as const
    ),
    [
      "catalog-error-not-object",
      "{ id: msg.id, result: { protocolVersion: 1 } }",
      "{ id: msg.id, error: 'Method not found' }",
      ["initialize", "session/new", "cursor/list_available_models"],
    ],
  ] as const;

  it.each(outsideAnswers)(
    "rejects JSON-RPC answers outside the protocol (%s) instead of reading them as results or fallbacks",
    async (label, initializeAnswer, catalogAnswer, sent) => {
      const root = await folders.within(
        folders.make(`cursor-models-rpc-${label}-`),
        "CURSOR_FOLDER"
      );
      const { script, logFile } = await writeRecordingAcpPeer(folders, root, {
        expectedArgs: ["acp"],
        body: [
          `  if (msg.method === 'initialize') out(${initializeAnswer});`,
          "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-rpc', configOptions: [{ id: 'model', category: 'model', type: 'select', options: [{ value: 'default', name: 'Auto' }] }] } });",
          `  else if (msg.method === 'cursor/list_available_models') out(${catalogAnswer ?? "{ id: msg.id, result: { models: [{ value: 'default', name: 'Auto', configOptions: [] }] } }"});`,
        ].join("\n"),
      });
      const method = sent[sent.length - 1]!;
      expect(
        await refusal(
          listing(
            createCursorProvider({
              dataDir: root,
              id: `cursor-rpc-${label}`,
              command: fake.written(script),
            })
          )
        )
      ).toEqual(
        failureOf(ProtocolViolation, {
          code: "OUTSIDE_PROTOCOL",
          method,
        })
      );
      const received = await readRecordedFrames(folders, logFile);
      expect([label, received.map((frame) => frame.method)]).toEqual([
        label,
        sent,
      ]);
    }
  );

  /** fallback 근거가 아닌 -32601 오류 답의 회차들. */
  const malformedFallbackErrors = [
    // 문구가 문자열이 아닌 -32601은 규약 오류가 아니라 fallback 근거가 아니다.
    ["no-message", "{ id: msg.id, error: { code: -32601 } }"],
    // 문자열로 바꿀 수 없는 문구: 기다리던 요청을 지운 뒤 처리가 던져도 조회는 끝나야 한다.
    [
      "unconvertible-message",
      "{ id: msg.id, error: { code: -32601, message: { toString: 'x' } } }",
    ],
  ] as const;

  it("uses only a well-formed -32601 error to fall back, and always settles the request", async () => {
    for (const [label, catalogAnswer] of malformedFallbackErrors) {
      const root = await folders.within(
        folders.make(`cursor-models-error-${label}-`),
        "CURSOR_FOLDER"
      );
      const { script } = await writeRecordingAcpPeer(folders, root, {
        expectedArgs: ["acp"],
        body: [
          "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
          "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-err', configOptions: [{ id: 'model', category: 'model', type: 'select', options: [{ value: 'default', name: 'Auto' }] }] } });",
          `  else if (msg.method === 'cursor/list_available_models') out(${catalogAnswer});`,
        ].join("\n"),
      });
      expect(
        await refusal(
          listing(
            createCursorProvider({
              dataDir: root,
              id: `cursor-error-${label}`,
              command: fake.written(script),
            })
          )
        )
      ).toEqual(
        failureOf(ModelListFailure, { code: "REJECTED", rpcCode: undefined })
      );
    }
  });

  it("reads the session list after every update the program sent, including one after the -32601 answer", async () => {
    const root = await folders.within(
      folders.make("cursor-models-late-update-"),
      "CURSOR_FOLDER"
    );
    const { script } = await writeRecordingAcpPeer(folders, root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-late', configOptions: [] } });",
        "  else if (msg.method === 'cursor/list_available_models') {",
        "    out({ id: msg.id, error: { code: -32601, message: 'Method not found' } });",
        // 미지원 답 바로 뒤에 같은 출력으로 갱신이 온다.
        "    out({ method: 'session/update', params: { sessionId: 'probe-late', update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', category: 'model', type: 'select', options: [{ value: 'composer-2.5', name: 'Composer 2.5' }] }] } } });",
        "  }",
      ].join("\n"),
    });
    expect(
      await folders.within(
        listing(
          createCursorProvider({
            dataDir: root,
            id: "cursor-late-update",
            command: fake.written(script),
          })
        ),
        "CURSOR_LIST"
      )
    ).toEqual([{ id: "composer-2.5", label: "Composer 2.5" }]);
  });

  it.each([
    ["with an id", "id: 7"],
    ["without a version", "jsonrpc: undefined"],
    ["of another version", "jsonrpc: '1.0'"],
    ["with a result", "result: {}"],
    ["with an error", "error: { code: 1, message: 'x' }"],
  ])(
    "does not read the session list from an update outside the protocol: %s",
    async (_name, extra) => {
      const root = await folders.within(
        folders.make("cursor-models-outside-update-"),
        "CURSOR_FOLDER"
      );
      const options = (model: string) =>
        `[{ id: 'model', category: 'model', type: 'select', options: [{ value: '${model}', name: '${model}' }] }]`;
      const { script } = await writeRecordingAcpPeer(folders, root, {
        expectedArgs: ["acp"],
        body: [
          "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
          `  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-outside', configOptions: ${options("opened")} } });`,
          "  else if (msg.method === 'cursor/list_available_models') {",
          "    out({ id: msg.id, error: { code: -32601, message: 'Method not found' } });",
          `    out({ method: 'session/update', params: { sessionId: 'probe-outside', update: { sessionUpdate: 'config_option_update', configOptions: ${options("updated")} } }, ${extra} });`,
          "  }",
        ].join("\n"),
      });
      expect(
        await folders.within(
          listing(
            createCursorProvider({
              dataDir: root,
              id: "cursor-outside-update",
              command: fake.written(script),
            })
          ),
          "CURSOR_LIST"
        )
      ).toEqual([{ id: "opened", label: "opened" }]);
    }
  );

  it.each([
    ["a rejection", "error: { code: -32000, message: 'no' }"],
    ["an answer outside the protocol", "unknown: true"],
  ])(
    "keeps the cancel as the cause when %s arrives after it",
    async (_name, late) => {
      const root = await folders.within(
        folders.make("cursor-models-late-answer-"),
        "CURSOR_FOLDER"
      );
      const controller = new AbortController();
      const gate = await openHttpGate(() => controller.abort());
      const { script, logFile } = await writeRecordingAcpPeer(folders, root, {
        expectedArgs: ["acp"],
        body: [
          "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
          "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-late-answer' } });",
          `  else if (msg.method === 'cursor/list_available_models') { await fetch(${JSON.stringify(gate)}); out({ id: msg.id, ${late} }); appendFileSync(logFile, '{"method":"answered late"}\\n'); }`,
        ].join("\n"),
      });
      expect(
        await refusal(
          required(
            createCursorProvider({
              dataDir: root,
              id: "cursor-late-answer",
              command: fake.written(script),
            }),
            "listModels"
          )(controller.signal)
        )
      ).toEqual(failureOf(ModelListFailure, { code: "ABORTED" }));
      // 늦은 답이 실제로 나간 뒤의 판정이다.
      const received = await readRecordedFrames(folders, logFile);
      expect(received.at(-1)).toEqual({ method: "answered late" });
    }
  );

  it("returns the list when this side stopped a probe that kept running after its input closed", async () => {
    const root = await folders.within(
      folders.make("cursor-models-own-stop-"),
      "CURSOR_FOLDER"
    );
    const { script, logFile } = await writeRecordingAcpPeer(folders, root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-own-stop' } });",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, result: { models: [{ value: 'default', name: 'Auto', configOptions: [] }] } });",
      ].join("\n"),
      // 입력이 닫혀도 끝나지 않는다. 이쪽이 상한 뒤 트리를 끈 끝은 정상이다.
      afterClose: `${markLine("still running")} setInterval(() => {}, 1000);`,
    });
    expect(
      await folders.within(
        listing(
          createCursorProvider({
            dataDir: root,
            id: "cursor-own-stop",
            command: fake.written(script),
          })
        ),
        "CURSOR_LIST"
      )
    ).toEqual([{ id: "default", label: "Auto" }]);
    const received = await readRecordedFrames(folders, logFile);
    expect(received.at(-1)).toEqual({ method: "still running" });
  });

  it("reports a request failure that happened before a cancel during cleanup", async () => {
    const root = await folders.within(
      folders.make("cursor-models-fail-then-abort-"),
      "CURSOR_FOLDER"
    );
    const controller = new AbortController();
    const gate = await openHttpGate(() => controller.abort());
    const { script } = await writeRecordingAcpPeer(folders, root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-fail-abort' } });",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, result: { models: 'not-a-list' } });",
      ].join("\n"),
      afterClose: `await fetch(${JSON.stringify(gate)});`,
    });
    expect(
      await refusal(
        required(
          createCursorProvider({
            dataDir: root,
            id: "cursor-fail-abort",
            command: fake.written(script),
          }),
          "listModels"
        )(controller.signal)
      )
    ).toEqual(failureOf(ModelListFailure, { code: "CATALOG_SHAPE" }));
    // 정리 중의 취소가 실제로 왔다.
    expect(controller.signal.aborted).toBe(true);
  });
});
