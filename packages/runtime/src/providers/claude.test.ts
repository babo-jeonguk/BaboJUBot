import { realClock } from "@babojubot/process";
import { only, present } from "@babojubot/contracts/testing";
import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { acquireLifelines } from "@babojubot/process/lifelines";
import { runtimeFakes } from "./fake-programs-support.ts";
import { request, claudeCallLimits, heardActivities } from "./test-support.ts";
import { testFolders, needs } from "@babojubot/process/testing";
import { entryState, watchDiagnostics } from "@babojubot/process/test-support";
import { createClaudeProvider as unownedClaudeProvider } from "./claude.ts";
import { providerOwnership } from "./test-folders.ts";
import { connectionFolders } from "./folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Claude 시험 폴더가 만들어지기까지. */
    CLAUDE_HOME: Record<string, never>;
    /** Claude 시험의 fixture·기록 읽기. */
    CLAUDE_FIXTURE_READ: Record<string, never>;
    /** Claude 시험의 fixture·기록 쓰기. */
    CLAUDE_FIXTURE_WRITE: Record<string, never>;
    /** 맡긴 Claude 준비 확인이 끝나기까지. */
    CLAUDE_READINESS: Record<string, never>;
    /** 맡긴 Claude 압축 호출이 끝나기까지. */
    CLAUDE_PRECOMPACT: Record<string, never>;
    /** 맡긴 Claude 끼워 넣기가 끝나기까지. */
    CLAUDE_STEER: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
const providers = providerOwnership(folders);
const createClaudeProvider = providers.owning(
  unownedClaudeProvider,
  claudeCallLimits
);
async function home() {
  const root = await folders.within(
    folders.make("babojubot-claude-"),
    "CLAUDE_HOME"
  );
  await folders.step("CLAUDE_FIXTURE_WRITE", async () => {
    await mkdir(path.join(root, "providers/claude"), { recursive: true });
    await writeFile(
      path.join(root, "providers/claude/setup-token"),
      "synthetic-login",
      { mode: 0o600 }
    );
  });
  return root;
}
it("reports a missing program without exposing credentials or raw process errors", async () => {
  const provider = createClaudeProvider({
    dataDir: await home(),
    command: ["/missing/claude"],
    clock: realClock,
  });
  expect(
    await folders.within(
      provider.adapter.checkReadiness(new AbortController().signal),
      "CLAUDE_READINESS"
    )
  ).toEqual({ status: "not_ready", reason: "program_missing" });
  const result = await folders.within(
    provider.adapter.execute(request(), {
      signal: new AbortController().signal,
      emit: async () => {},
    }),
    "PROVIDER_EXECUTE"
  );
  expect(result).toEqual({
    stopReason: "failed",
    error: "프로바이더를 실행하지 못했습니다.",
    summary: null,
    usage: null,
    nextSession: null,
  });
});
it("finishes a duplex stream, normalizes missing usage and publishes no raw content", async () => {
  const root = await home();
  const provider = createClaudeProvider({
    dataDir: root,
    command: [
      ...fake("replay.mjs"),
      path.resolve("test-fixtures/claude-finish.synthetic.json"),
    ],
    clock: realClock,
  });
  const activities: unknown[] = [];
  const result = await folders.within(
    provider.adapter.execute(request(), {
      signal: new AbortController().signal,
      emit: async (value) => {
        activities.push(value);
      },
    }),
    "PROVIDER_EXECUTE"
  );
  expect(result.stopReason).toBe("completed");
  expect(result.usage).toEqual({
    inputTokens: 21,
    outputTokens: 7,
    cacheReadTokens: 0,
    cacheWriteTokens: null,
    costUsd: 0.02,
  });
  expect(result.nextSession?.id).toBe("session-one");
  expect(activities).toEqual([
    { type: "progress", text: "프로바이더가 작업을 시작했습니다." },
  ]);
});
it("interrupts through the protocol and deletes attempt credentials after process exit", async () => {
  const root = await home();
  const provider = createClaudeProvider({
    dataDir: root,
    command: [
      ...fake("replay.mjs"),
      path.resolve("test-fixtures/claude-cancel.synthetic.json"),
    ],
    clock: realClock,
  });
  const controller = new AbortController();
  const input = request();
  const records = path.join(root, "providers/claude/processes");
  /** 도는 동안 이 연결의 폴더 기록이 적은 자리와, 그때 그 안의 자격 증명 사본. */
  const attemptsNow = async () => {
    const found: { folder: string; credential: string }[] = [];
    for (const name of await readdir(records))
      if (name.endsWith(".folder")) {
        const { path: folder } = z
          .object({ path: z.string() })
          .parse(JSON.parse(await readFile(path.join(records, name), "utf8")));
        const credential = entryState(path.join(folder, "mcp.json"));
        found.push({ folder, credential });
      }
    return found;
  };
  const looks: ReturnType<typeof attemptsNow>[] = [];
  const result = await folders.within(
    provider.adapter.execute(input, {
      signal: controller.signal,
      // 제품은 활동 기록의 실패를 삼키므로, 본 것과 못 본 까닭은 실행이 끝난 뒤 본문이 받는다.
      emit: async () => {
        looks.push(attemptsNow());
        await Promise.allSettled(looks);
        controller.abort();
      },
    }),
    "PROVIDER_EXECUTE"
  );
  expect(result.stopReason).toBe("cancelled");
  expect(result.usage).toBeNull();
  const during = (await Promise.all(looks)).flat();
  expect(during).toEqual([
    { folder: expect.any(String), credential: "present" },
  ]);
  const { folder: attempt } = only(during, "the attempt folder");
  expect(path.dirname(attempt)).toBe(path.resolve(tmpdir()));
  expect(entryState(attempt)).toBe("absent");
});
it("delivers steering to the active stream and rejects unknown and finished runs", async () => {
  const provider = createClaudeProvider({
    dataDir: await home(),
    command: [
      ...fake("replay.mjs"),
      path.resolve("test-fixtures/claude-steer.synthetic.json"),
    ],
    clock: realClock,
  });
  const input = request();
  const message = {
    runId: input.identity.runId,
    messageId: crypto.randomUUID(),
    conversationId: crypto.randomUUID(),
    body: "추가 검증",
  };
  expect(provider.adapter.capabilities.steer).toBe(true);
  expect(
    await folders.within(provider.adapter.steer(message), "CLAUDE_STEER")
  ).toBe("rejected");
  const steered: { unknownRun: string; activeRun: string }[] = [];
  const activities = heardActivities(async () => {
    const steer = provider.adapter.steer;
    steered.push({
      unknownRun: await folders.within(
        steer({ ...message, runId: crypto.randomUUID() }),
        "CLAUDE_STEER"
      ),
      activeRun: await folders.within(steer(message), "CLAUDE_STEER"),
    });
  });
  const result = await folders.within(
    provider.adapter.execute(input, {
      signal: new AbortController().signal,
      emit: activities.emit,
    }),
    "PROVIDER_EXECUTE"
  );
  expect(await activities.progress()).toEqual([
    "프로바이더가 작업을 시작했습니다.",
  ]);
  expect(result.stopReason).toBe("completed");
  expect(steered).toEqual([{ unknownRun: "rejected", activeRun: "accepted" }]);
  expect(
    await folders.within(provider.adapter.steer(message), "CLAUDE_STEER")
  ).toBe("rejected");
});
/** Claude's saved cumulative cost rows for a session, as the program appends them to the transcript. */
async function saveCost(
  root: string,
  organizationId: string,
  id: string,
  ...rows: Record<string, unknown>[]
) {
  const folder = path.join(
    connectionFolders(root, "claude").host(organizationId).path,
    "config/projects/synthetic"
  );
  await folders.step("CLAUDE_FIXTURE_WRITE", async () => {
    await mkdir(folder, { recursive: true });
    await writeFile(
      path.join(folder, `${id}.jsonl`),
      rows
        .map((row) =>
          JSON.stringify({ type: "cost-state", sessionId: id, ...row })
        )
        .join("\n") + "\n"
    );
  });
}
const costState = (
  totalCostUSD: number,
  [input, output, cacheRead, cacheWrite]: number[]
) => ({
  totalCostUSD,
  totalDuration: Math.round(totalCostUSD * 1e6),
  modelUsage: {
    "claude-haiku-4-5": {
      inputTokens: input,
      outputTokens: output,
      cacheReadInputTokens: cacheRead,
      cacheCreationInputTokens: cacheWrite,
      costUSD: totalCostUSD,
    },
  },
});
async function costPeer(root: string, scene: unknown) {
  const file = path.join(root, `scene-${crypto.randomUUID()}.json`);
  await folders.step("CLAUDE_FIXTURE_WRITE", () =>
    writeFile(file, JSON.stringify(scene))
  );
  return createClaudeProvider({
    dataDir: root,
    command: [...fake("claude-cost-state.synthetic.mjs"), file],
    clock: realClock,
  });
}
it("resumes the requested session and subtracts the cost Claude saved for it", async () => {
  const root = await home();
  const provider = createClaudeProvider({
    dataDir: root,
    command: [
      ...fake("replay.mjs"),
      path.resolve("test-fixtures/claude-resume.synthetic.json"),
    ],
    clock: realClock,
  });
  const input = request();
  await saveCost(
    root,
    input.identity.organizationId,
    "session-one",
    costState(0.02, [1, 1, 0, 0])
  );
  input.previousSession = { id: "session-one" };
  const result = await folders.within(
    provider.adapter.execute(
      input,
      {
        signal: new AbortController().signal,
        emit: async () => {},
      },
      { attempts: 2 }
    ),
    "PROVIDER_EXECUTE"
  );
  expect(result.stopReason).toBe("completed");
  expect(result.nextSession?.id).toBe("session-one");
  expect(result.usage?.costUsd).toBeCloseTo(0.03);
});
it("does not guess a resumed session's cost when Claude's saved cost cannot be read", async () => {
  const provider = createClaudeProvider({
    dataDir: await home(),
    command: [
      ...fake("replay.mjs"),
      path.resolve("test-fixtures/claude-resume.synthetic.json"),
    ],
    clock: realClock,
  });
  const input = request();
  // A copy of the cost in the session state is not Claude's record and is not used.
  input.previousSession = { id: "session-one", costUsd: 0.02 };
  const result = await folders.within(
    provider.adapter.execute(
      input,
      {
        signal: new AbortController().signal,
        emit: async () => {},
      },
      { attempts: 2 }
    ),
    "PROVIDER_EXECUTE"
  );
  expect(result.stopReason).toBe("completed");
  expect(result.usage).toEqual({
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    costUsd: null,
  });
});
it("reports a cancelled run's own usage from the cost Claude saved, and the next run pays only its own requests", async () => {
  const root = await home();
  const first = request();
  const organizationId = first.identity.organizationId;
  await saveCost(
    root,
    organizationId,
    "session-one",
    costState(0.5286, [100, 50, 1000, 200])
  );
  // The state the product kept from the last successful run, before and after the cancelled run.
  const stored = { id: "session-one", costUsd: 0.5286 };
  first.previousSession = stored;
  const controller = new AbortController();
  const cancelled = await folders.within(
    (
      await costPeer(root, {
        mode: "cancel",
        costState: costState(0.6037, [110, 80, 3000, 700]),
      })
    ).adapter.execute(
      first,
      {
        signal: controller.signal,
        emit: async () => controller.abort(),
      },
      { attempts: 2 }
    ),
    "PROVIDER_EXECUTE"
  );
  expect(cancelled.stopReason).toBe("cancelled");
  expect(cancelled.usage).toEqual({
    inputTokens: 10,
    outputTokens: 30,
    cacheReadTokens: 2000,
    cacheWriteTokens: 500,
    costUsd: expect.closeTo(0.0751, 6),
  });

  const next = request();
  next.identity.organizationId = organizationId;
  next.previousSession = stored;
  const finished = await folders.within(
    (
      await costPeer(root, {
        mode: "finish",
        result: {
          total_cost_usd: 0.6643,
          usage: { input_tokens: 9, output_tokens: 20 },
        },
        costState: costState(0.6643, [119, 100, 4000, 900]),
      })
    ).adapter.execute(
      next,
      {
        signal: new AbortController().signal,
        emit: async () => {},
      },
      { attempts: 2 }
    ),
    "PROVIDER_EXECUTE"
  );
  expect(finished.stopReason).toBe("completed");
  expect(finished.usage?.costUsd).toBeCloseTo(0.0606, 6);
  // Claude's saved cost is the one record of the session's cost; the session state keeps no copy.
  expect(finished.nextSession).not.toHaveProperty("costUsd");
});
it("leaves a cancelled run's usage unreported when Claude saved no new cost", async () => {
  const root = await home();
  const input = request();
  await saveCost(
    root,
    input.identity.organizationId,
    "session-one",
    costState(0.5286, [100, 50, 1000, 200])
  );
  input.previousSession = { id: "session-one" };
  const controller = new AbortController();
  const result = await folders.within(
    (await costPeer(root, { mode: "cancel" })).adapter.execute(
      input,
      {
        signal: controller.signal,
        emit: async () => controller.abort(),
      },
      { attempts: 2 }
    ),
    "PROVIDER_EXECUTE"
  );
  expect(result.stopReason).toBe("cancelled");
  expect(result.usage).toBeNull();
  // Claude restores its count from the last saved row, so the cost Claude never saved is in neither run.
  const next = request();
  next.identity.organizationId = input.identity.organizationId;
  next.previousSession = { id: "session-one" };
  const finished = await folders.within(
    (
      await costPeer(root, {
        mode: "finish",
        result: { total_cost_usd: 0.5892, usage: { input_tokens: 9 } },
      })
    ).adapter.execute(
      next,
      {
        signal: new AbortController().signal,
        emit: async () => {},
      },
      { attempts: 2 }
    ),
    "PROVIDER_EXECUTE"
  );
  expect(finished.usage?.costUsd).toBeCloseTo(0.0606, 6);
});
it("reports zero, not unreported, when Claude saved a new row equal to the last one", async () => {
  const root = await home();
  const input = request();
  const same = costState(0.5286, [100, 50, 1000, 200]);
  await saveCost(root, input.identity.organizationId, "session-one", same);
  input.previousSession = { id: "session-one" };
  const controller = new AbortController();
  const result = await folders.within(
    (await costPeer(root, { mode: "cancel", costState: same })).adapter.execute(
      input,
      {
        signal: controller.signal,
        emit: async () => controller.abort(),
      },
      { attempts: 2 }
    ),
    "PROVIDER_EXECUTE"
  );
  expect(result.stopReason).toBe("cancelled");
  expect(result.usage).toEqual({
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  });
});
it("leaves only the fields Claude did not save unreported", async () => {
  const root = await home();
  const input = request();
  await saveCost(root, input.identity.organizationId, "session-one", {
    totalCostUSD: 0.5,
    modelUsage: {
      "claude-haiku-4-5": {
        inputTokens: 100,
        outputTokens: 50,
        cacheCreationInputTokens: 200,
      },
    },
  });
  input.previousSession = { id: "session-one" };
  const controller = new AbortController();
  const result = await folders.within(
    (
      await costPeer(root, {
        mode: "cancel",
        costState: {
          totalCostUSD: 0.6,
          modelUsage: {
            "claude-haiku-4-5": {
              inputTokens: 110,
              outputTokens: 80,
              cacheCreationInputTokens: 700,
            },
            // A second model without a cache write count makes the session's total unknown.
            "claude-sonnet-5": { inputTokens: 5, outputTokens: 5 },
          },
        },
      })
    ).adapter.execute(
      input,
      {
        signal: controller.signal,
        emit: async () => controller.abort(),
      },
      { attempts: 2 }
    ),
    "PROVIDER_EXECUTE"
  );
  expect(result.usage).toEqual({
    inputTokens: 15,
    outputTokens: 35,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    costUsd: expect.closeTo(0.1, 6),
  });
});
it("does not guess a resumed run's cost when Claude's saved row has no cost", async () => {
  const root = await home();
  const input = request();
  await saveCost(root, input.identity.organizationId, "session-one", {
    modelUsage: { "claude-haiku-4-5": { inputTokens: 100 } },
  });
  input.previousSession = { id: "session-one" };
  const result = await folders.within(
    (
      await costPeer(root, {
        mode: "finish",
        result: { total_cost_usd: 0.6, usage: { input_tokens: 9 } },
      })
    ).adapter.execute(
      input,
      {
        signal: new AbortController().signal,
        emit: async () => {},
      },
      { attempts: 2 }
    ),
    "PROVIDER_EXECUTE"
  );
  expect(result.usage?.inputTokens).toBe(9);
  expect(result.usage?.costUsd).toBeNull();
});
const backgroundTask = (count: number) => ({
  type: "system",
  subtype: "background_tasks_changed",
  tasks: Array.from({ length: count }, (_, n) => ({
    task_id: `bash-${n}`,
    task_type: "local_bash",
  })),
});
async function resumedFrom(root: string, saved: Record<string, unknown>) {
  const input = request();
  await saveCost(root, input.identity.organizationId, "session-one", saved);
  input.previousSession = { id: "session-one" };
  return input;
}
it("reports the cost Claude saved when it exits with background work and no result", async () => {
  const root = await home();
  const input = await resumedFrom(
    root,
    costState(0.5286, [100, 50, 1000, 200])
  );
  const result = await folders.within(
    (
      await costPeer(root, {
        mode: "script",
        frames: [backgroundTask(1), "save"],
        costState: costState(0.6037, [110, 80, 3000, 700]),
      })
    ).adapter.execute(
      input,
      {
        signal: new AbortController().signal,
        emit: async () => {},
      },
      { attempts: 2 }
    ),
    "PROVIDER_EXECUTE"
  );
  // 백그라운드 일이 끝나지 않았으므로 실패지만, Claude가 저장한 비용은 이 실행의 몫이다.
  expect(result.stopReason).toBe("failed");
  expect(result.error).toContain("백그라운드");
  expect(result.nextSession).toBeNull();
  expect(result.usage).toEqual({
    inputTokens: 10,
    outputTokens: 30,
    cacheReadTokens: 2000,
    cacheWriteTokens: 500,
    costUsd: expect.closeTo(0.0751, 6),
  });
});
it("charges a resumed run with several results its last total minus the saved cost and adds each turn's tokens", async () => {
  const root = await home();
  const input = await resumedFrom(root, costState(0.02, [1, 1, 0, 0]));
  const result = await folders.within(
    (
      await costPeer(root, {
        mode: "script",
        frames: [
          backgroundTask(1),
          {
            type: "result",
            subtype: "success",
            total_cost_usd: 0.03,
            usage: { input_tokens: 10, output_tokens: 3 },
          },
          backgroundTask(0),
          { type: "system", subtype: "init" },
          {
            type: "result",
            subtype: "success",
            total_cost_usd: 0.05,
            usage: { input_tokens: 4, output_tokens: 2 },
          },
          "save",
        ],
        costState: costState(0.05, [15, 6, 0, 0]),
      })
    ).adapter.execute(
      input,
      {
        signal: new AbortController().signal,
        emit: async () => {},
      },
      { attempts: 2 }
    ),
    "PROVIDER_EXECUTE"
  );
  expect(result.stopReason).toBe("completed");
  expect(result.nextSession?.id).toBe("session-one");
  expect(result.usage?.inputTokens).toBe(14);
  expect(result.usage?.outputTokens).toBe(5);
  expect(result.usage?.costUsd).toBeCloseTo(0.03, 6);
});
// 합성 peer는 멈춤 신호를 받아 비용을 저장한다. Windows는 프로세스에 신호 처리기를 부르지 않는다.
it(
  "reports the cost Claude saved when a run waiting for background work is cancelled",
  needs("signal-handling"),
  async () => {
    const root = await home();
    const input = await resumedFrom(
      root,
      costState(0.5286, [100, 50, 1000, 200])
    );
    const controller = new AbortController();
    const activities = heardActivities((activity) => {
      if (
        activity.type === "progress" &&
        activity.text === "백그라운드 작업이 끝나기를 기다립니다."
      )
        controller.abort();
    });
    const result = await folders.within(
      (
        await costPeer(root, {
          mode: "script",
          frames: [
            backgroundTask(1),
            {
              type: "result",
              subtype: "success",
              total_cost_usd: 0.55,
              usage: { input_tokens: 5, output_tokens: 10 },
            },
          ],
          untilStopped: true,
          costState: costState(0.6037, [110, 80, 3000, 700]),
        })
      ).adapter.execute(
        input,
        {
          signal: controller.signal,
          emit: activities.emit,
        },
        { attempts: 2 }
      ),
      "PROVIDER_EXECUTE"
    );
    expect(await activities.progress()).toContain(
      "백그라운드 작업이 끝나기를 기다립니다."
    );
    expect(result.stopReason).toBe("cancelled");
    expect(result.usage).toEqual({
      inputTokens: 10,
      outputTokens: 30,
      cacheReadTokens: 2000,
      cacheWriteTokens: 500,
      costUsd: expect.closeTo(0.0751, 6),
    });
  }
);
it("charges the run after a compaction only its own cost, using the latest saved cost", async () => {
  const root = await home();
  const input = request();
  await saveCost(
    root,
    input.identity.organizationId,
    "session-one",
    costState(0.225151, [10, 10, 10, 10]),
    // The compaction's own process saved the newer cumulative cost.
    costState(0.3335439, [20, 20, 20, 20])
  );
  input.previousSession = { id: "session-one", costUsd: 0.225151 };
  const result = await folders.within(
    (
      await costPeer(root, {
        mode: "finish",
        result: { total_cost_usd: 0.3519445, usage: { input_tokens: 10 } },
        costState: costState(0.3519445, [30, 30, 30, 30]),
      })
    ).adapter.execute(
      input,
      {
        signal: new AbortController().signal,
        emit: async () => {},
      },
      { attempts: 2 }
    ),
    "PROVIDER_EXECUTE"
  );
  expect(result.usage?.costUsd).toBeCloseTo(0.0184006, 6);
});
it("records the latest primary-session token size, request timestamp and cache TTL from its transcript", async () => {
  const root = await home();
  const input = request();
  const transcripts = path.join(
    connectionFolders(root, "claude").host(input.identity.organizationId).path,
    "config/projects/synthetic"
  );
  await folders.step("CLAUDE_FIXTURE_WRITE", async () => {
    await mkdir(transcripts, { recursive: true });
    await writeFile(
      path.join(transcripts, "session-one.jsonl"),
      [
        JSON.stringify({
          type: "assistant",
          sessionId: "session-one",
          timestamp: "2026-01-01T00:00:00Z",
          message: {
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 400000,
              cache_creation_input_tokens: 50,
              cache_creation: { ephemeral_5m_input_tokens: 50 },
            },
          },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "session-one",
          isSidechain: true,
          timestamp: "2026-01-01T00:01:00Z",
          message: { usage: { input_tokens: 1 } },
        }),
      ].join("\n")
    );
  });
  const provider = createClaudeProvider({
    dataDir: root,
    command: [
      ...fake("replay.mjs"),
      path.resolve("test-fixtures/claude-finish.synthetic.json"),
    ],
    clock: realClock,
  });
  const result = await folders.within(
    provider.adapter.execute(input, {
      signal: new AbortController().signal,
      emit: async () => {},
    }),
    "PROVIDER_EXECUTE"
  );
  expect(result.sessionMaintenance).toEqual({
    tokens: 400150,
    lastRequestAt: "2026-01-01T00:00:00.000Z",
    ttlMs: 300000,
  });
});
it("compacts the saved launch with the same session and requires a compact boundary", async () => {
  const root = await home();
  const fixture = path.join(root, "compact.json");
  await folders.step("CLAUDE_FIXTURE_WRITE", () =>
    writeFile(
      fixture,
      JSON.stringify({
        argv: {
          "--resume": "session-one",
          "--append-system-prompt-file": true,
        },
        argvFile: { "--append-system-prompt-file": "saved instructions" },
        steps: [
          { input: { type: "user", message: { content: "/compact" } } },
          {
            frame: {
              type: "system",
              subtype: "init",
              session_id: "session-one",
            },
          },
          {
            frame: {
              type: "system",
              subtype: "compact_boundary",
              session_id: "session-one",
            },
          },
          {
            frame: {
              type: "result",
              subtype: "success",
              session_id: "session-one",
              total_cost_usd: 0.03,
            },
          },
          { exit: 0 },
        ],
      })
    )
  );
  const provider = createClaudeProvider({
    dataDir: root,
    command: [...fake("replay.mjs"), fixture],
    clock: realClock,
  });
  expect(provider.adapter.capabilities.precompact).toBe(true);
  const session = {
    id: "session-one",
    costUsd: 0.02,
    launch: {
      instructions: "saved instructions",
      cwd: root,
      model: null,
    },
  };
  const result = await folders.within(
    provider.adapter.precompact(
      {
        session,
        access: request().access,
        execution: "host",
        organizationId: crypto.randomUUID(),
      },
      new AbortController().signal
    ),
    "CLAUDE_PRECOMPACT"
  );
  expect(result.ok).toBe(true);
  expect(result.nextSession?.id).toBe("session-one");
  await folders.step("CLAUDE_FIXTURE_WRITE", () =>
    writeFile(
      fixture,
      JSON.stringify({
        steps: [
          { input: { type: "user" } },
          {
            frame: {
              type: "result",
              subtype: "success",
              session_id: "session-one",
            },
          },
          { exit: 0 },
        ],
      })
    )
  );
  expect(
    (
      await folders.within(
        provider.adapter.precompact(
          {
            session,
            access: request().access,
            execution: "host",
            organizationId: crypto.randomUUID(),
          },
          new AbortController().signal
        ),
        "CLAUDE_PRECOMPACT"
      )
    ).ok
  ).toBe(false);
});
it("waits for an orphaned child to exit before settling cancellation", async () => {
  const root = await home(),
    controller = new AbortController();
  const lifelines = await acquireLifelines(folders);
  const provider = createClaudeProvider({
    dataDir: root,
    command: [
      ...fake("claude-orphan.synthetic.mjs"),
      lifelines.hold("orphan", 'process.send("ready");'),
    ],
    clock: realClock,
  });
  const input = request();
  const result = await folders.within(
    provider.adapter.execute(input, {
      signal: controller.signal,
      emit: async () => {
        controller.abort();
      },
    }),
    "PROVIDER_EXECUTE"
  );
  expect(result.stopReason).toBe("cancelled");
  await lifelines.endedWhenAsked("orphan");
});

it("compacts through the real compact protocol output", async () => {
  const root = await home();
  const provider = createClaudeProvider({
    dataDir: root,
    command: [
      ...fake("claude-simulator.mjs"),
      "--recording",
      path.resolve("test-fixtures/claude-recorded.json"),
    ],
    clock: realClock,
  });
  const session = {
    id: "session-one",
    costUsd: 0,
    launch: { instructions: "지침", cwd: root, model: null },
  };
  const result = await folders.within(
    provider.adapter.precompact(
      {
        session,
        access: request().access,
        execution: "host",
        organizationId: crypto.randomUUID(),
      },
      new AbortController().signal
    ),
    "CLAUDE_PRECOMPACT"
  );
  expect(result.ok).toBe(true);
  expect(result.nextSession?.id).toBe("session-one");
});

// 첫 턴이 끝나 입력을 닫은 뒤에도 Claude는 띄운 백그라운드 명령을 기다렸다가 그 결과로 한 턴 더 한다.
// 실제 Claude 2.1.317 녹화: 기다리는 서브에이전트 → 45초 백그라운드 명령 → 첫 결과 → 명령 끝 → 두 번째 턴(init이 다시 온다) → 결과.
it("keeps the run open for a background command and finishes with the turn that handles its outcome", async () => {
  const provider = createClaudeProvider({
    dataDir: await home(),
    command: [
      ...fake("replay.mjs"),
      path.resolve("test-fixtures/claude-background-recorded.json"),
    ],
    clock: realClock,
  });
  const input = request();
  let steeredAfterFirstTurn: string | undefined;
  const activities = heardActivities(async (activity) => {
    if (activity.type !== "progress" || !activity.text.includes("백그라운드"))
      return;
    steeredAfterFirstTurn = await folders.within(
      provider.adapter.steer({
        runId: input.identity.runId,
        messageId: crypto.randomUUID(),
        conversationId: crypto.randomUUID(),
        body: "늦은 말",
      }),
      "CLAUDE_STEER"
    );
  });
  const result = await folders.within(
    provider.adapter.execute(input, {
      signal: new AbortController().signal,
      emit: activities.emit,
    }),
    "PROVIDER_EXECUTE"
  );
  // 두 번째 턴의 init은 실행 시도의 시작이 아니므로 시작 활동은 한 번이다.
  expect(await activities.progress()).toEqual([
    "프로바이더가 작업을 시작했습니다.",
    "백그라운드 작업이 끝나기를 기다립니다.",
  ]);
  expect(result.stopReason).toBe("completed");
  // 턴마다의 토큰은 더하고, 비용은 마지막 결과의 누계다.
  expect(result.usage).toEqual({
    inputTokens: 12,
    outputTokens: 779,
    cacheReadTokens: 107249,
    cacheWriteTokens: 3332,
    costUsd: 0.006115485,
  });
  expect(result.nextSession?.id).toBe("<session>");
  // 입력을 닫은 뒤에는 끼워 넣기를 받지 않는다.
  expect(steeredAfterFirstTurn).toBe("rejected");
});

// 기다리는(foreground) 서브에이전트는 시작 신호만 내고 끝 신호를 약속하지 않는다.
// 백그라운드 일은 Claude가 내는 살아 있는 목록으로만 판단하므로, 이 실행은 결과대로 끝난다.
it("finishes with its result when a foreground task never reports back", async () => {
  const provider = createClaudeProvider({
    dataDir: await home(),
    command: [
      ...fake("replay.mjs"),
      path.resolve("test-fixtures/claude-foreground-task.synthetic.json"),
    ],
    clock: realClock,
  });
  const activities = heardActivities();
  const result = await folders.within(
    provider.adapter.execute(request(), {
      signal: new AbortController().signal,
      emit: activities.emit,
    }),
    "PROVIDER_EXECUTE"
  );
  expect(result.stopReason).toBe("completed");
  expect(result.nextSession?.id).toBe("session-fg");
  expect(await activities.progress()).not.toContain(
    "백그라운드 작업이 끝나기를 기다립니다."
  );
});

it("cancels a run that is waiting for a background command", async () => {
  const provider = createClaudeProvider({
    dataDir: await home(),
    command: [
      ...fake("replay.mjs"),
      path.resolve("test-fixtures/claude-background-hang.synthetic.json"),
    ],
    clock: realClock,
  });
  const controller = new AbortController();
  const activities = heardActivities((activity) => {
    if (activity.type === "progress" && activity.text.includes("백그라운드"))
      controller.abort();
  });
  const result = await folders.within(
    provider.adapter.execute(request(), {
      signal: controller.signal,
      emit: activities.emit,
    }),
    "PROVIDER_EXECUTE"
  );
  // 백그라운드 명령을 기다리는 중에 취소했다. 그 명령은 끝나지 않으므로 취소가 기다림을 끊지 않았다면 실행이 끝나지 않고
  // 시험 시한에 걸린다. 걸린 시간은 재지 않는다(docs/agents/CODING_STANDARDS.md#time).
  expect(await activities.progress()).toContain(
    "백그라운드 작업이 끝나기를 기다립니다."
  );
  expect(result.stopReason).toBe("cancelled");
});

const recordedFixture = z.looseObject({
  steps: z.array(
    z.looseObject({
      frame: z.looseObject({ type: z.string().optional() }).optional(),
    })
  ),
});
/** 백그라운드 작업이 알리기 전에 끝나는 녹화를 고쳐 재생한다. */
async function runBackgroundLost(
  change: (fixture: z.infer<typeof recordedFixture>) => void
) {
  const fixture = recordedFixture.parse(
    JSON.parse(
      await folders.step("CLAUDE_FIXTURE_READ", () =>
        readFile(
          path.resolve("test-fixtures/claude-background-lost.synthetic.json"),
          "utf8"
        )
      )
    )
  );
  change(fixture);
  const root = await home();
  const file = path.join(root, "lost.json");
  await folders.step("CLAUDE_FIXTURE_WRITE", () =>
    writeFile(file, JSON.stringify(fixture))
  );
  const provider = createClaudeProvider({
    dataDir: root,
    command: [...fake("replay.mjs"), file],
    clock: realClock,
  });
  return folders.within(
    provider.adapter.execute(request(), {
      signal: new AbortController().signal,
      emit: async () => {},
    }),
    "PROVIDER_EXECUTE"
  );
}

// 띄운 백그라운드 작업이 끝났다고 알리기 전에 프로그램이 끝나면 일은 끝나지 않았으므로, 첫 턴의 성공 결과는 중간 결과다.
// 그래서 실행 시도를 성공으로 남기지 않고 세션도 저장하지 않지만, 이미 보고된 턴의 사용량은 실제로 쓴 것이라 남긴다.
it.each([1, 0])(
  "fails a run whose program exits with code %i before a background command reports back",
  async (code) => {
    const result = await runBackgroundLost((fixture) => {
      fixture.steps[fixture.steps.length - 1] = { exit: code };
    });
    expect(result.stopReason).toBe("failed");
    expect(result.nextSession).toBeNull();
    expect(result.error).toContain("백그라운드");
    expect(result.usage).toEqual({
      inputTokens: 10,
      outputTokens: 3,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      costUsd: 0.01,
    });
  }
);

// 로그인 판정은 준비 상태를 다시 확인하게 하므로 백그라운드 작업이 남아도 남긴다.
it("keeps a login problem when the program exits before a background command reports back", async () => {
  const result = await runBackgroundLost((fixture) => {
    const recorded = present(
      fixture.steps
        .map(({ frame }) => frame)
        .find((frame) => frame?.type === "result"),
      "the recorded result"
    );
    recorded.is_error = true;
    recorded.api_error_status = 401;
  });
  expect(result.stopReason).toBe("failed");
  expect(result.nextSession).toBeNull();
  expect(result.errorCode).toBe("login_required");
});

describe("usage numbers outside the contract", () => {
  const result = (usage: Record<string, unknown>, total?: unknown) => ({
    type: "result",
    subtype: "success",
    ...(total === undefined ? {} : { total_cost_usd: total }),
    usage,
  });

  it("keeps a turn total unreported once a bad turn is in it, and keeps the success, session and other totals", async () => {
    const warnings = watchDiagnostics(folders, "warn");
    const root = await home();
    const outcome = await folders.within(
      (
        await costPeer(root, {
          mode: "script",
          frames: [
            result({ input_tokens: 1, output_tokens: 100 }),
            result({ input_tokens: 2, output_tokens: -3 }),
            result({ input_tokens: 3, output_tokens: 50 }, 0.25),
          ],
        })
      ).adapter.execute(request(), {
        signal: new AbortController().signal,
        emit: async () => {},
      }),
      "PROVIDER_EXECUTE"
    );
    expect(outcome.stopReason).toBe("completed");
    expect(outcome.nextSession?.id).toBe("fresh-session");
    expect(outcome.usage).toEqual({
      inputTokens: 6,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      costUsd: 0.25,
    });
    expect(warnings.seen()).toEqual([
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "claude",
          field: "outputTokens",
          reason: "invalid_value",
        },
      },
    ]);
  });

  it("leaves an overflowing turn total, a fractional count and an unsafe count unreported", async () => {
    const warnings = watchDiagnostics(folders, "warn");
    const root = await home();
    const outcome = await folders.within(
      (
        await costPeer(root, {
          mode: "script",
          frames: [
            result({
              input_tokens: Number.MAX_SAFE_INTEGER,
              output_tokens: 1.5,
              cache_read_input_tokens: 2 ** 53,
              cache_creation_input_tokens: 4,
            }),
            result({ input_tokens: 1, cache_creation_input_tokens: 5 }, 0.1),
          ],
        })
      ).adapter.execute(request(), {
        signal: new AbortController().signal,
        emit: async () => {},
      }),
      "PROVIDER_EXECUTE"
    );
    expect(outcome.stopReason).toBe("completed");
    expect(outcome.usage).toEqual({
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: 9,
      costUsd: 0.1,
    });
    expect(warnings.seen()).toEqual([
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "claude",
          field: "inputTokens",
          reason: "overflow",
        },
      },
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "claude",
          field: "outputTokens",
          reason: "invalid_value",
        },
      },
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "claude",
          field: "cacheReadTokens",
          reason: "invalid_value",
        },
      },
    ]);
  });

  it("does not turn a session cost that went down into zero", async () => {
    watchDiagnostics(folders, "warn");
    const root = await home();
    const input = await resumedFrom(root, costState(0.5, [100, 50, 0, 0]));
    const outcome = await folders.within(
      (
        await costPeer(root, {
          mode: "finish",
          result: { total_cost_usd: 0.4, usage: { input_tokens: 9 } },
        })
      ).adapter.execute(
        input,
        {
          signal: new AbortController().signal,
          emit: async () => {},
        },
        { attempts: 2 }
      ),
      "PROVIDER_EXECUTE"
    );
    expect(outcome.stopReason).toBe("completed");
    expect(outcome.usage?.inputTokens).toBe(9);
    expect(outcome.usage?.costUsd).toBeNull();
  });

  it("isolates bad figures in the cost Claude saved for a cancelled run, field by field", async () => {
    const warnings = watchDiagnostics(folders, "warn");
    const root = await home();
    const input = await resumedFrom(root, {
      totalCostUSD: 0.5,
      modelUsage: {
        "claude-haiku-4-5": {
          inputTokens: 100,
          outputTokens: 50,
          cacheReadInputTokens: 1000,
          cacheCreationInputTokens: -5,
        },
      },
    });
    const controller = new AbortController();
    const outcome = await folders.within(
      (
        await costPeer(root, {
          mode: "cancel",
          costState: {
            totalCostUSD: 0.6,
            modelUsage: {
              "claude-haiku-4-5": {
                inputTokens: Number.MAX_SAFE_INTEGER,
                outputTokens: 40,
                cacheReadInputTokens: 1500,
                cacheCreationInputTokens: 700,
              },
              "claude-sonnet-5": {
                inputTokens: 1,
                outputTokens: 0,
                cacheReadInputTokens: 0.5,
                cacheCreationInputTokens: 0,
              },
            },
          },
        })
      ).adapter.execute(
        input,
        {
          signal: controller.signal,
          emit: async () => controller.abort(),
        },
        { attempts: 2 }
      ),
      "PROVIDER_EXECUTE"
    );
    expect(outcome.stopReason).toBe("cancelled");
    expect(outcome.usage).toEqual({
      // The two models' sum overflows.
      inputTokens: null,
      // 50 → 40 is a decrease, not zero.
      outputTokens: null,
      // A fractional count in one model.
      cacheReadTokens: null,
      // The baseline was bad, so the difference is unknown.
      cacheWriteTokens: null,
      costUsd: expect.closeTo(0.1, 6),
    });
    expect(warnings.seen()).toEqual([
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "claude",
          field: "inputTokens",
          reason: "overflow",
        },
      },
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "claude",
          field: "outputTokens",
          reason: "negative_result",
        },
      },
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "claude",
          field: "cacheReadTokens",
          reason: "invalid_value",
        },
      },
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "claude",
          field: "cacheWriteTokens",
          reason: "invalid_operand",
        },
      },
    ]);
  });

  it("isolates a decreased saved total when the run ends without a result frame, keeping the other figures", async () => {
    const warnings = watchDiagnostics(folders, "warn");
    const root = await home();
    const input = await resumedFrom(root, costState(0.5, [100, 50, 10, 0]));
    const outcome = await folders.within(
      (
        await costPeer(root, {
          mode: "script",
          frames: ["save"],
          costState: costState(0.6, [110, 40, 20, 5]),
        })
      ).adapter.execute(
        input,
        {
          signal: new AbortController().signal,
          emit: async () => {},
        },
        { attempts: 2 }
      ),
      "PROVIDER_EXECUTE"
    );
    expect(outcome.stopReason).toBe("failed");
    expect(outcome.usage).toEqual({
      inputTokens: 10,
      outputTokens: null,
      cacheReadTokens: 10,
      cacheWriteTokens: 5,
      costUsd: expect.closeTo(0.1, 6),
    });
    expect(warnings.seen()).toEqual([
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "claude",
          field: "outputTokens",
          reason: "negative_result",
        },
      },
    ]);
  });

  it("does not take an infinite saved cost as a figure", async () => {
    watchDiagnostics(folders, "warn");
    const root = await home();
    const input = await resumedFrom(root, costState(0.5, [100, 50, 0, 0]));
    // JSON has no Infinity; a huge literal parses to it.
    const folder = path.join(
      connectionFolders(root, "claude").host(input.identity.organizationId)
        .path,
      "config/projects/synthetic"
    );
    const file = path.join(folder, "session-one.jsonl");
    await folders.step("CLAUDE_FIXTURE_WRITE", async () => {
      await writeFile(
        file,
        (await readFile(file, "utf8")).replace(
          '"totalCostUSD":0.5',
          '"totalCostUSD":1e400'
        )
      );
    });
    const outcome = await folders.within(
      (
        await costPeer(root, {
          mode: "finish",
          result: { total_cost_usd: 0.6, usage: { input_tokens: 9 } },
        })
      ).adapter.execute(
        input,
        {
          signal: new AbortController().signal,
          emit: async () => {},
        },
        { attempts: 2 }
      ),
      "PROVIDER_EXECUTE"
    );
    expect(outcome.stopReason).toBe("completed");
    expect(outcome.usage?.inputTokens).toBe(9);
    expect(outcome.usage?.costUsd).toBeNull();
  });

  it("keeps the turns already reported when a cancelled run leaves no new saved cost", async () => {
    watchDiagnostics(folders, "warn");
    const root = await home();
    const input = await resumedFrom(root, costState(0.5, [100, 50, 0, 0]));
    const controller = new AbortController();
    const outcome = await folders.within(
      (
        await costPeer(root, {
          mode: "script",
          // Background work keeps the run going after the result; Claude saves no new cost row on the way out.
          frames: [
            backgroundTask(1),
            result({ input_tokens: 7, output_tokens: 3 }, 0.7),
          ],
          untilStopped: true,
        })
      ).adapter.execute(
        input,
        {
          signal: controller.signal,
          emit: async (event) => {
            if (JSON.stringify(event).includes("백그라운드"))
              controller.abort();
          },
        },
        { attempts: 2 }
      ),
      "PROVIDER_EXECUTE"
    );
    expect(outcome.stopReason).toBe("cancelled");
    expect(outcome.usage).toEqual({
      inputTokens: 7,
      outputTokens: 3,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      costUsd: expect.closeTo(0.2, 6),
    });
  });
});
