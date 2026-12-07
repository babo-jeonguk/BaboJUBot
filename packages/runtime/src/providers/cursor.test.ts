import { access, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  acquireListener,
  awaitedLater,
  folderMakeMs,
  listenerListenMs,
  type Acquiring,
} from "@babojubot/process/test-cleanup";
import { testFolders } from "@babojubot/process/testing";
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
import {
  required,
  request,
  runnerMs,
  cursorCallLimits,
} from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";

// `probeAcpModels`의 정리 실패(`done.ended === false`) 경로를 결정적으로 검증하기 위해 `launchTree` 경계 대역을 건다.
vi.mock("@babojubot/process", async (original) =>
  (await import("./test-folders.ts")).owningLaunchTree(await original())
);

// `agent acp` 대화를 재생한다. 프레임 순서는 ACP v1의 initialize, session/new(또는 session/load), session/prompt다.
const folders = testFolders();
/** 이 파일의 프로바이더 연결·실행 시도·트리를 같은 소유자에 맡기는 입구. */
const providers = providerOwnership(folders);
const createCursorProvider = providers.owning(
  unownedCursorProvider,
  cursorCallLimits
);
/**
 * 가짜 ACP 프로그램으로 모델 목록을 묻는 회차 `passes`번의 러너 시한: 회차마다 폴더 만들기(`folderMakeMs`)·그 회차가 더 기다리는
 * 것(`alsoEachPass`, 취소 gate 서버의 듣기 등)·조회의 거절 기다림(`cursorCallLimits.listModels`)·보고하지 않는 실행 하나(`runnerMs`의 `runs`).
 */
const probePassesMs = (passes: number, alsoEachPass: readonly number[] = []) =>
  runnerMs(
    Array.from({ length: passes }, () => [
      folderMakeMs,
      ...alsoEachPass,
      cursorCallLimits.listModels,
    ]).flat(),
    passes
  );
/**
 * 모델 목록 조회의 기대한 거절을 소유자의 `rejection`으로 받아 그 이유를 돌려준다(받지 않은 거절은 정리가 원인과 함께 알린다). 조회는
 * 가짜 ACP 프로그램 하나의 시작부터 끝까지라 그 연결의 모델 목록 상한(`cursorCallLimits.listModels`)으로 기다린다.
 */
const refusal = (models: Acquiring<unknown>) =>
  folders.rejection(
    models,
    cursorCallLimits.listModels,
    "the model list was not refused"
  );
/** 소유한 Cursor 연결의 모델 목록 조회를 새 신호로 시작한다. */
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

/** 가짜 `agent status --format json`의 답: stdout·stderr와 종료 코드. */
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
  // 공백·줄바꿈만 있어도 stderr에 낸 출력이다(PR #306 5회차 SPEC-4).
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

/**
 * 가짜 `agent status`를 만든다. `status --format json`에는 고른 답을 내고, 그 밖의 인자에는 `You are logged in.`을 내고 끝나
 * 평문 재시도가 없다는 것을 판정 결과와 호출 기록 양쪽으로 드러낸다. 받은 인자는 모두 `calls`에 한 줄씩 남긴다.
 * 출력 직후 `process.exit()` 대신 `process.exitCode`로 자연 종료한다.
 */
async function createStatusFixture(
  root: string
): Promise<{ program: string; calls: string }> {
  const program = path.join(root, "cursor-status.mjs");
  const calls = path.join(root, "cursor-status-calls.jsonl");
  await writeFile(
    program,
    [
      "import { appendFileSync } from 'node:fs';",
      `const answers = ${JSON.stringify(statusAnswers)};`,
      "const [mode, ...args] = process.argv.slice(2);",
      `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');`,
      "const answer = Object.hasOwn(answers, mode) ? answers[mode] : undefined;",
      "if (answer && JSON.stringify(args) === JSON.stringify(['status', '--format', 'json'])) {",
      "  if (answer.stdout) process.stdout.write(answer.stdout);",
      "  if (answer.stderr) process.stderr.write(answer.stderr);",
      "  process.exitCode = answer.code ?? 0;",
      "} else {",
      "  process.stdout.write('You are logged in.\\n');",
      "}",
      "",
    ].join("\n")
  );
  return { program, calls };
}

/** 가짜가 받은 인자 목록들. */
async function statusCalls(calls: string): Promise<unknown[]> {
  return (await readFile(calls, "utf8"))
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line): unknown => JSON.parse(line));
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
    const root = await folders.within(
      folders.make("cursor-meta-"),
      folderMakeMs,
      "the test folder was not made"
    );
    const provider = createCursorProvider({ dataDir: root });
    expect(provider.isolatable).toBe(true);
    expect(provider.credentialRelay).toBeUndefined();
    expect(provider.models).toEqual([]);
    if (provider.login === undefined) throw new Error("login command missing");
    expect(provider.login.args).toEqual(["login"]);
  });

  it(
    "refuses container execution before starting the program",
    async () => {
      const root = await folders.within(
        folders.make("cursor-container-"),
        folderMakeMs,
        "the test folder was not made"
      );
      const marker = path.join(root, "spawned.marker");
      const canary = path.join(root, "canary.mjs");
      await writeFile(
        canary,
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");\n`
      );
      const result = await folders.within(
        createCursorProvider({
          dataDir: root,
          command: [process.execPath, canary],
        }).adapter.execute(
          {
            ...request(),
            execution: "container",
            workspace: acpWorkspace(root),
          },
          { signal: new AbortController().signal, emit: async () => {} }
        ),
        cursorCallLimits.execute,
        "the run did not end"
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
    },
    runnerMs([folderMakeMs, cursorCallLimits.execute])
  );

  it(
    "gives the organization tools to the session and allows the tool it asks for",
    async () => {
      const { result, activity } = await runProviderAcpReplay(
        folders,
        createCursorProvider,
        cursorCallLimits,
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
    },
    runnerMs([folderMakeMs, cursorCallLimits.execute])
  );

  it(
    "loads the previous session with organization MCP servers instead of starting another",
    async () => {
      const { result } = await runProviderAcpReplay(
        folders,
        createCursorProvider,
        cursorCallLimits,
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
    },
    runnerMs([folderMakeMs, cursorCallLimits.execute])
  );

  it(
    "negotiates parameterizedModelPicker, maps legacy auto to default, and stops when refused",
    async () => {
      const root = await folders.within(
        folders.make("cursor-model-refused-"),
        folderMakeMs,
        "the test folder was not made"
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
        createCursorProvider({
          dataDir: root,
          command: [process.execPath, script],
        }).adapter.execute(
          {
            ...request(),
            model: "auto",
            workspace: acpWorkspace(root),
          },
          { signal: new AbortController().signal, emit: async () => {} }
        ),
        cursorCallLimits.execute,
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
      expect(received[0]?.params).toMatchObject({
        clientCapabilities: {
          _meta: { parameterizedModelPicker: true },
        },
      });
      expect(received[2]?.params).toMatchObject({
        configId: "model",
        value: "default",
      });
    },
    runnerMs([folderMakeMs, cursorCallLimits.execute])
  );

  it(
    "passes non-auto ACP model ids through unchanged and completes when accepted",
    async () => {
      const root = await folders.within(
        folders.make("cursor-model-passthrough-"),
        folderMakeMs,
        "the test folder was not made"
      );
      const { script, logFile } = await writeRecordingAcpPeer(root, {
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
          command: [process.execPath, script],
        }).adapter.execute(
          {
            ...request(),
            model: "composer-2.5",
            workspace: acpWorkspace(root),
          },
          { signal: new AbortController().signal, emit: async () => {} }
        ),
        cursorCallLimits.execute,
        "the run did not end"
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
    },
    runnerMs([folderMakeMs, cursorCallLimits.execute])
  );
});

describe("Cursor readiness", () => {
  /** 모드마다 새 연결로 준비 확인을 돌려 결과를 모은다. */
  const checkModes = async (
    prefix: string,
    modes: readonly StatusMode[]
  ): Promise<{ results: [string, unknown][]; calls: unknown[] }> => {
    const root = await folders.within(
      folders.make(prefix),
      folderMakeMs,
      "the test folder was not made"
    );
    const fixture = await createStatusFixture(root);
    const results: [string, unknown][] = [];
    for (const mode of modes)
      results.push([
        mode,
        await folders.within(
          createCursorProvider({
            dataDir: root,
            id: `cursor-${mode}`,
            command: [process.execPath, fixture.program, mode],
          }).adapter.checkReadiness(new AbortController().signal),
          cursorCallLimits.checkReadiness,
          "the readiness check did not end"
        ),
      ]);
    return { results, calls: await statusCalls(fixture.calls) };
  };

  it(
    "accepts only a known authenticated status object with nothing on stderr",
    async () => {
      const modes = [
        "ready-json",
        "ready-status-field",
        "ready-both-fields",
      ] as const;
      const { results } = await checkModes("cursor-ready-", modes);
      expect(results).toEqual(
        modes.map((mode) => [mode, { status: "ready", reason: null }])
      );
    },
    runnerMs([folderMakeMs, 3 * cursorCallLimits.checkReadiness])
  );

  it(
    "reports product_login_missing only for a known unauthenticated status object",
    async () => {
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
    },
    runnerMs([folderMakeMs, 3 * cursorCallLimits.checkReadiness])
  );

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

  it(
    "fails closed on every other answer and never retries with plain status",
    async () => {
      const warnSpy = folders.acquire(
        () => vi.spyOn(console, "warn"),
        async (spy) => {
          spy.mockRestore();
        },
        "console.warn observation spy"
      );
      // 예전에는 평문 상태 줄·평문 재시도·stderr의 상태·문구 필드를 해석했다. 리뷰마다 새 모양이 나와 알려진 JSON 상태 객체만 받는다(PR #306 4회차 범위 축소).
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
      expect(warnSpy.mock.calls).toEqual(
        failClosedCases.map(([mode, code]) => {
          switch (code) {
            case 0:
              return [
                `[provider] the cursor-${mode} readiness check returned an unexpected response`,
              ];
            case 1:
            case 2:
              return [
                `[provider] the cursor-${mode} readiness check failed (exit ${code})`,
              ];
          }
        })
      );
      expect(calls).toEqual(
        failClosedCases.map(() => ["status", "--format", "json"])
      );
    },
    runnerMs([
      folderMakeMs,
      failClosedCases.length * cursorCallLimits.checkReadiness,
    ])
  );

  it(
    "reports program_missing when the binary does not exist",
    async () => {
      const root = await folders.within(
        folders.make("cursor-missing-"),
        folderMakeMs,
        "the test folder was not made"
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
          cursorCallLimits.checkReadiness,
          "the readiness check did not end"
        )
      ).toEqual({
        status: "not_ready",
        reason: "program_missing",
      });
    },
    runnerMs([folderMakeMs, cursorCallLimits.checkReadiness])
  );
});

describe("Cursor readiness that did not end on its own", () => {
  it(
    "reports check_failed when the check was cancelled, even if a valid signed-out status was already printed",
    async () => {
      const root = await folders.within(
        folders.make("cursor-status-aborted-"),
        folderMakeMs,
        "the test folder was not made"
      );
      const controller = new AbortController();
      const gate = await openHttpGate(() => controller.abort());
      const program = path.join(root, "cursor-status-aborted.mjs");
      // 유효한 로그아웃 상태 객체를 낸 뒤 취소를 부르고 끝나지 않는다. 남은 출력은 취소로 끊긴 실행의 것이라 로그인 상태가 아니다
      // (PR #306 3회차 STD-7). 출력만으로는 product_login_missing이 되는 답이어야 취소가 앞서는지 확인된다(5회차 STD-2).
      await writeFile(
        program,
        [
          // 출력이 파이프에 다 넘어간 뒤에 취소를 부른다(PR #306 6회차 STD-2).
          `await new Promise((resolve) => process.stdout.write(${JSON.stringify(JSON.stringify({ isAuthenticated: false }))}, resolve));`,
          `await fetch(${JSON.stringify(gate)});`,
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n")
      );
      const warnSpy = folders.acquire(
        () => vi.spyOn(console, "warn"),
        async (spy) => {
          spy.mockRestore();
        },
        "console.warn observation spy"
      );
      expect(
        await folders.within(
          createCursorProvider({
            dataDir: root,
            id: "cursor-aborted",
            command: [process.execPath, program],
          }).adapter.checkReadiness(controller.signal),
          cursorCallLimits.checkReadiness,
          "the readiness check did not end"
        )
      ).toEqual({ status: "not_ready", reason: "check_failed" });
      // 끝낸 신호는 운영체제와 끄기 시점에 따라 아는 세 모양 중 하나다(process.test.ts의 취소 시험과 같다).
      expect(warnSpy.mock.calls).toHaveLength(1);
      expect([
        "[provider] the cursor-aborted readiness check failed (stopped: aborted)",
        "[provider] the cursor-aborted readiness check failed (stopped: aborted, signal SIGTERM)",
        "[provider] the cursor-aborted readiness check failed (stopped: aborted, signal SIGKILL)",
      ]).toContain(warnSpy.mock.calls[0]?.[0]);
    },
    runnerMs([folderMakeMs, listenerListenMs, cursorCallLimits.checkReadiness])
  );
});

describe("Cursor ACP model discovery", () => {
  it(
    "lists full selectable models via cursor/list_available_models without mutating model settings",
    async () => {
      const root = await folders.within(
        folders.make("cursor-models-ext-"),
        folderMakeMs,
        "the test folder was not made"
      );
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
      expect(
        await folders.within(
          listing(provider),
          cursorCallLimits.listModels,
          "the model list did not end"
        )
      ).toEqual([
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
      // 확장 목록 요청은 인수 없이(`{}`) 한 번만 간다(PR #306 3회차 STD-8).
      expect(received[2]).toEqual({
        jsonrpc: "2.0",
        id: 3,
        method: "cursor/list_available_models",
        params: {},
      });
    },
    runnerMs([folderMakeMs, cursorCallLimits.listModels])
  );

  it(
    "falls back to session/new configOptions (including grouped options and config_option_update) when cursor/list_available_models is unsupported",
    async () => {
      const root = await folders.within(
        folders.make("cursor-models-config-"),
        folderMakeMs,
        "the test folder was not made"
      );
      const { script, logFile } = await writeRecordingAcpPeer(root, {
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
        command: [process.execPath, script],
      });
      expect(
        await folders.within(
          listing(provider),
          cursorCallLimits.listModels,
          "the model list did not end"
        )
      ).toEqual([
        { id: "default", label: "Auto" },
        { id: "composer-2.5", label: "Composer 2.5" },
        { id: "m".repeat(200), label: "Longest id" },
      ]);
      const received = await readRecordedFrames(logFile);
      expect(received.map((frame) => frame.method)).toEqual([
        "initialize",
        "session/new",
        "cursor/list_available_models",
      ]);
    },
    runnerMs([folderMakeMs, cursorCallLimits.listModels])
  );

  it(
    "falls back to session/new models.availableModels when configOptions has no model entry",
    async () => {
      const root = await folders.within(
        folders.make("cursor-models-available-"),
        folderMakeMs,
        "the test folder was not made"
      );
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
      expect(
        await folders.within(
          listing(provider),
          cursorCallLimits.listModels,
          "the model list did not end"
        )
      ).toEqual([
        { id: "default", label: "Auto" },
        { id: "grok-4.6", label: "Grok 4.6" },
      ]);
    },
    runnerMs([folderMakeMs, cursorCallLimits.listModels])
  );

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
            // 이름 없는 선택지 하나 말고는 정상인 묶음 목록이다(PR #306 6회차 STD-1).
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
    // 식별자 없는 항목이 섞이면 모델 항목이 없다고 믿을 수 없다(PR #306 3회차 SPEC-2). `id` 말고는 정상인 항목이다(6회차 STD-1).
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
    // 모델 항목을 가르는 필드가 깨진 항목, 고르기가 아닌 모델 항목, 선택지와 묶음을 섞은 목록(PR #306 4회차).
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

  it(
    "rejects malformed fallback configOptions (entries, ids, duplicates, options), malformed updates, and malformed availableModels",
    async () => {
      for (const [label, sessionResult, updateFrame] of fallbackPayloads) {
        const root = await folders.within(
          folders.make(`cursor-fallback-${label}-`),
          folderMakeMs,
          "the test folder was not made"
        );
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
        expect(
          await refusal(listModels(new AbortController().signal))
        ).toMatchObject({
          message: expect.stringMatching(
            /^ACP session model list returned an unexpected shape$/
          ),
        });
      }
    },
    probePassesMs(fallbackPayloads.length)
  );

  it("fails closed without fallback on non--32601 RPC errors and redacts raw peer error messages", async () => {
    const root = await folders.within(
      folders.make("cursor-models-rpc-error-"),
      folderMakeMs,
      "the test folder was not made"
    );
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
    expect(
      await refusal(listModels(new AbortController().signal))
    ).toMatchObject({
      message: expect.stringMatching(
        /^Cursor model probe rejected \(code -32000\)$/
      ),
    });
  });

  /** 모델 목록 답(`cursor/list_available_models`)이 잘못된 회차들. */
  const malformedCatalogs = [
    // 빈 ID 말고는 정상인 모델이다. 다른 필수 값이 빠지면 빈 ID 검증 없이도 거절된다(PR #306 5회차 STD-2).
    [
      "empty-id",
      { models: [{ value: "", name: "Broken", configOptions: [] }] },
    ],
    // 계약(`modelIdSchema`)의 200자를 넘는 ID와 선택지·묶음이 섞인 항목(PR #306 3회차 SPEC-2).
    [
      "too-long",
      {
        models: [
          { value: "m".repeat(201), name: "Too long", configOptions: [] },
        ],
      },
    ],
    // Cursor 확장 목록의 모델은 그 모델의 설정 목록을 함께 낸다(PR #306 4회차 SPEC-2).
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

  it(
    "rejects malformed or empty catalog responses and cancels unexpected permission requests during probe",
    async () => {
      for (const [label, catalog] of malformedCatalogs) {
        const root = await folders.within(
          folders.make(`cursor-models-fail-${label}-`),
          folderMakeMs,
          "the test folder was not made"
        );
        const malformed = await writeRecordingAcpPeer(root, {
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
                command: [process.execPath, malformed.script],
              })
            )
          )
        ).toMatchObject({
          message: expect.stringMatching(
            /^ACP model catalog returned an unexpected shape$/
          ),
        });
      }

      const emptyRoot = await folders.within(
        folders.make("cursor-models-empty-"),
        folderMakeMs,
        "the test folder was not made"
      );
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
      expect(
        await refusal(
          listing(
            createCursorProvider({
              dataDir: emptyRoot,
              id: "cursor-empty",
              command: [process.execPath, empty.script],
            })
          )
        )
      ).toMatchObject({
        message: expect.stringMatching(/^Cursor returned no models$/),
      });
      const emptyFrames = await readRecordedFrames(empty.logFile);
      // 권한 요청에는 취소 하나만 답한다. 같은 요청 번호로 `selected`가 함께 가면 실패한다(PR #306 3회차 STD-8).
      expect(emptyFrames.filter((frame) => frame.id === 99)).toEqual([
        {
          jsonrpc: "2.0",
          id: 99,
          result: { outcome: { outcome: "cancelled" } },
        },
      ]);
    },
    // 잘못된 답 회차들과 그 뒤의 빈 목록 회차 하나.
    probePassesMs(malformedCatalogs.length + 1)
  );

  it(
    "reports an abort error when cancelled in flight or after receiving models during cleanup",
    async () => {
      const inFlightRoot = await folders.within(
        folders.make("cursor-models-abort-inflight-"),
        folderMakeMs,
        "the test folder was not made"
      );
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
      expect(await refusal(pendingInFlight)).toMatchObject({
        message: expect.stringMatching(/^Cursor model probe aborted$/),
      });

      const cleanupRoot = await folders.within(
        folders.make("cursor-models-abort-cleanup-"),
        folderMakeMs,
        "the test folder was not made"
      );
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
      expect(
        await refusal(cleanupList(cleanupController.signal))
      ).toMatchObject({
        message: expect.stringMatching(/^Cursor model probe aborted$/),
      });
      const cleanupFrames = await readRecordedFrames(cleanup.logFile);
      expect(cleanupFrames.map((frame) => frame.method)).toEqual([
        "initialize",
        "session/new",
        "cursor/list_available_models",
      ]);
    },
    // 회차마다 취소 gate 서버 하나를 듣는다(`openHttpGate`).
    probePassesMs(2, [listenerListenMs])
  );

  it(
    "rejects the model probe when tree cleanup is not confirmed after it handled a valid list",
    async () => {
      const root = await folders.within(
        folders.make("cursor-models-cleanup-fail-"),
        folderMakeMs,
        "the test folder was not made"
      );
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
      // 같은 peer의 응답은 정리가 성공하면 목록이 된다. 그래서 아래 실패는 응답 해석이 아니라 정리 실패에서 온다(PR #306 3회차 STD-8).
      expect(
        await folders.within(
          listModels(new AbortController().signal),
          cursorCallLimits.listModels,
          "the model list did not end"
        )
      ).toEqual([{ id: "default", label: "Auto" }]);
      expect(
        await refusal(
          providers.treeScene({ failProductStop: "after-stopping" }, () =>
            listModels(new AbortController().signal)
          )
        )
      ).toMatchObject({
        message: expect.stringMatching(
          /^Cursor model probe cleanup failed \(TREE_LEFT\)$/
        ),
      });
    },
    runnerMs([
      folderMakeMs,
      cursorCallLimits.listModels,
      cursorCallLimits.listModels,
    ])
  );

  it("keeps the first failure when cleanup also fails and reports the cleanup failure separately", async () => {
    const root = await folders.within(
      folders.make("cursor-models-both-fail-"),
      folderMakeMs,
      "the test folder was not made"
    );
    const { script } = await writeRecordingAcpPeer(root, {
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
      command: [process.execPath, script],
    }).listModels;
    if (!listModels) throw new Error("listModels missing");
    const warnSpy = folders.acquire(
      () => vi.spyOn(console, "warn"),
      async (spy) => {
        spy.mockRestore();
      },
      "console.warn observation spy"
    );
    // 정리 실패가 먼저 난 응답 해석 실패를 덮지 않는다(PR #306 3회차 STD-7).
    expect(
      await refusal(
        providers.treeScene({ failProductStop: "after-stopping" }, () =>
          listModels(new AbortController().signal)
        )
      )
    ).toMatchObject({
      message: expect.stringMatching(
        /^ACP model catalog returned an unexpected shape$/
      ),
    });
    expect(warnSpy.mock.calls).toEqual([
      ["[provider] the Cursor model probe cleanup failed (TREE_LEFT)"],
    ]);
  });

  it("does not return a valid list when the probe program then exits with a failure code", async () => {
    const root = await folders.within(
      folders.make("cursor-models-exit-fail-"),
      folderMakeMs,
      "the test folder was not made"
    );
    const { script } = await writeRecordingAcpPeer(root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-exit-fail' } });",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, result: { models: [{ value: 'default', name: 'Auto', configOptions: [] }] } });",
      ].join("\n"),
      // 입력이 닫힌 뒤(목록을 보낸 뒤) 실패 코드로 끝난다(PR #306 3회차 SPEC-4).
      afterClose: "process.exitCode = 3;",
    });
    const warnSpy = folders.acquire(
      () => vi.spyOn(console, "warn"),
      async (spy) => {
        spy.mockRestore();
      },
      "console.warn observation spy"
    );
    expect(
      await refusal(
        listing(
          createCursorProvider({
            dataDir: root,
            id: "cursor-exit-fail",
            command: [process.execPath, script],
          })
        )
      )
    ).toMatchObject({
      message: expect.stringMatching(/^Cursor model probe exited with code 3$/),
    });
    expect(warnSpy.mock.calls).toEqual([
      ["[provider] program exited with code 3"],
    ]);
  });

  /** 규약 밖의 JSON-RPC 답(초기화·목록 요청)과 그 회차에 보낸 요청들. */
  const outsideAnswers = [
    // `result`도 `error`도 없는 initialize 답, 협상 결과가 아닌 initialize 답(PR #306 3회차 SPEC-5).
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
    // `jsonrpc: "2.0"`이 없는 답(PR #306 4회차 SPEC-5).
    [
      "initialize-without-jsonrpc",
      "{ id: msg.id, result: { protocolVersion: 1 }, jsonrpc: undefined }",
      undefined,
      ["initialize"],
    ],
    [
      "catalog-error-not-object",
      "{ id: msg.id, result: { protocolVersion: 1 } }",
      "{ id: msg.id, error: 'Method not found' }",
      ["initialize", "session/new", "cursor/list_available_models"],
    ],
  ] as const;

  it(
    "rejects JSON-RPC answers outside the protocol instead of reading them as results or fallbacks",
    async () => {
      for (const [
        label,
        initializeAnswer,
        catalogAnswer,
        sent,
      ] of outsideAnswers) {
        const root = await folders.within(
          folders.make(`cursor-models-rpc-${label}-`),
          folderMakeMs,
          "the test folder was not made"
        );
        const { script, logFile } = await writeRecordingAcpPeer(root, {
          expectedArgs: ["acp"],
          body: [
            `  if (msg.method === 'initialize') out(${initializeAnswer});`,
            "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-rpc', configOptions: [{ id: 'model', category: 'model', type: 'select', options: [{ value: 'default', name: 'Auto' }] }] } });",
            `  else if (msg.method === 'cursor/list_available_models') out(${catalogAnswer ?? "{ id: msg.id, result: { models: [{ value: 'default', name: 'Auto', configOptions: [] }] } }"});`,
          ].join("\n"),
        });
        const method = sent[sent.length - 1];
        expect(
          await refusal(
            listing(
              createCursorProvider({
                dataDir: root,
                id: `cursor-rpc-${label}`,
                command: [process.execPath, script],
              })
            )
          )
        ).toMatchObject({
          message: expect.stringMatching(
            new RegExp(`^ACP peer answered ${method} outside the protocol$`)
          ),
        });
        const received = await readRecordedFrames(logFile);
        expect([label, received.map((frame) => frame.method)]).toEqual([
          label,
          sent,
        ]);
      }
    },
    probePassesMs(outsideAnswers.length)
  );

  /** fallback 근거가 아닌 -32601 오류 답의 회차들. */
  const malformedFallbackErrors = [
    // 문구가 문자열이 아닌 -32601은 규약 오류가 아니라 fallback 근거가 아니다(PR #306 4회차 SPEC-5).
    ["no-message", "{ id: msg.id, error: { code: -32601 } }"],
    // 문자열로 바꿀 수 없는 문구: 예전에는 기다리던 요청을 지운 뒤 처리가 던져 조회가 끝나지 않았다.
    [
      "unconvertible-message",
      "{ id: msg.id, error: { code: -32601, message: { toString: 'x' } } }",
    ],
  ] as const;

  it(
    "uses only a well-formed -32601 error to fall back, and always settles the request",
    async () => {
      for (const [label, catalogAnswer] of malformedFallbackErrors) {
        const root = await folders.within(
          folders.make(`cursor-models-error-${label}-`),
          folderMakeMs,
          "the test folder was not made"
        );
        const { script } = await writeRecordingAcpPeer(root, {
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
                command: [process.execPath, script],
              })
            )
          )
        ).toMatchObject({
          message: expect.stringMatching(
            /^Cursor model probe rejected \(code unknown\)$/
          ),
        });
      }
    },
    probePassesMs(malformedFallbackErrors.length)
  );

  it(
    "reads the session list after every update the program sent, including one after the -32601 answer",
    async () => {
      const root = await folders.within(
        folders.make("cursor-models-late-update-"),
        folderMakeMs,
        "the test folder was not made"
      );
      const { script } = await writeRecordingAcpPeer(root, {
        expectedArgs: ["acp"],
        body: [
          "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
          "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-late', configOptions: [] } });",
          "  else if (msg.method === 'cursor/list_available_models') {",
          "    out({ id: msg.id, error: { code: -32601, message: 'Method not found' } });",
          // 미지원 답 바로 뒤에 같은 출력으로 갱신이 온다(PR #306 4회차 SPEC-2).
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
              command: [process.execPath, script],
            })
          ),
          cursorCallLimits.listModels,
          "the model list did not end"
        )
      ).toEqual([{ id: "composer-2.5", label: "Composer 2.5" }]);
    },
    runnerMs([folderMakeMs, cursorCallLimits.listModels])
  );

  it(
    "returns the list when this side stopped a probe that kept running after its input closed",
    async () => {
      const root = await folders.within(
        folders.make("cursor-models-own-stop-"),
        folderMakeMs,
        "the test folder was not made"
      );
      const { script } = await writeRecordingAcpPeer(root, {
        expectedArgs: ["acp"],
        body: [
          "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
          "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-own-stop' } });",
          "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, result: { models: [{ value: 'default', name: 'Auto', configOptions: [] }] } });",
        ].join("\n"),
        // 입력이 닫혀도 끝나지 않는다. 이쪽이 상한 뒤 트리를 끈 끝은 정상이다(PR #306 4회차 SPEC-4).
        afterClose: "setInterval(() => {}, 1000);",
      });
      expect(
        await folders.within(
          listing(
            createCursorProvider({
              dataDir: root,
              id: "cursor-own-stop",
              command: [process.execPath, script],
            })
          ),
          cursorCallLimits.listModels,
          "the model list did not end"
        )
      ).toEqual([{ id: "default", label: "Auto" }]);
    },
    runnerMs([folderMakeMs, cursorCallLimits.listModels])
  );

  it("does not return the list when the probe program killed itself after sending it", async () => {
    const root = await folders.within(
      folders.make("cursor-models-self-kill-"),
      folderMakeMs,
      "the test folder was not made"
    );
    const { script } = await writeRecordingAcpPeer(root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-self-kill' } });",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, result: { models: [{ value: 'default', name: 'Auto', configOptions: [] }] } });",
      ].join("\n"),
      // 이쪽이 끄지 않은 신호 끝(PR #306 4회차 SPEC-4).
      afterClose: "process.kill(process.pid, 'SIGKILL');",
    });
    // Linux·macOS는 신호로 끝나고, Windows는 신호 없이 종료 코드 1로 끝난다(Node `process.kill`).
    expect(
      await refusal(
        listing(
          createCursorProvider({
            dataDir: root,
            id: "cursor-self-kill",
            command: [process.execPath, script],
          })
        )
      )
    ).toSatisfy(
      (error) =>
        error instanceof Error &&
        [
          "Cursor model probe ended by SIGKILL",
          "Cursor model probe exited with code 1",
        ].includes(error.message)
    );
  });

  it("reports a request failure that happened before a cancel during cleanup", async () => {
    const root = await folders.within(
      folders.make("cursor-models-fail-then-abort-"),
      folderMakeMs,
      "the test folder was not made"
    );
    const controller = new AbortController();
    const gate = await openHttpGate(() => controller.abort());
    const { script } = await writeRecordingAcpPeer(root, {
      expectedArgs: ["acp"],
      body: [
        "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
        "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'probe-fail-abort' } });",
        "  else if (msg.method === 'cursor/list_available_models') out({ id: msg.id, result: { models: 'not-a-list' } });",
      ].join("\n"),
      // 응답 해석이 실패한 뒤(정리 중) 취소가 온다. 먼저 난 원인을 알린다(PR #306 4회차 STD-7).
      afterClose: `await fetch(${JSON.stringify(gate)});`,
    });
    expect(
      await refusal(
        required(
          createCursorProvider({
            dataDir: root,
            id: "cursor-fail-abort",
            command: [process.execPath, script],
          }),
          "listModels"
        )(controller.signal)
      )
    ).toMatchObject({
      message: expect.stringMatching(
        /^ACP model catalog returned an unexpected shape$/
      ),
    });
  });
});
