import { rm } from "node:fs/promises";
import path from "node:path";
import { folderMakeMs } from "@babojubot/process/test-cleanup";
import { ownedSpy, testFolders } from "@babojubot/process/testing";
import { describe, expect, it, vi } from "vitest";
import { createClaudeProvider as unownedClaudeProvider } from "./claude.ts";
import {
  cliAdapters,
  control,
  createCliHome,
  quirky,
} from "./cli-tolerance-support.ts";
import { createOpenCodeProvider as unownedOpenCodeProvider } from "./opencode.ts";
import {
  required,
  request,
  runnerMs,
  antigravityCallLimits,
  claudeCallLimits,
  codexCallLimits,
  openCodeCallLimits,
} from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";

// 실제 프로그램이 흔히 하는 행동 때문에 멀쩡한 실행 시도를 버리지 않는다. 최종 결과를 받았으면 성공이고, 모르는 출력은 건너뛴다.
const folders = testFolders();
/** 이 파일의 프로바이더 연결·실행 시도·트리를 같은 소유자에 맡기는 입구. */
const providers = providerOwnership(folders);
// 이 파일이 만드는 프로바이더 연결은 모두 정리가 실행을 맡는다(시험 표에 담아 넘긴 factory도 같다).
const createClaudeProvider = providers.owning(
  unownedClaudeProvider,
  claudeCallLimits
);
const createOpenCodeProvider = providers.owning(
  unownedOpenCodeProvider,
  openCodeCallLimits
);
const adapters = cliAdapters(providers);
/** `cliAdapters`가 각 연결을 맡길 때 넘긴 것과 같은 CallLimits 객체. */
const callLimits = {
  claude: claudeCallLimits,
  "codex app-server": codexCallLimits,
  "codex exec": codexCallLimits,
  antigravity: antigravityCallLimits,
};
const home = () => createCliHome(folders);

describe.each(Object.keys(adapters) as (keyof typeof adapters)[])(
  "%s keeps a finished result",
  (name) => {
    it.each(["plain", "banner", "exits-1", "slow-exit"])(
      "when the program behaves: %s",
      async (variant) => {
        const { adapter } = adapters[name](await home(), variant);
        const result = await folders.within(
          adapter.execute(request(), control()),
          callLimits[name].execute,
          "the run did not end"
        );
        expect(result.stopReason).toBe("completed");
      },
      runnerMs([folderMakeMs, callLimits[name].execute])
    );
  }
);

describe("unknown output", () => {
  it(
    "lets Claude print a line longer than a few megabytes",
    async () => {
      const { adapter } = adapters.claude(await home(), "long-line");
      const result = await folders.within(
        adapter.execute(request(), control()),
        claudeCallLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("completed");
    },
    runnerMs([folderMakeMs, claudeCallLimits.execute])
  );

  it(
    "reads an OpenCode event stream that ends lines with CRLF",
    async () => {
      const provider = createOpenCodeProvider({
        dataDir: await home(),
        command: [
          process.execPath,
          path.resolve("test-fixtures/opencode-simulator.mjs"),
          "--sse-crlf",
        ],
      });
      const result = await folders.within(
        provider.adapter.execute(request(), control()),
        openCodeCallLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("completed");
    },
    runnerMs([folderMakeMs, openCodeCallLimits.execute])
  );

  it(
    "ignores an OpenCode event that is not JSON",
    async () => {
      const provider = createOpenCodeProvider({
        dataDir: await home(),
        command: [
          process.execPath,
          path.resolve("test-fixtures/opencode-simulator.mjs"),
          "--sse-noise",
        ],
      });
      const result = await folders.within(
        provider.adapter.execute(request(), control()),
        openCodeCallLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("completed");
    },
    runnerMs([folderMakeMs, openCodeCallLimits.execute])
  );
});

describe("failures around the run", () => {
  it(
    "finishes the run when recording an activity fails",
    async () => {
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
        claudeCallLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("completed");
      // 실행이 남기려던 활동(시작 알림)의 기록이 실제로 실패했다. 한 번 실패한 뒤로는 활동을 더 남기려 하지 않았다.
      expect(recorded).toEqual([
        { type: "progress", text: "프로바이더가 작업을 시작했습니다." },
      ]);
    },
    runnerMs([folderMakeMs, claudeCallLimits.execute])
  );

  // 실행은 버전을 묻지 않는다. 버전을 묻는 곳은 준비 확인뿐이라, 실행이 끝난 뒤 준비 확인으로 이 변형의 버전 확인이 실제로 실패함을
  // 본다(실행 전에 부르면 준비 확인이 실행의 길을 바꿀 수 있다).
  it(
    "codex app-server runs when only the version probe fails, which the readiness check shows",
    async () => {
      const warned = ownedSpy(folders, () =>
        vi.spyOn(console, "warn")
      ).mockImplementation(() => {});
      const { adapter } = adapters["codex app-server"](
        await home(),
        "version-fails"
      );
      const result = await folders.within(
        adapter.execute(request(), control()),
        codexCallLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("completed");
      expect(
        await folders.within(
          adapter.checkReadiness(new AbortController().signal),
          codexCallLimits.checkReadiness,
          "the readiness check did not end"
        )
      ).toEqual({
        status: "not_ready",
        reason: "check_failed",
      });
      expect(warned.mock.calls).toEqual([
        ["[provider] the codex readiness check failed (exit 3)"],
      ]);
    },
    runnerMs(
      [folderMakeMs, codexCallLimits.execute, codexCallLimits.checkReadiness],
      2
    )
  );

  it(
    "still reports nothing as success when the program ends without a result",
    async () => {
      const dataDir = await home();
      const { adapter } = createClaudeProvider({
        dataDir,
        command: [process.execPath, "-e", "process.stdin.pause()"],
      });
      const result = await folders.within(
        adapter.execute(request(), control()),
        claudeCallLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("failed");
    },
    runnerMs([folderMakeMs, claudeCallLimits.execute])
  );
});

describe("Antigravity login", () => {
  const check = async (variant: string) =>
    folders.within(
      adapters
        .antigravity(await home(), variant)
        .adapter.checkReadiness(new AbortController().signal),
      antigravityCallLimits.checkReadiness,
      "the readiness check did not end"
    );

  it(
    "is judged by what the program does, not by a file",
    async () => {
      expect(await check("plain")).toEqual({ status: "ready", reason: null });
      expect(await check("logged-out")).toEqual({
        status: "not_ready",
        reason: "product_login_missing",
      });
      expect(await check("offline")).toEqual({
        status: "not_ready",
        reason: "check_failed",
      });
    },
    runnerMs(
      [
        folderMakeMs,
        folderMakeMs,
        folderMakeMs,
        3 * antigravityCallLimits.checkReadiness,
      ],
      3
    )
  );

  it(
    "reports a run without a login as needing one",
    async () => {
      const { adapter } = adapters.antigravity(await home(), "logged-out");
      const result = await folders.within(
        adapter.execute(request(), control()),
        antigravityCallLimits.execute,
        "the run did not end"
      );
      expect(result).toMatchObject({
        stopReason: "failed",
        errorCode: "login_required",
      });
    },
    runnerMs([folderMakeMs, antigravityCallLimits.execute])
  );
});

const withSession = (id: string) => ({
  ...request(),
  previousSession: { id },
});

describe("what the program reports", () => {
  it(
    "does not take a Claude error result for a success",
    async () => {
      const { adapter } = adapters.claude(await home(), "api-error");
      const result = await folders.within(
        adapter.execute(request(), control()),
        claudeCallLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("failed");
      expect(result.errorCode).toBeUndefined();
      expect(result.nextSession).toBeNull();
    },
    runnerMs([folderMakeMs, claudeCallLimits.execute])
  );

  for (const name of ["claude", "codex app-server", "codex exec"] as const)
    it(
      `${name} reports a rejected login as needing one`,
      async () => {
        const { adapter } = adapters[name](await home(), "auth-fail");
        const result = await folders.within(
          adapter.execute(request(), control()),
          callLimits[name].execute,
          "the run did not end"
        );
        expect(result).toMatchObject({
          stopReason: "failed",
          errorCode: "login_required",
        });
      },
      runnerMs([folderMakeMs, callLimits[name].execute])
    );

  it(
    "subtracts what the resumed Codex exec session already counted",
    async () => {
      const dataDir = await home();
      const { adapter } = adapters["codex exec"](dataDir, "cumulative");
      const first = await folders.within(
        adapter.execute(request(), control()),
        codexCallLimits.execute,
        "the run did not end"
      );
      expect(first.usage).toMatchObject({
        inputTokens: 5219,
        cacheReadTokens: 38400,
        outputTokens: 461,
      });
      const second = await folders.within(
        adapter.execute(
          { ...request(), previousSession: first.nextSession },
          control()
        ),
        codexCallLimits.execute,
        "the run did not end"
      );
      expect(second.usage).toMatchObject({
        inputTokens: 1698,
        cacheReadTokens: 31232,
        outputTokens: 130,
      });
    },
    runnerMs(
      [folderMakeMs, codexCallLimits.execute, codexCallLimits.execute],
      2
    )
  );
});

describe("a session that cannot be resumed", () => {
  for (const name of ["claude", "codex app-server", "codex exec"] as const)
    it(
      `${name} starts a new one whatever the program said`,
      async () => {
        const { adapter } = adapters[name](await home(), "fails-on-resume");
        const progress: unknown[] = [];
        const result = await folders.within(
          adapter.execute(withSession("old-session"), {
            signal: new AbortController().signal,
            emit: async (activity) => {
              progress.push(activity);
            },
          }),
          callLimits[name].execute,
          "the run did not end"
        );
        expect(result.stopReason).toBe("completed");
        expect(JSON.stringify(progress)).toContain("새 세션");
      },
      runnerMs([folderMakeMs, callLimits[name].execute])
    );

  it(
    "OpenCode starts a new one for any refused session",
    async () => {
      const provider = createOpenCodeProvider({
        dataDir: await home(),
        command: [
          process.execPath,
          path.resolve("test-fixtures/opencode-simulator.mjs"),
        ],
      });
      const result = await folders.within(
        provider.adapter.execute(withSession("bad-format"), control()),
        openCodeCallLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("completed");
    },
    runnerMs([folderMakeMs, openCodeCallLimits.execute])
  );
});

describe("Claude login and steering", () => {
  const check = async (variant: string) =>
    folders.within(
      adapters
        .claude(await home(), variant)
        .adapter.checkReadiness(new AbortController().signal),
      claudeCallLimits.checkReadiness,
      "the readiness check did not end"
    );

  it(
    "asks the program whether it is logged in",
    async () => {
      expect((await check("plain")).status).toBe("unknown");
      expect(await check("logged-out")).toEqual({
        status: "not_ready",
        reason: "product_login_missing",
      });
    },
    runnerMs(
      [folderMakeMs, folderMakeMs, 2 * claudeCallLimits.checkReadiness],
      2
    )
  );

  it(
    "runs without a token file when the program has another login",
    async () => {
      const dataDir = await home();
      await rm(path.join(dataDir, "providers/claude/setup-token"));
      const { adapter } = adapters.claude(dataDir, "plain");
      const result = await folders.within(
        adapter.execute(request(), control()),
        claudeCallLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("completed");
    },
    runnerMs([folderMakeMs, claudeCallLimits.execute])
  );

  it(
    "refuses a slash command but takes a message starting with a path",
    async () => {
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
          claudeCallLimits.steer,
          "the steer did not end"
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
        claudeCallLimits.execute,
        "the run did not end"
      );
      expect(outcomes).toEqual(["rejected", "accepted"]);
      expect(result.stopReason).toBe("completed");
    },
    runnerMs([
      folderMakeMs,
      claudeCallLimits.execute,
      claudeCallLimits.steer,
      claudeCallLimits.steer,
    ])
  );
});

describe("connections", () => {
  it(
    "runs Codex when another login is in use and the status check says no",
    async () => {
      const { adapter } = adapters["codex app-server"](
        await home(),
        "no-file-login"
      );
      const result = await folders.within(
        adapter.execute(request(), control()),
        codexCallLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("completed");
    },
    runnerMs([folderMakeMs, codexCallLimits.execute])
  );

  it(
    "falls back to a listed model when OpenCode has no free one",
    async () => {
      const provider = createOpenCodeProvider({
        dataDir: await home(),
        command: [
          process.execPath,
          path.resolve("test-fixtures/opencode-simulator.mjs"),
          "--no-free",
        ],
      });
      const result = await folders.within(
        provider.adapter.execute(request(), control()),
        openCodeCallLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("completed");
    },
    runnerMs([folderMakeMs, openCodeCallLimits.execute])
  );

  it("gives each named connection its own id and folder", async () => {
    const dataDir = await home();
    const provider = createClaudeProvider({
      dataDir,
      id: "claude-work",
      label: "Claude Code (work)",
      command: quirky("claude", "plain"),
    });
    expect([provider.id, provider.label]).toEqual([
      "claude-work",
      "Claude Code (work)",
    ]);
    expect(provider.login?.env.HOME).toBe(
      path.join(dataDir, "providers/claude-work")
    );
    expect(provider.adapter.loginCommand).toContain("claude-work");
  });

  it("lets Claude take models beyond the short list", async () => {
    const { openModels } = adapters.claude(await home(), "plain");
    expect(openModels).toBe(true);
  });
});
