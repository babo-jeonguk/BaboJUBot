import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { Clock } from "@babojubot/process";
import {
  acquireListener,
  awaitedLater,
  type Acquiring,
} from "@babojubot/process/test-cleanup";
import {
  entryState,
  lineMatching,
  loggedDiagnostics,
  manualClock,
  OutputLines,
  ReadyLineFailure,
  stageTierMs,
} from "@babojubot/process/test-support";
import {
  attemptEach,
  combinedFailure,
  orIfUnreadable,
  type RunResult,
} from "@babojubot/contracts";
import {
  failureOf,
  neverAborted,
  ownedSpy,
  testFolders,
  TestResourceFailure,
} from "@babojubot/process/testing";
import {
  activationPauseMs,
  lastAskLeadMs,
  createOpenCodeProvider as unownedOpenCodeProvider,
  pluginActivationMs,
  requestTimeoutMs,
} from "./opencode.ts";
import {
  required,
  request,
  saying,
  openCodeCallLimits,
} from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";
import { sharedFixturePoints } from "./fixture-points-support.ts";
import { answeredAfter } from "./slow-program-support.ts";
import { pointsArgument } from "../../test-fixtures/fixture-point.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** OpenCode 시험 폴더가 만들어지기까지. */
    OPENCODE_FOLDER: Record<string, never>;
    /** OpenCode 시험의 fixture·상태 파일 읽기. */
    OPENCODE_FIXTURE_READ: Record<string, never>;
    /** OpenCode 시험의 fixture·상태 파일 쓰기. */
    OPENCODE_FIXTURE_WRITE: Record<string, never>;
    /** 맡긴 OpenCode 준비 확인이 끝나기까지. */
    OPENCODE_READINESS: Record<string, never>;
    /** 맡긴 OpenCode 모델 목록 조회가 끝나기까지. */
    OPENCODE_LIST_MODELS: Record<string, never>;
    /** 제품이 활성화 쉼 타이머를 걸기까지. */
    OPENCODE_PAUSE: Record<string, never>;
    /** 가짜 서버가 다시 묻는 요청을 받기까지. */
    OPENCODE_NOTICE: Record<string, never>;
    /** 가짜 서버의 시작 지점이 지점 서버에 기록되기까지. */
    OPENCODE_GATE_REACHED: Record<string, never>;
    /** 가짜 서버의 로그인 저장 지점이 지점 서버에 기록되기까지. */
    OPENCODE_HOLD_REACHED: Record<string, never>;
    /** 실행이 시작됐다는 진행 알림이 오기까지. */
    OPENCODE_RUN_BEGAN: Record<string, never>;
    /** 완료한 요청의 타이머가 시계에 남았는지 보는 단계. */
    OPENCODE_TIMER_SCHEDULED: Record<string, never>;
    /** 시뮬레이터가 주소 줄을 알리기까지. */
    OPENCODE_SIMULATOR_ADDRESS: Record<string, never>;
    /** 가짜 서버의 요청 계약 확인 HTTP 요청. */
    OPENCODE_SIMULATOR_REQUEST: Record<string, never>;
    /** 다른 실행이 끝나기 전에 경합 도착 신호를 기다리는 단계. */
    OPENCODE_RACE_SIGNAL: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const fixturePoints = sharedFixturePoints(folders);
/** 조회는 가짜 프로그램 하나의 시작부터 끝까지라 그 연결의 모델 목록 상한으로 기다린다. */
const modelRefusal = (listing: Acquiring<unknown>) =>
  folders.rejection(listing, "OPENCODE_LIST_MODELS");
const providers = providerOwnership(folders);
const createOpenCodeProvider = providers.owning(
  unownedOpenCodeProvider,
  openCodeCallLimits
);
it("runs an isolated v2 server per attempt, uses a free model, and stops it after success", async () => {
  const root = await folders.within(
    folders.make("opencode-test-"),
    "OPENCODE_FOLDER"
  );
  const provider = createOpenCodeProvider({
    dataDir: root,
    command: [
      process.execPath,
      path.resolve("test-fixtures/opencode-simulator.mjs"),
    ],
  });
  expect(
    await folders.within(
      provider.adapter.checkReadiness(new AbortController().signal),
      "OPENCODE_READINESS"
    )
  ).toMatchObject({ status: "ready" });
  const input = request();
  input.instructions = [{ path: "role.md", content: "제품 역할 지침" }];
  const result = await folders.within(
    provider.adapter.execute(input, {
      signal: new AbortController().signal,
      emit: async () => {},
    }),
    "PROVIDER_EXECUTE"
  );
  expect(result.stopReason).toBe("completed");
  expect(result.nextSession?.id).toMatch(/^ses_/);
  expect(result.usage).toEqual({
    inputTokens: 12,
    outputTokens: 3,
    cacheReadTokens: 5,
    cacheWriteTokens: 0,
    costUsd: 0,
  });
});

it("keeps its SSE stream alive beyond the startup timeout", async () => {
  const root = await folders.within(
    folders.make("opencode-long-"),
    "OPENCODE_FOLDER"
  );
  const points = fixturePoints.scene();
  const clock = manualClock();
  const provider = createOpenCodeProvider({
    clock,
    dataDir: root,
    command: [
      process.execPath,
      path.resolve("test-fixtures/opencode-simulator.mjs"),
      pointsArgument(points.address),
    ],
  });
  const input = request();
  input.wakeReasons = saying("느린 작업")(
    input.access,
    input.identity
  ).wakeReasons;
  const result = await answeredAfter(
    folders,
    points,
    clock,
    provider.adapter.execute(input, {
      signal: new AbortController().signal,
      emit: async () => {},
    }),
    10_500
  );
  expect(result.stopReason).toBe("completed");
});

describe("usage numbers outside the contract", () => {
  async function run(usage: { before: unknown; after: unknown }) {
    const root = await folders.within(
      folders.make("opencode-usage-"),
      "OPENCODE_FOLDER"
    );
    const file = path.join(root, "usage.json");
    await folders.step("OPENCODE_FIXTURE_WRITE", () =>
      writeFile(file, JSON.stringify(usage))
    );
    return await folders.within(
      createOpenCodeProvider({
        dataDir: root,
        command: [
          process.execPath,
          path.resolve("test-fixtures/opencode-simulator.mjs"),
          "--usage",
          file,
        ],
      }).adapter.execute(request(), {
        signal: new AbortController().signal,
        emit: async () => {},
      }),
      "PROVIDER_EXECUTE"
    );
  }

  it("leaves a decreased, fractional or unsafe session total unreported and keeps the success and the other figures", async () => {
    const warn = ownedSpy(folders, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    const result = await run({
      before: {
        tokens: { input: 100, output: 50, cache: { read: 10, write: 0 } },
        cost: 0.5,
      },
      after: {
        tokens: {
          input: 90,
          output: 60.5,
          cache: { read: 2 ** 53, write: 3 },
        },
        cost: 0.75,
      },
    });
    expect(result.stopReason).toBe("completed");
    expect(result.nextSession?.id).toMatch(/^ses_/);
    expect(result.usage).toEqual({
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: 3,
      costUsd: 0.25,
    });
    expect(loggedDiagnostics(warn.mock.calls)).toEqual([
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "opencode",
          field: "inputTokens",
          reason: "negative_result",
        },
      },
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "opencode",
          field: "outputTokens",
          reason: "invalid_value",
        },
      },
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "opencode",
          field: "cacheReadTokens",
          reason: "invalid_value",
        },
      },
    ]);
  });

  it("reads an unreported starting total as zero but not a bad one", async () => {
    ownedSpy(folders, () => vi.spyOn(console, "warn")).mockImplementation(
      () => {}
    );
    const result = await run({
      before: { tokens: { input: -1, output: 0 }, cost: null },
      after: {
        tokens: { input: 10, output: 4, cache: { read: 5, write: 1 } },
        cost: 0.1,
      },
    });
    expect(result.usage).toEqual({
      inputTokens: null,
      outputTokens: 4,
      cacheReadTokens: 5,
      cacheWriteTokens: 1,
      costUsd: 0.1,
    });
  });
});

// OpenCode 2.2.6 `session.execution.failed`의 data.error(type·선택 status)만 읽어 제품 문구로 알린다.
// 합성 재생이며 실제 SSE 녹화가 아니다.
describe("failed executions", () => {
  const secret = "sk-synthetic-147-secret";
  const research = "합성 연구 입력 147";
  async function run(failing: { error: unknown; foreign?: boolean }) {
    const root = await folders.within(
      folders.make("opencode-failed-"),
      "OPENCODE_FOLDER"
    );
    const file = path.join(root, "fail.json");
    await folders.step("OPENCODE_FIXTURE_WRITE", () =>
      writeFile(file, JSON.stringify(failing))
    );
    const activities: unknown[] = [];
    const input = request();
    const result = await folders.within(
      createOpenCodeProvider({
        dataDir: root,
        command: [
          process.execPath,
          path.resolve("test-fixtures/opencode-simulator.mjs"),
          "--fail",
          file,
        ],
      }).adapter.execute(input, {
        signal: new AbortController().signal,
        emit: async (activity) => {
          activities.push(activity);
        },
      }),
      "PROVIDER_EXECUTE"
    );
    const prompts = (
      await folders.step("OPENCODE_FIXTURE_READ", () =>
        readFile(file + ".prompts", "utf8")
      )
    )
      .trim()
      .split("\n").length;
    return { result, activities, prompts, token: input.access.token };
  }
  // 원문 message·body와 덧붙은 필드에 비밀값·연구 내용이 섞여 있어도 공개 결과로 옮기지 않는다.
  const tainted = (type: string, status?: number) => ({
    type,
    message: `${type} ${secret} ${research}`,
    ...(status === undefined ? {} : { status }),
    response: {
      body: JSON.stringify({ error: { message: secret, input: research } }),
    },
    reasoning: research,
    retryAfterMs: 1000,
  });
  const exposes = (value: unknown, token: string) => {
    const text = JSON.stringify(value);
    return [secret, research, token, "provider.", "response"].some((s) =>
      text.includes(s)
    );
  };

  it("reports a refused request with a safe reason, not as login required, and sends the prompt once", async () => {
    const { result, activities, prompts, token } = await run({
      error: tainted("provider.invalid-request", 400),
    });
    expect(result).toMatchObject({
      stopReason: "failed",
      usage: null,
      error:
        "모델 서비스가 요청을 거부했습니다(HTTP 400). 도구 정의나 입력이 이 모델과 맞지 않을 수 있습니다.",
    });
    expect(result.errorCode ?? null).toBeNull();
    expect(prompts).toBe(1);
    expect(exposes(result, token) || exposes(activities, token)).toBe(false);
  });

  it("leaves the status out when OpenCode gives none or an invalid one", async () => {
    for (const status of [undefined, 999, 400.5]) {
      const { result } = await run({
        error: { ...tainted("provider.invalid-request"), status },
      });
      expect(result.error, String(status)).toBe(
        "모델 서비스가 요청을 거부했습니다. 도구 정의나 입력이 이 모델과 맞지 않을 수 있습니다."
      );
    }
  });

  it("reports an explicit authentication failure as login required", async () => {
    const { result, token } = await run({
      error: tainted("provider.auth", 401),
    });
    expect(result).toMatchObject({
      stopReason: "failed",
      errorCode: "login_required",
      error:
        "모델 서비스가 인증을 거부했습니다(HTTP 401). 프로바이더 로그인을 확인해 주세요.",
    });
    expect(exposes(result, token)).toBe(false);
  });

  const unknownKind = (http: string) =>
    `OpenCode가 실행을 실패로 끝냈습니다${http}. 다시 실행해 보고, 같은 일이 계속되면 프로바이더 상태를 확인해 주세요.`;
  const unreadableEnding =
    "OpenCode가 보낸 실행 종료 정보를 읽을 수 없습니다. 다시 실행해 보고, 같은 일이 계속되면 OpenCode 판을 확인해 주세요.";
  it.each([
    ["an unknown kind", tainted("unknown"), unknownKind("")],
    [
      "another kind with its status",
      tainted("provider.rate-limit", 429),
      unknownKind("(HTTP 429)"),
    ],
    [
      "a kind that only looks like a refusal",
      tainted("provider.invalid-request-ish", 400),
      unknownKind("(HTTP 400)"),
    ],
    [
      "an error without a kind",
      { message: secret, status: 400 },
      unreadableEnding,
    ],
    [
      "an error that is only a string",
      "provider.invalid-request",
      unreadableEnding,
    ],
    ["no error", null, unreadableEnding],
    ["a kind that is not text", { type: 400, status: 400 }, unreadableEnding],
  ])(
    "names %s as its own reason without exposing it",
    async (_name, error, reason) => {
      const { result, token } = await run({ error });
      expect(result).toMatchObject({ stopReason: "failed", error: reason });
      expect(result.errorCode ?? null).toBeNull();
      expect(exposes(result, token)).toBe(false);
    }
  );

  it("ignores another session's failure on the shared event stream", async () => {
    const { result } = await run({
      foreign: true,
      error: tainted("provider.invalid-request", 400),
    });
    expect(result.errorCode ?? null).toBeNull();
    expect(result.error).toMatch(/^모델 서비스가 요청을 거부했습니다/);
  });
});

// 실제 OpenCode 2.2.6은 새 조직 폴더에 서버 둘이 함께 뜨면 DB를 함께 만들다 하나가 끝났다. `--startup-race`가 그 합성이다.
// 먼저 차례를 잡은 서버는 시험이 지점을 놓을 때까지 뜨는 중에 머문다.
describe("one organization folder", () => {
  const waitingText = "먼저 시작한 OpenCode가 준비될 때까지 기다립니다.";
  const isWaiting = (activity: unknown) =>
    isDeepStrictEqual(activity, { type: "progress", text: waitingText });
  const arrival = (
    signal: ReturnType<typeof folders.signal>,
    runs: Acquiring<RunResult>[]
  ) =>
    Promise.all(
      runs.map((run) =>
        folders.wait(signal.arrived, "OPENCODE_RACE_SIGNAL", { unless: run })
      )
    );
  const racing = async () => {
    const root = await folders.within(
      folders.make("opencode-race-"),
      "OPENCODE_FOLDER"
    );
    const p = fixturePoints.scene();
    const pointsFile = path.join(root, "startup-points.json");
    await folders.step("OPENCODE_FIXTURE_WRITE", () =>
      writeFile(pointsFile, JSON.stringify(p.address))
    );
    const adapter = createOpenCodeProvider({
      dataDir: root,
      command: [
        process.execPath,
        path.resolve("test-fixtures/opencode-simulator.mjs"),
        "--startup-race",
        pointsFile,
      ],
    }).adapter;
    const atGate = (stop: { run: Acquiring<RunResult> }) =>
      p.reached("opencode:startup", "OPENCODE_GATE_REACHED", {
        endsWith: stop.run,
      });
    return {
      adapter,
      atGate,
      openGate: () => p.release("startup"),
    };
  };
  const sameOrganization = (organizationId: string) => {
    const input = request();
    input.identity.organizationId = organizationId;
    input.context.organization.id = organizationId;
    return input;
  };
  const waitingSignal = () => {
    const seen = folders.signal();
    return {
      emit: async (activity: unknown) => {
        if (isWaiting(activity)) seen.fire();
      },
      before: (runs: Acquiring<RunResult>[]) => arrival(seen, runs),
    };
  };

  it("starts the servers of two agents one at a time and lets both runs finish", async () => {
    const { adapter, openGate } = await racing();
    const first = request();
    const activities: unknown[] = [];
    const waiting = waitingSignal();
    const runs = [first, sameOrganization(first.identity.organizationId)].map(
      (input) => ({
        run: adapter.execute(input, {
          signal: new AbortController().signal,
          emit: async (activity) => {
            activities.push(activity);
            await waiting.emit(activity);
          },
        }),
      })
    );
    await waiting.before(runs.map((entry) => entry.run));
    openGate();
    // 두 실행을 함께 기다리므로 러너는 실행 상한 한 칸으로 센다.
    const results: RunResult[] = [];
    const failures = await attemptEach(
      runs.map((entry) => async () => {
        results.push(await folders.within(entry.run, "PROVIDER_EXECUTE"));
      })
    );
    if (failures.length > 0)
      throw combinedFailure(failures, "the runs did not end");
    expect(results.map((r) => r.stopReason)).toEqual([
      "completed",
      "completed",
    ]);
    expect(activities.filter(isWaiting)).toHaveLength(1);
    // 두 실행 모두 세션을 남겼는지 먼저 본다. 한쪽이 비어 있으면 아래 비교는 다르다는 이유로 통과한다.
    const sessions = results.map((r) => r.nextSession?.id);
    expect(sessions).toEqual([expect.any(String), expect.any(String)]);
    expect(sessions[0]).not.toBe(sessions[1]);
  });

  it("stops waiting for its turn when cancelled and hands the turn on", async () => {
    const { adapter, atGate, openGate } = await racing();
    const first = request();
    const organizationId = first.identity.organizationId;
    const run = (
      input: ReturnType<typeof request>,
      signal: AbortSignal,
      emit: (activity: unknown) => Promise<void> = async () => {}
    ) => adapter.execute(input, { signal, emit });
    const running = run(first, new AbortController().signal);
    // 취소할 실행이 뒤 차례가 되게, 앞 실행의 서버가 뜨는 중(gate)에 닿은 뒤에 시작한다.
    await atGate({ run: running });
    const cancel = new AbortController();
    const signal = waitingSignal();
    const waiting = run(
      sameOrganization(organizationId),
      cancel.signal,
      signal.emit
    );
    // 차례를 기다리는 분기에 들어간 것을 확인한 뒤 취소한다. 앞 서버는 아직 뜨는 중이다(gate가 닫혀 있다).
    await signal.before([running, waiting]);
    cancel.abort();
    expect(await folders.within(waiting, "PROVIDER_EXECUTE")).toMatchObject({
      stopReason: "cancelled",
      error: null,
    });
    // 취소한 실행이 차례를 넘겼으면, 다음 실행은 앞 서버가 뜬 뒤 차례를 받아 끝난다.
    const after = run(
      sameOrganization(organizationId),
      new AbortController().signal
    );
    openGate();
    const results: { running?: RunResult; after?: RunResult } = {};
    const failures = await attemptEach([
      async () => {
        results.running = await folders.within(running, "PROVIDER_EXECUTE");
      },
      async () => {
        results.after = await folders.within(after, "PROVIDER_EXECUTE");
      },
    ]);
    if (failures.length > 0)
      throw combinedFailure(failures, "the runs did not end");
    expect(results.running?.stopReason).toBe("completed");
    expect(results.after?.stopReason).toBe("completed");
  });
});

// 활성화 기다림 전체(다시 물을지 정하기·쉼·다시 묻기의 답·503 본문 판독)는 서버 주소 뒤 시한 하나를 함께 쓴다.
// 시험 시계로 그 시한을 옮기되, 쉼 타이머가 걸린 것과 다시 묻기가 시뮬레이터에 닿은 것(알림)을 본 뒤에만 옮긴다.
/** plugin 활성화가 시한 안에 끝나지 않은 실행 시도의 이유다. 503 "준비 중" 기다림과 plugin 목록 기다림이 같다. */
const notReady = `OpenCode가 ${pluginActivationMs / 1000}초 안에 준비를 마치지 못해 실행을 시작하지 않았습니다. OpenCode 설정과 plugin을 확인한 뒤 다시 실행해 주세요.`;
function pausingClock(pauseMs: number) {
  const clock = manualClock();
  let count = 0;
  const waiters: {
    n: number;
    signal: ReturnType<typeof folders.signal>;
  }[] = [];
  return {
    ...clock,
    setTimeout(callback: () => void, ms: number) {
      const handle = clock.setTimeout(callback, ms);
      if (ms === pauseMs) {
        count++;
        for (let index = waiters.length - 1; index >= 0; index--)
          if (waiters[index]!.n <= count)
            waiters.splice(index, 1)[0]!.signal.fire();
      }
      return handle;
    },
    pause: (n: number) => {
      if (count >= n) return Promise.resolve();
      const signal = folders.signal();
      waiters.push({ n, signal });
      return folders.wait(signal.arrived, "OPENCODE_PAUSE");
    },
  };
}
/** 시뮬레이터가 요청(시한 전의 다시 묻기, 붙잡아 둔 요청)을 받으면 이 listener에 알린다. */
async function notifying() {
  const arrived = folders.signal();
  const server = await acquireListener(
    folders,
    () =>
      http.createServer((_req, res) => {
        res.end();
        arrived.fire();
      }),
    { port: 0, host: "127.0.0.1" },
    "the activation notice listener"
  );
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("the notice listener has no TCP address");
  return {
    url: `http://127.0.0.1:${address.port}/`,
    arrived: () => folders.wait(arrived.arrived, "OPENCODE_NOTICE"),
  };
}
// OpenCode 2.2.6(server/src/location.ts)은 서버를 연 뒤에도 plugin 활성화를 기다리며, 5초가 지나면 503으로 답한다.
// 준비를 알리는 신호가 없어 adapter는 그 답만 상한 안에서 다시 묻는다(공식 Desktop 클라이언트와 같은 선례).
// 그 밖의 실패 답은 바로 실패이고, 진단에는 HTTP 상태가 코드로 남는다.
describe("plugins still activating", () => {
  type Scene = {
    busy: number;
    body?: unknown;
    then?: "hold" | "endless-503";
    notify?: string;
  };
  async function start(scene: Scene, clock?: Clock) {
    // 경고는 그대로 내보내고 기록만 한다. 엿보기는 그 시험의 첫 획득(폴더)보다 먼저 맡긴다.
    const warn = ownedSpy(folders, () => vi.spyOn(console, "warn"));
    const root = await folders.within(
      folders.make("opencode-activating-"),
      "OPENCODE_FOLDER"
    );
    const file = path.join(root, "activating.json");
    await folders.step("OPENCODE_FIXTURE_WRITE", () =>
      writeFile(file, JSON.stringify(scene))
    );
    const running = createOpenCodeProvider({
      dataDir: root,
      command: [
        process.execPath,
        path.resolve("test-fixtures/opencode-simulator.mjs"),
        "--plugins-activating",
        file,
      ],
      ...(clock ? { clock } : {}),
    }).adapter.execute(request(), {
      signal: new AbortController().signal,
      emit: async () => {},
    });
    return {
      running,
      asked: async () =>
        (
          await folders.step("OPENCODE_FIXTURE_READ", () =>
            readFile(file + ".asked", "utf8")
          )
        )
          .split("\n")
          .filter(Boolean).length,
      warned: () => warn.mock.calls,
    };
  }
  async function run(scene: Scene) {
    const started = await start(scene);
    const result = await folders.within(started.running, "PROVIDER_EXECUTE");
    return { result, asked: await started.asked(), warned: started.warned() };
  }

  it("asks again while OpenCode's plugins are still activating, and runs once they are", async () => {
    const { result, asked, warned } = await run({ busy: 2 });
    expect(result.stopReason).toBe("completed");
    expect(asked).toBe(3);
    expect(loggedDiagnostics(warned)).toEqual([]);
  });

  it("fails at once on any other unavailable answer, naming its HTTP status", async () => {
    const { result, asked, warned } = await run({
      busy: 1,
      body: {
        _tag: "ServiceUnavailableError",
        message: "Storage is not ready",
        service: "storage",
      },
    });
    expect(result.stopReason).toBe("failed");
    expect(asked).toBe(1);
    expect(loggedDiagnostics(warned)).toEqual([
      { event: "opencode.run-failed", cause: "HTTP_503" },
    ]);
  });

  it.each([
    ["still activating", 99],
    ["ready only after it", 2],
  ])(
    "does not ask again once a pause passes the activation deadline (%s)",
    async (_name, busy) => {
      const clock = pausingClock(activationPauseMs);
      const started = await start({ busy }, clock);
      await clock.pause(1);
      // 첫 쉼이 끝나 다시 묻고, 그 답(활성화 중)이 시한 반 쉼 전에 와 둘째 쉼이 시한을 넘긴다.
      clock.advance(pluginActivationMs - activationPauseMs / 2);
      await clock.pause(2);
      clock.advance(activationPauseMs);
      const result = await folders.within(started.running, "PROVIDER_EXECUTE");
      expect(result).toMatchObject({ stopReason: "failed", error: notReady });
      expect(await started.asked()).toBe(2);
      expect(loggedDiagnostics(started.warned())).toEqual([
        { event: "opencode.run-failed", cause: "plugins_not_activated" },
      ]);
    }
  );

  it.each([
    ["is not answered", "hold"],
    ["answers with a body that never ends", "endless-503"],
  ] as const)(
    "ends at the activation deadline when asking again %s",
    async (_name, then) => {
      const clock = pausingClock(activationPauseMs);
      const notice = await notifying();
      const started = await start({ busy: 1, then, notify: notice.url }, clock);
      await clock.pause(1);
      clock.advance(activationPauseMs);
      await notice.arrived();
      clock.advance(pluginActivationMs);
      const result = await folders.within(started.running, "PROVIDER_EXECUTE");
      expect(result).toMatchObject({ stopReason: "failed", error: notReady });
      expect(await started.asked()).toBe(2);
      expect(loggedDiagnostics(started.warned())).toEqual([
        { event: "opencode.run-failed", cause: "plugins_not_activated" },
      ]);
    }
  );
});

const cutOff =
  "실행이 끝났다는 알림을 받기 전에 OpenCode와의 연결이 끊겼습니다. 다시 실행해 주세요.";
// OpenCode v2.4.0부터 모델 목록은 plugin 활성화를 기다리지 않고 그 순간의 목록(처음엔 비었거나 일부만 참)을 200으로 준다.
// adapter는 이벤트 흐름을 먼저 열고 한 번 물은 뒤, 목록이 바뀌었다는 알림(`plugin.updated`·`model.updated`)이 올 때마다 다시 묻는다.
// 시뮬레이터 `--catalog`는 활성화 전의 모델 요청에 `before`를, 뒤의 요청에 `after`를 차례로 답한다.
describe("the model list while OpenCode activates", () => {
  type Body = unknown;
  type Scene = {
    plugins?: number;
    before?: Body;
    after?: Body[];
    pluginBody?: Body;
    activating?: "plugin" | "model";
    quiet?: boolean;
    streamEnds?: boolean;
    told?: { on: "plugin" | "model"; notify: string };
    then?: {
      on: "plugin" | "model";
      answer: "hold" | "endless";
      notify: string;
    };
  };
  /** 활성화가 끝난 plugin 목록의 항목(OpenCode `Plugin.Info`: 필수 `source`·`features`·`state`). */
  const activePlugin = {
    id: "opencode.config.provider",
    source: { type: "builtin" },
    state: { status: "active" },
    features: { server: true },
  };
  const free = {
    id: "synthetic-free",
    providerID: "opencode",
    name: "Synthetic Free",
    cost: [{ input: 0, output: 0 }],
  };
  const paid = {
    id: "paid",
    providerID: "someone",
    name: "Paid",
    cost: [{ input: 1, output: 1 }],
  };
  const chosen = {
    id: "chosen",
    providerID: "someone",
    name: "Chosen",
    cost: [{ input: 1, output: 1 }],
  };
  const list = (...models: unknown[]) => ({ data: models });
  const noModels =
    "OpenCode에서 쓸 수 있는 모델을 찾지 못해 실행을 시작하지 않았습니다. 프로바이더 로그인과 OpenCode 설정을 확인해 주세요.";
  const missing = (model: string) =>
    `선택한 모델(${model})을 OpenCode에서 찾지 못해 실행을 시작하지 않았습니다. 조직의 모델 설정과 프로바이더 로그인을 확인해 주세요.`;
  const unreadable =
    "OpenCode가 보낸 응답을 읽을 수 없어 실행을 끝냈습니다. 다시 실행해 보고, 같은 일이 계속되면 OpenCode 판을 확인해 주세요.";

  async function connect(scene: Scene, clock?: Clock) {
    const root = await folders.within(
      folders.make("opencode-catalog-"),
      "OPENCODE_FOLDER"
    );
    const file = path.join(root, "catalog.json");
    await folders.step("OPENCODE_FIXTURE_WRITE", () =>
      writeFile(file, JSON.stringify(scene))
    );
    const provider = createOpenCodeProvider({
      dataDir: root,
      command: [
        process.execPath,
        path.resolve("test-fixtures/opencode-simulator.mjs"),
        "--catalog",
        file,
      ],
      ...(clock ? { clock } : {}),
    });
    return {
      root,
      provider,
      asked: async () =>
        (
          await folders.step("OPENCODE_FIXTURE_READ", () =>
            readFile(file + ".asked", "utf8")
          )
        )
          .split("\n")
          .filter(Boolean),
      chosen: async () =>
        JSON.parse(
          await folders.step("OPENCODE_FIXTURE_READ", () =>
            readFile(file + ".model", "utf8")
          )
        ) as unknown,
    };
  }
  async function start(
    scene: Scene,
    options: { model?: string; clock?: Clock; signal?: AbortSignal } = {}
  ) {
    const connection = await connect(scene, options.clock);
    const input = request();
    if (options.model) input.model = options.model;
    const running = connection.provider.adapter.execute(input, {
      signal: options.signal ?? new AbortController().signal,
      emit: async () => {},
    });
    return { ...connection, running };
  }
  const ended = (running: Acquiring<RunResult>) =>
    folders.within(running, "PROVIDER_EXECUTE");

  // 시계를 옮기지 않으므로 다시 묻기는 모두 알림이 부른 것이다.
  it("asks again on each notice and runs once the model list fills on the same server", async () => {
    const t = await start(
      { plugins: 2, before: list(), after: [list(), list(free)] },
      { clock: manualClock() }
    );
    expect(await ended(t.running)).toMatchObject({ stopReason: "completed" });
    expect(await t.asked()).toEqual([
      "GET plugin",
      "GET plugin",
      "GET plugin",
      "GET model",
      "GET model",
    ]);
    expect(await t.chosen()).toEqual({
      providerID: "opencode",
      id: "synthetic-free",
    });
  });

  it("asks once more just before the deadline when no notice comes", async () => {
    const clock = manualClock();
    const notice = await notifying();
    const t = await start(
      {
        plugins: 1,
        quiet: true,
        told: { on: "plugin", notify: notice.url },
        after: [list(free)],
      },
      { clock }
    );
    await notice.arrived();
    clock.advance(pluginActivationMs - lastAskLeadMs);
    expect(await ended(t.running)).toMatchObject({ stopReason: "completed" });
    expect(await t.asked()).toEqual(["GET plugin", "GET plugin", "GET model"]);
  });

  it("fails when the event stream ends while it waits for a notice", async () => {
    const t = await start(
      { plugins: 1, streamEnds: true, after: [list(free)] },
      { clock: manualClock() }
    );
    expect(await ended(t.running)).toMatchObject({
      stopReason: "failed",
      error: cutOff,
    });
    expect(await t.asked()).toEqual(["GET plugin"]);
  });

  it("chooses the default model from the list after activation, not from a partial one before it", async () => {
    const t = await start({
      plugins: 1,
      before: list(paid),
      after: [list(paid, free)],
    });
    expect(await ended(t.running)).toMatchObject({ stopReason: "completed" });
    expect(await t.chosen()).toEqual({
      providerID: "opencode",
      id: "synthetic-free",
    });
  });

  it("waits for the chosen model to appear in a partial list", async () => {
    const t = await start(
      { plugins: 0, after: [list(paid), list(paid, chosen)] },
      { model: "someone/chosen" }
    );
    expect(await ended(t.running)).toMatchObject({ stopReason: "completed" });
    expect(await t.chosen()).toEqual({ providerID: "someone", id: "chosen" });
    expect(await t.asked()).toEqual(["GET plugin", "GET model", "GET model"]);
  });

  it("lists the models and checks readiness only after the plugins activate", async () => {
    const scene = { plugins: 1, before: list(), after: [list(free)] };
    const listed = await connect(scene);
    expect(
      await folders.within(
        required(listed.provider, "listModels")(new AbortController().signal),
        "OPENCODE_LIST_MODELS"
      )
    ).toEqual([{ id: "opencode/synthetic-free", label: "Synthetic Free" }]);
    const checked = await connect(scene);
    expect(
      await folders.within(
        checked.provider.adapter.checkReadiness(new AbortController().signal),
        "OPENCODE_READINESS"
      )
    ).toEqual({ status: "ready", reason: null });
  });

  it.each([
    ["a model list whose data is not a list", { after: [{ data: {} }] }],
    [
      "a model without its provider",
      { after: [list({ id: "nameless", cost: [] })] },
    ],
    ["a model list that is not JSON", { after: [{ raw: "not json" }] }],
    ["a model list that is a bare JSON list", { after: [[free]] }],
    [
      "a plugin list whose data is not a list",
      { pluginBody: { data: "active" }, after: [list(free)] },
    ],
    // 목록의 항목이 하나라도 `Plugin.Info`의 모양이 아니면 활성화가 끝난 목록으로 세지 않는다.
    [
      "a plugin list with an item that is not an object",
      { pluginBody: list(null), after: [list(free)] },
    ],
    [
      "a plugin list with an empty item",
      { pluginBody: list({}), after: [list(free)] },
    ],
    [
      "a plugin list of names",
      { pluginBody: list("opencode.config.provider"), after: [list(free)] },
    ],
    [
      "a plugin list with one broken item among active ones",
      {
        pluginBody: list(activePlugin, { id: "broken" }),
        after: [list(free)],
      },
    ],
  ] as [string, Scene][])(
    "refuses %s with its own reason and does not ask again",
    async (_name, scene) => {
      const t = await start({ plugins: 0, ...scene });
      const result = await folders.within(t.running, "PROVIDER_EXECUTE");
      expect(result).toMatchObject({ stopReason: "failed", error: unreadable });
      expect(result.errorCode ?? null).toBeNull();
      expect(await t.asked()).toEqual(
        scene.pluginBody ? ["GET plugin"] : ["GET plugin", "GET model"]
      );
    }
  );

  it.each([
    ["a model list whose data is not a list", { after: [{ data: {} }] }],
    ["a model without its provider", { after: [list({ id: "nameless" })] }],
    [
      "a plugin list with an empty item",
      { pluginBody: list({}), after: [list(free)] },
    ],
    [
      "a plugin list with one broken item among active ones",
      {
        pluginBody: list(activePlugin, { source: { type: "builtin" } }),
        after: [list(free)],
      },
    ],
  ] as [string, Scene][])(
    "does not list or call ready %s",
    async (_name, body) => {
      const warn = ownedSpy(folders, () => vi.spyOn(console, "warn"));
      const scene = { plugins: 0, ...body };
      const listed = await connect(scene);
      expect(
        await modelRefusal(
          required(listed.provider, "listModels")(new AbortController().signal)
        )
      ).toMatchObject({ code: "unreadable_answer" });
      // 준비 확인의 결과는 실패 원인과 관계없이 `check_failed`라, 원인은 그 확인이 남기는 경고의 code로 본다(경고는 그대로 내보낸다).
      warn.mockClear();
      const checked = await connect(scene);
      expect(
        await folders.within(
          checked.provider.adapter.checkReadiness(new AbortController().signal),
          "OPENCODE_READINESS"
        )
      ).toEqual({ status: "not_ready", reason: "check_failed" });
      expect(loggedDiagnostics(warn.mock.calls)).toEqual([
        {
          event: "provider.readiness-check-failed",
          fields: { connectionId: "opencode" },
          cause: "unreadable_answer",
        },
      ]);
    }
  );

  it.each([
    [
      "the plugins never finish activating",
      { plugins: 99, after: [list(free)] },
      undefined,
      notReady,
    ],
    [
      "the list stays empty",
      { plugins: 0, after: [list()] },
      undefined,
      noModels,
    ],
    [
      "the list stays empty for a chosen model",
      { plugins: 0, after: [list()] },
      "someone/chosen",
      noModels,
    ],
    [
      "the chosen model never appears",
      { plugins: 0, after: [list(paid)] },
      "someone/chosen",
      missing("someone/chosen"),
    ],
  ] as [string, Scene, string | undefined, string][])(
    "ends at the activation deadline when %s",
    async (_name, scene, model, reason) => {
      const clock = pausingClock(pluginActivationMs);
      const t = await start(
        { ...scene, quiet: true },
        { clock, ...(model ? { model } : {}) }
      );
      await clock.pause(1);
      clock.advance(pluginActivationMs);
      const result = await ended(t.running);
      expect(result).toMatchObject({ stopReason: "failed", error: reason });
      expect(result.errorCode ?? null).toBeNull();
    }
  );

  it.each([
    ["the plugin list", "no answer", "plugin", "hold", 1, notReady],
    [
      "the plugin list",
      "a body that never ends",
      "plugin",
      "endless",
      1,
      notReady,
    ],
    ["the model list", "no answer", "model", "hold", 0, noModels],
    [
      "the model list",
      "a body that never ends",
      "model",
      "endless",
      0,
      noModels,
    ],
  ] as const)(
    "ends at the activation deadline when asking %s again gets %s",
    async (_name, _gets, on, answer, plugins, reason) => {
      const clock = manualClock();
      const notice = await notifying();
      const t = await start(
        {
          plugins,
          after: [list(), list()],
          then: { on, answer, notify: notice.url },
        },
        { clock }
      );
      await notice.arrived();
      clock.advance(pluginActivationMs);
      expect(await ended(t.running)).toMatchObject({
        stopReason: "failed",
        error: reason,
      });
    }
  );

  // "준비 중"(503) 답 뒤에 다시 물은 요청은 답 본문을 다 읽을 때까지 요청 상한이 아니라 활성화 시한에 묶인다.
  // 시한과 요청 상한이 같은 길이라, 503 쉼 뒤에 건 요청 상한보다 시한이 먼저 온다.
  it.each([
    ["the plugin list", "plugin"],
    ["the model list", "model"],
  ] as const)(
    "ends at the activation deadline when %s says the plugins are activating and asking again gets a body that never ends",
    async (_name, on) => {
      const clock = pausingClock(activationPauseMs);
      const notice = await notifying();
      const t = await start(
        {
          plugins: 0,
          activating: on,
          after: [list(free)],
          then: { on, answer: "endless", notify: notice.url },
        },
        { clock }
      );
      await clock.pause(1);
      clock.advance(activationPauseMs);
      await notice.arrived();
      clock.advance(pluginActivationMs);
      const result = await ended(t.running);
      expect(result).toMatchObject({ stopReason: "failed", error: notReady });
      expect(result.errorCode ?? null).toBeNull();
    }
  );

  // 실행이 시작된 뒤(진행 알림) 시계에 남는 타이머는 서버의 활성화 시한 하나뿐이다. 이벤트 흐름은 상한이 없다.
  it("leaves no timer of a finished request on the clock while the run goes on", async () => {
    const clock = manualClock();
    const t = await connect({ plugins: 0, after: [list(free)] }, clock);
    const input = request();
    input.wakeReasons = saying("실행 유지 연습")(
      input.access,
      input.identity
    ).wakeReasons;
    const began = folders.signal();
    const controller = new AbortController();
    const running = t.provider.adapter.execute(input, {
      signal: controller.signal,
      emit: async (activity) => {
        if (
          isDeepStrictEqual(activity, {
            type: "progress",
            text: "프로바이더가 작업을 시작했습니다.",
          })
        )
          began.fire();
      },
    });
    await folders.wait(began.arrived, "OPENCODE_RUN_BEGAN", {
      unless: running,
    });
    // 진행 알림은 이벤트 흐름으로 오고, 본 실행 요청의 끝(그 요청 타이머 지우기)은 다른 연결이라 둘의 차례는 정해져 있지 않다.
    // 활성화 시한 하나만 남을 때를 기다린다: 끝난 요청의 타이머가 새면 남아 이 기다림이 단계 상한에 실패한다.
    await folders.wait(
      folders.observe(
        clock.whenOnlyScheduled(pluginActivationMs),
        "only the activation deadline timer"
      ),
      "OPENCODE_TIMER_SCHEDULED",
      { unless: running }
    );
    expect(clock.scheduled()).toEqual([pluginActivationMs]);
    controller.abort();
    expect(await ended(running)).toMatchObject({ stopReason: "cancelled" });
  });

  // 앞 단계(연결의 로그인을 조직 서버로 옮기기)가 길어 활성화 시한이 첫 확인 전에 지나도, 첫 확인은 한 번 하고 준비됐으면 돈다.
  // 조직 서버가 로그인 넣기 요청을 붙잡아 둔 동안 시계를 옮긴다. 그 요청은 요청 상한에 끊기고 로그인 옮기기는 건너뛴다(최선의 단계).
  it("checks once more after the deadline passed before the first check, and runs when it is ready", async () => {
    const clock = manualClock();
    const t = await connect({ plugins: 0, after: [list(free)] }, clock);
    const input = request();
    const connection = path.join(t.root, "providers", "opencode");
    const organization = path.join(
      connection,
      "organizations",
      input.identity.organizationId,
      "data"
    );
    const p = fixturePoints.scene();
    await folders.step("OPENCODE_FIXTURE_WRITE", async () => {
      await mkdir(path.join(connection, "data"), { recursive: true });
      await writeFile(
        path.join(connection, "data", "synthetic-credentials.json"),
        JSON.stringify([
          {
            id: "cred_synthetic",
            integrationID: "opencode-go",
            label: "Go",
            active: true,
            value: { type: "key", key: "synthetic-key" },
          },
        ])
      );
      await mkdir(organization, { recursive: true });
      await writeFile(
        path.join(organization, "fixture-points.json"),
        JSON.stringify(p.address)
      );
    });
    // 시뮬레이터는 이 지점에서 로그인 저장을 붙잡는다. 본문이 풀지 못해도 장면을 비울 때 서버가 놓는다.
    const running = t.provider.adapter.execute(input, {
      signal: new AbortController().signal,
      emit: async () => {},
    });
    await p.reached("opencode:credential", "OPENCODE_HOLD_REACHED", {
      endsWith: running,
    });
    clock.advance(requestTimeoutMs);
    p.release("credential");
    expect(await ended(running)).toMatchObject({ stopReason: "completed" });
    expect(await t.asked()).toEqual(["GET plugin", "GET model"]);
  });

  it("stops waiting for a notice when cancelled", async () => {
    const notice = await notifying();
    const controller = new AbortController();
    const t = await start(
      {
        plugins: 0,
        told: { on: "model", notify: notice.url },
        after: [list()],
      },
      { clock: manualClock(), signal: controller.signal }
    );
    await notice.arrived();
    controller.abort();
    expect(await ended(t.running)).toMatchObject({
      stopReason: "cancelled",
      error: null,
    });
  });

  it("stops waiting when cancelled while asking again", async () => {
    const clock = manualClock();
    const notice = await notifying();
    const controller = new AbortController();
    const t = await start(
      {
        plugins: 0,
        after: [list(), list()],
        then: { on: "model", answer: "hold", notify: notice.url },
      },
      { clock, signal: controller.signal }
    );
    await notice.arrived();
    controller.abort();
    expect(await ended(t.running)).toMatchObject({
      stopReason: "cancelled",
      error: null,
    });
  });
});

describe("endings and answers the run cannot read", () => {
  async function run(
    args: string[],
    { previousSession, clock }: { previousSession?: string; clock?: Clock } = {}
  ) {
    const root = await folders.within(
      folders.make("opencode-ending-"),
      "OPENCODE_FOLDER"
    );
    const input = request();
    if (previousSession) input.previousSession = { id: previousSession };
    return await folders.within(
      createOpenCodeProvider({
        dataDir: root,
        command: [
          process.execPath,
          path.resolve("test-fixtures/opencode-simulator.mjs"),
          ...args,
        ],
        ...(clock ? { clock } : {}),
      }).adapter.execute(input, {
        signal: new AbortController().signal,
        emit: async () => {},
      }),
      "PROVIDER_EXECUTE"
    );
  }

  it.each([
    ["the event stream ends", "--stream-ends"],
    ["the server ends", "--exit-after-prompt"],
  ])(
    "names the lost ending when %s before the run ends",
    async (_name, option) => {
      const result = await run([option]);
      expect(result).toMatchObject({ stopReason: "failed", error: cutOff });
      expect(result.errorCode ?? null).toBeNull();
    }
  );

  const unreadable =
    "OpenCode가 보낸 응답을 읽을 수 없어 실행을 끝냈습니다. 다시 실행해 보고, 같은 일이 계속되면 OpenCode 판을 확인해 주세요.";

  it.each([
    ["is not an object", "not-an-object"],
    ["is another session", "another-session"],
  ])("refuses a previous session whose answer %s", async (_name, id) => {
    expect(await run([], { previousSession: id })).toMatchObject({
      stopReason: "failed",
      error: unreadable,
    });
  });

  // 세션 답은 만들기·이전 세션 조회·실행 뒤 다시 읽기가 같은 판독을 쓴다: 객체이고 id가 글자이며, 조회한 세션이면 그 id다.
  // 실행 뒤 다시 읽은 답이 그 세션이 아니면 다른 세션의 누계로 사용량을 세지 않는다.
  const shapes = [
    ["without its data", "no-data"],
    ["whose data is null", "null"],
    ["whose data is a list", "list"],
    ["whose session has no id", "no-id"],
  ];
  it.each([...shapes, ["that is another session", "another"]])(
    "refuses the session read again after the run %s, without its usage",
    async (_name, kind) => {
      expect(await run(["--reread-answer", kind])).toMatchObject({
        stopReason: "failed",
        error: unreadable,
        usage: null,
      });
    }
  );

  it.each(shapes)("refuses a new session answer %s", async (_name, kind) => {
    expect(await run(["--session-answer", kind])).toMatchObject({
      stopReason: "failed",
      error: unreadable,
    });
  });

  it("names the HTTP status when the server fails a request", async () => {
    expect(await run([], { previousSession: "server-error" })).toMatchObject({
      stopReason: "failed",
      error:
        "OpenCode 서버가 요청을 처리하지 못했습니다(HTTP 500). 다시 실행해 보고, 같은 일이 계속되면 OpenCode 설치를 확인해 주세요.",
    });
  });

  const fixIt =
    "다시 실행해 보고, 같은 일이 계속되면 OpenCode 설치를 확인해 주세요.";

  it("names a server that ends before it starts", async () => {
    const result = await run(["--exit-before-ready"]);
    expect(result).toMatchObject({
      stopReason: "failed",
      error:
        "OpenCode 서버를 시작하지 못했습니다. OpenCode 설치와 설정을 확인한 뒤 다시 실행해 주세요.",
    });
    expect(result.errorCode ?? null).toBeNull();
  });

  it.each([
    ["before it answers", "before"],
    ["in the middle of its answer", "middle"],
  ])("names the connection lost %s", async (_name, when) => {
    expect(await run(["--drop-session", when])).toMatchObject({
      stopReason: "failed",
      error: `OpenCode 서버에 요청하는 중 연결이 끊겼습니다. ${fixIt}`,
    });
  });

  // 요청 상한은 주입한 시계로 잰다. 요청이 시뮬레이터에 닿은 것(알림)을 본 뒤에만 시계를 옮긴다.
  it("names a request the server does not answer in time", async () => {
    const clock = manualClock();
    const notice = await notifying();
    const running = awaitedLater(
      run(["--hold-session", notice.url], { clock })
    );
    await notice.arrived();
    clock.advance(requestTimeoutMs);
    expect(await running).toMatchObject({
      stopReason: "failed",
      error: `OpenCode 서버가 제한 시간 안에 답하지 않아 실행을 끝냈습니다. ${fixIt}`,
    });
  });
});

describe("cancelling a run", () => {
  it("closes the connection and leaves the cause when the interrupt request fails", async () => {
    // 경고는 그대로 내보내고 기록만 한다. 엿보기는 이 시험의 첫 획득(폴더)보다 먼저 맡긴다.
    const warn = ownedSpy(folders, () => vi.spyOn(console, "warn"));
    const root = await folders.within(
      folders.make("opencode-interrupt-"),
      "OPENCODE_FOLDER"
    );
    const input = request();
    input.wakeReasons = saying("실행 유지 연습")(
      input.access,
      input.identity
    ).wakeReasons;
    const began = folders.signal();
    const controller = new AbortController();
    const running = createOpenCodeProvider({
      dataDir: root,
      command: [
        process.execPath,
        path.resolve("test-fixtures/opencode-simulator.mjs"),
        "--refuse-interrupt",
      ],
    }).adapter.execute(input, {
      signal: controller.signal,
      emit: async (activity) => {
        if (
          isDeepStrictEqual(activity, {
            type: "progress",
            text: "프로바이더가 작업을 시작했습니다.",
          })
        )
          began.fire();
      },
    });
    await folders.wait(began.arrived, "OPENCODE_RUN_BEGAN", {
      unless: running,
    });
    controller.abort();
    expect(await folders.within(running, "PROVIDER_EXECUTE")).toMatchObject({
      stopReason: "cancelled",
    });
    expect(loggedDiagnostics(warn.mock.calls)).toEqual([
      { event: "opencode.interrupt-failed", cause: "HTTP_500" },
    ]);
  });
});

it("ends without the event that is never handled, and keeps the run's folder and record for the next start", async () => {
  const spied = (["warn", "error"] as const).map((level) =>
    ownedSpy(folders, () => vi.spyOn(console, level)).mockImplementation(
      () => {}
    )
  );
  const root = await folders.within(
    folders.make("opencode-stuck-"),
    "OPENCODE_FOLDER"
  );
  const input = request();
  input.wakeReasons = saying("실행 유지 연습")(
    input.access,
    input.identity
  ).wakeReasons;
  const began = folders.signal();
  const stuck = folders.gate();
  const controller = new AbortController();
  const running = createOpenCodeProvider({
    dataDir: root,
    command: [
      process.execPath,
      path.resolve("test-fixtures/opencode-simulator.mjs"),
    ],
  }).adapter.execute(input, {
    signal: controller.signal,
    emit: async () => {
      began.fire();
      await stuck.wait(neverAborted);
    },
  });
  await folders.wait(began.arrived, "OPENCODE_RUN_BEGAN", { unless: running });
  controller.abort();
  expect(await folders.within(running, "PROVIDER_EXECUTE")).toMatchObject({
    stopReason: "cancelled",
  });
  const records = await folders.step("OPENCODE_FIXTURE_READ", () =>
    readdir(path.join(root, "providers", "opencode", "processes"))
  );
  const runs = records.filter((name) => name.endsWith(".json"));
  expect(runs).toHaveLength(1);
  const { folders: used } = JSON.parse(
    await folders.step("OPENCODE_FIXTURE_READ", () =>
      readFile(
        path.join(root, "providers", "opencode", "processes", runs[0]!),
        "utf8"
      )
    )
  ) as { folders: string[] };
  expect(records.filter((name) => name.endsWith(".folder"))).toEqual(
    used.map((record) => `${record}.folder`)
  );
  expect(used).toHaveLength(1);
  const { path: kept } = JSON.parse(
    await folders.step("OPENCODE_FIXTURE_READ", () =>
      readFile(
        path.join(
          root,
          "providers",
          "opencode",
          "processes",
          `${used[0]!}.folder`
        ),
        "utf8"
      )
    )
  ) as { path: string };
  expect(entryState(kept)).toBe("present");
  expect(
    loggedDiagnostics(spied.flatMap((spy) => spy.mock.calls)).map(
      ({ event, cause }) => ({ event, cause })
    )
  ).toEqual([
    { event: "provider.attempt-folder-retained", cause: undefined },
    { event: "provider.frames-unhandled", cause: "FRAMES_NOT_HANDLED" },
  ]);
});

// 시뮬레이터는 경로마다 이 연결이 쓰는 메서드만 받고 다른 메서드는 405로 거절한다.
// 그래서 제품이 엉뚱한 메서드로 물으면 정상 답 대신 실패를 받아 시험이 드러낸다.
describe("the OpenCode simulator's request contract", () => {
  const password = "synthetic-password";
  const addressLine = /^\{"url":/;
  async function simulator(args: string[] = []) {
    const root = await folders.within(
      folders.make("opencode-contract-"),
      "OPENCODE_FOLDER"
    );
    const child = folders.ownChild(() =>
      spawn(
        process.execPath,
        [path.resolve("test-fixtures/opencode-simulator.mjs"), ...args],
        {
          env: {
            ...process.env,
            OPENCODE_SERVER_PASSWORD: password,
            XDG_DATA_HOME: root,
          },
          stdio: ["pipe", "pipe", "inherit"],
        }
      )
    );
    const lines = new OutputLines(child);
    const line = await folders
      .wait(
        folders.observe(lines, "line", { until: lineMatching(addressLine) }),
        "OPENCODE_SIMULATOR_ADDRESS",
        { unless: folders.observe(lines, "end") }
      )
      .then(
        ([line]) => line,
        (failure: unknown) => {
          if (
            failure instanceof TestResourceFailure &&
            failure.detail.code === "ENDED_BEFORE_ARRIVAL"
          )
            throw new ReadyLineFailure(
              { code: "EXITED", shown: String(addressLine) },
              { cause: failure }
            );
          throw failure;
        }
      )
      .finally(() => {
        lines.close();
      });
    const printed = orIfUnreadable(
      () => JSON.parse(line) as unknown,
      undefined
    );
    const url =
      typeof printed === "object" && printed !== null && "url" in printed
        ? printed.url
        : undefined;
    if (
      typeof url !== "string" ||
      orIfUnreadable(() => new URL(url).protocol, undefined) !== "http:"
    )
      throw new Error(
        `the simulator printed an address line without an http address: ${line}`
      );
    return (method: string, route: string) =>
      folders.step(
        "OPENCODE_SIMULATOR_REQUEST",
        async (signal) => {
          const response = await fetch(url + route, {
            method,
            headers: {
              authorization:
                "Basic " +
                Buffer.from("opencode:" + password).toString("base64"),
            },
            signal,
          });
          await response.body?.cancel();
          return response.status;
        },
        { cancel: { endMs: stageTierMs.step } }
      );
  }

  const wrong = [
    ["POST", "/api/plugin"],
    ["POST", "/api/model"],
    ["POST", "/api/event"],
    ["DELETE", "/api/credential"],
    ["GET", "/api/session"],
    ["POST", "/api/session/ses_x"],
    ["GET", "/api/session/ses_x/model"],
    ["GET", "/api/session/ses_x/prompt"],
    ["GET", "/api/session/ses_x/interrupt"],
    ["POST", "/api/experimental/session/ses_x/instructions/entries/babojubot"],
  ];
  const asked = [...wrong, ["GET", "/api/plugin"]];

  it("refuses each route asked with a method the connection does not use", async () => {
    const ask = await simulator();
    // 마지막의 맞는 메서드는 받으므로 모든 요청을 거절하는 가짜가 아님을 함께 본다.
    const statuses: [string, number][] = [];
    for (const [method, route] of asked)
      statuses.push([`${method} ${route}`, await ask(method!, route!)]);
    expect(statuses).toEqual([
      ...wrong.map(([method, route]): [string, number] => [
        `${method} ${route}`,
        405,
      ]),
      ["GET /api/plugin", 200],
    ]);
  });

  it("fails at the end of the simulator's output when it ends without its address", async () => {
    await expect(simulator(["--exit-before-ready"])).rejects.toEqual(
      failureOf(ReadyLineFailure, {
        detail: { code: "EXITED", shown: '/^\\{"url":/' },
      })
    );
  });
});
