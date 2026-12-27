import { rm } from "node:fs/promises";
import path from "node:path";
import { testFolders } from "@babojubot/process/testing";
import { watchDiagnostics } from "@babojubot/process/test-support";
import { describe, expect, it } from "vitest";
import { runtimeFakes } from "./fake-programs-support.ts";
import { createClaudeProvider as unownedClaudeProvider } from "./claude.ts";
import {
  cliAdapters,
  control,
  createCliHome,
} from "./cli-tolerance-support.ts";
import { createOpenCodeProvider as unownedOpenCodeProvider } from "./opencode.ts";
import {
  required,
  request,
  claudeCallLimits,
  openCodeCallLimits,
} from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** CLI 호환 시험의 준비 확인이 끝나기까지. */
    CLI_TOLERANCE_READINESS: Record<string, never>;
    /** CLI 호환 시험의 끼워 넣기 결과가 돌아오기까지. */
    CLI_TOLERANCE_STEER: Record<string, never>;
    /** CLI 호환 시험의 홈 파일을 지우기까지. */
    CLI_TOLERANCE_IO: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
const providers = providerOwnership(folders);
const createClaudeProvider = providers.owning(
  unownedClaudeProvider,
  claudeCallLimits
);
const createOpenCodeProvider = providers.owning(
  unownedOpenCodeProvider,
  openCodeCallLimits
);
const adapters = cliAdapters(providers, fake);
const home = () => createCliHome(folders);

/** Claude는 끄지 않고 프로그램이 스스로 끝나기를 기다린다: 그 늦은 끝은 시계를 옮기는 cli-slow-programs.test.ts가 본다. */
function lateExits(name: keyof typeof adapters): string[] {
  switch (name) {
    case "claude":
      return [];
    case "codex app-server":
    case "codex exec":
    case "antigravity":
      return ["slow-exit"];
  }
}

describe.each(Object.keys(adapters) as (keyof typeof adapters)[])(
  "%s keeps a finished result",
  (name) => {
    it.each(["plain", "banner", "exits-1", ...lateExits(name)])(
      "when the program behaves: %s",
      async (variant) => {
        const { adapter } = adapters[name](await home(), variant);
        const result = await folders.within(
          adapter.execute(request(), control()),
          "PROVIDER_EXECUTE"
        );
        expect(result.stopReason).toBe("completed");
      }
    );
  }
);

describe("unknown output", () => {
  it("lets Claude print a line longer than a few megabytes", async () => {
    const { adapter } = adapters.claude(await home(), "long-line");
    const result = await folders.within(
      adapter.execute(request(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
  });

  it("reads an OpenCode event stream that ends lines with CRLF", async () => {
    const provider = createOpenCodeProvider({
      dataDir: await home(),
      command: [...fake("opencode-simulator.mjs"), "--sse-crlf"],
    });
    const result = await folders.within(
      provider.adapter.execute(request(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
  });

  it("ignores an OpenCode event that is not JSON", async () => {
    const provider = createOpenCodeProvider({
      dataDir: await home(),
      command: [...fake("opencode-simulator.mjs"), "--sse-noise"],
    });
    const result = await folders.within(
      provider.adapter.execute(request(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
  });
});

describe("failures around the run", () => {
  it("finishes the run when recording an activity fails", async () => {
    const { adapter } = adapters.claude(await home(), "plain");
    const recorded: unknown[] = [];
    const result = await folders.within(
      adapter.execute(
        request(),
        control(async (activity) => {
          recorded.push(activity);
          throw new Error("activity store is down");
        })
      ),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
    // 한 번 실패한 뒤로는 활동을 더 남기려 하지 않는다.
    expect(recorded).toEqual([
      { type: "progress", text: "프로바이더가 작업을 시작했습니다." },
    ]);
  });

  // 실행은 버전을 묻지 않는다. 버전을 묻는 곳은 준비 확인뿐이라, 실행이 끝난 뒤 준비 확인으로 이 변형의 버전 확인이 실제로 실패함을
  // 본다(실행 전에 부르면 준비 확인이 실행의 길을 바꿀 수 있다).
  it("codex app-server runs when only the version probe fails, which the readiness check shows", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const { adapter } = adapters["codex app-server"](
      await home(),
      "version-fails"
    );
    const result = await folders.within(
      adapter.execute(request(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
    expect(
      await folders.within(
        adapter.checkReadiness(new AbortController().signal),
        "CLI_TOLERANCE_READINESS"
      )
    ).toEqual({
      status: "not_ready",
      reason: "check_failed",
    });
    expect(warned.seen()).toEqual([
      {
        event: "provider.readiness-check-failed",
        fields: {
          connectionId: "codex",
          failure: { code: "EXITED", exitCode: 3 },
        },
        cause: "EXITED",
      },
    ]);
  });

  it("still reports nothing as success when the program ends without a result", async () => {
    const dataDir = await home();
    const { adapter } = createClaudeProvider({
      dataDir,
      command: [process.execPath, "-e", "process.stdin.pause()"],
    });
    const result = await folders.within(
      adapter.execute(request(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result).toEqual({
      stopReason: "failed",
      error: expect.any(String),
      summary: null,
      usage: null,
      nextSession: null,
    });
  });
});

describe("Antigravity login", () => {
  const check = async (variant: string) =>
    folders.within(
      adapters
        .antigravity(await home(), variant)
        .adapter.checkReadiness(new AbortController().signal),
      "CLI_TOLERANCE_READINESS"
    );

  it("is judged by what the program does, not by a file", async () => {
    expect(await check("plain")).toEqual({ status: "ready", reason: null });
    expect(await check("logged-out")).toEqual({
      status: "not_ready",
      reason: "product_login_missing",
    });
    expect(await check("offline")).toEqual({
      status: "not_ready",
      reason: "check_failed",
    });
  });

  it("reports a run without a login as needing one", async () => {
    const { adapter } = adapters.antigravity(await home(), "logged-out");
    const result = await folders.within(
      adapter.execute(request(), control()),
      "PROVIDER_EXECUTE"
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
});

const withSession = (id: string) => ({
  ...request(),
  previousSession: { id },
});

describe("what the program reports", () => {
  it("does not take a Claude error result for a success", async () => {
    const { adapter } = adapters.claude(await home(), "api-error");
    const result = await folders.within(
      adapter.execute(request(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result).toEqual({
      stopReason: "failed",
      error: expect.any(String),
      summary: null,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        costUsd: 0,
      },
      nextSession: null,
    });
  });

  const loginResults = {
    claude: {
      stopReason: "failed",
      error: expect.any(String),
      errorCode: "login_required",
      summary: null,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        costUsd: 0,
      },
      nextSession: null,
    },
    "codex app-server": {
      stopReason: "failed",
      error: expect.any(String),
      errorCode: "login_required",
      summary: null,
      usage: null,
      nextSession: { id: "thread-one", tokens: {} },
    },
    "codex exec": {
      stopReason: "failed",
      error: expect.any(String),
      errorCode: "login_required",
      summary: null,
      usage: null,
      nextSession: null,
    },
  } as const;
  for (const name of ["claude", "codex app-server", "codex exec"] as const)
    it(`${name} reports a rejected login as needing one`, async () => {
      const { adapter } = adapters[name](await home(), "auth-fail");
      const result = await folders.within(
        adapter.execute(request(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result).toEqual(loginResults[name]);
    });

  it("subtracts what the resumed Codex exec session already counted", async () => {
    const dataDir = await home();
    const { adapter } = adapters["codex exec"](dataDir, "cumulative");
    const first = await folders.within(
      adapter.execute(request(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(first.usage).toEqual({
      inputTokens: 5219,
      outputTokens: 461,
      cacheReadTokens: 38400,
      cacheWriteTokens: 0,
      costUsd: null,
    });
    const second = await folders.within(
      adapter.execute(
        { ...request(), previousSession: first.nextSession },
        control(),
        { attempts: 2 }
      ),
      "PROVIDER_EXECUTE"
    );
    expect(second.usage).toEqual({
      inputTokens: 1698,
      outputTokens: 130,
      cacheReadTokens: 31232,
      cacheWriteTokens: 0,
      costUsd: null,
    });
  });
});

describe("a session that cannot be resumed", () => {
  // app-server는 한 연결 안에서 새 세션을 열고, 나머지는 프로그램을 다시 띄운다.
  const attempts = {
    claude: { attempts: 2 },
    "codex app-server": undefined,
    "codex exec": { attempts: 2 },
  } as const;
  for (const name of ["claude", "codex app-server", "codex exec"] as const)
    it(`${name} starts a new one whatever the program said`, async () => {
      const dataDir = await home();
      const { adapter } = adapters[name](dataDir, "fails-on-resume");
      const input = withSession("old-session");
      const progress: unknown[] = [];
      const result = await folders.within(
        adapter.execute(
          input,
          {
            signal: new AbortController().signal,
            emit: async (activity) => {
              progress.push(activity);
            },
          },
          attempts[name]
        ),
        "PROVIDER_EXECUTE"
      );
      expect(progress).toEqual([
        {
          type: "progress",
          text: "이전 세션을 이어 갈 수 없어 새 세션으로 시작합니다.",
        },
        { type: "progress", text: "프로바이더가 작업을 시작했습니다." },
      ]);
      const organizationId = input.identity.organizationId;
      const results = {
        claude: {
          stopReason: "completed",
          error: null,
          summary: null,
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            costUsd: 0.001,
          },
          nextSession: {
            id: "session-one",
            launch: {
              instructions: "",
              cwd: path.join(
                dataDir,
                "providers",
                "claude",
                "organizations",
                organizationId
              ),
              model: null,
            },
          },
        },
        "codex app-server": {
          stopReason: "completed",
          error: null,
          summary: null,
          usage: null,
          nextSession: { id: "thread-one", tokens: {} },
        },
        "codex exec": {
          stopReason: "completed",
          error: null,
          summary: null,
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: null,
            costUsd: null,
          },
          nextSession: {
            id: "thread-one",
            tokens: {
              input_tokens: 1,
              cached_input_tokens: 0,
              cache_write_input_tokens: null,
              output_tokens: 1,
            },
          },
        },
      } as const;
      expect(result).toEqual(results[name]);
    });

  it("OpenCode starts a new one for any refused session", async () => {
    const provider = createOpenCodeProvider({
      dataDir: await home(),
      command: fake("opencode-simulator.mjs"),
    });
    const result = await folders.within(
      provider.adapter.execute(withSession("bad-format"), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
  });
});

describe("Claude login and steering", () => {
  const check = async (variant: string) =>
    folders.within(
      adapters
        .claude(await home(), variant)
        .adapter.checkReadiness(new AbortController().signal),
      "CLI_TOLERANCE_READINESS"
    );

  it("asks the program whether it is logged in", async () => {
    expect(await check("plain")).toEqual({
      status: "unknown",
      reason: "credentials_unverified",
    });
    expect(await check("logged-out")).toEqual({
      status: "not_ready",
      reason: "product_login_missing",
    });
  });

  it("runs without a token file when the program has another login", async () => {
    const dataDir = await home();
    await folders.step("CLI_TOLERANCE_IO", () =>
      rm(path.join(dataDir, "providers/claude/setup-token"))
    );
    const { adapter } = adapters.claude(dataDir, "plain");
    const result = await folders.within(
      adapter.execute(request(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
  });

  it("refuses a slash command but takes a message starting with a path", async () => {
    const { adapter } = adapters.claude(await home(), "waits-for-steer");
    const input = request();
    const steer = (body: string) =>
      folders.within(
        required(
          adapter,
          "steer"
        )({
          runId: input.identity.runId,
          messageId: crypto.randomUUID(),
          conversationId: crypto.randomUUID(),
          body,
        }),
        "CLI_TOLERANCE_STEER"
      );
    const outcomes: string[] = [];
    let started = false;
    const result = await folders.within(
      adapter.execute(input, {
        signal: new AbortController().signal,
        emit: async () => {
          if (started) return;
          started = true;
          outcomes.push(await steer("/compact"));
          outcomes.push(await steer("/home/me/notes.md 를 봐 주세요"));
        },
      }),
      "PROVIDER_EXECUTE"
    );
    expect(outcomes).toEqual(["rejected", "accepted"]);
    expect(result.stopReason).toBe("completed");
  });
});

describe("connections", () => {
  it("runs Codex when another login is in use and the status check says no", async () => {
    const { adapter } = adapters["codex app-server"](
      await home(),
      "no-file-login"
    );
    const result = await folders.within(
      adapter.execute(request(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
  });

  it("falls back to a listed model when OpenCode has no free one", async () => {
    const provider = createOpenCodeProvider({
      dataDir: await home(),
      command: [...fake("opencode-simulator.mjs"), "--no-free"],
    });
    const result = await folders.within(
      provider.adapter.execute(request(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
  });
});
