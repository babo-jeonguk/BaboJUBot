import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createCodexProvider as unownedCodexProvider,
  type CodexOptions,
} from "./codex.ts";
import type { Clock } from "@babojubot/process";
import { manualClock } from "@babojubot/process/test-support";
import {
  required,
  request,
  runnerMs,
  codexCallLimits,
} from "./test-support.ts";
import { testFolders } from "@babojubot/process/testing";
import {
  attemptEach,
  combinedFailure,
  hasErrorCode,
  orIfMissing,
} from "@babojubot/contracts";
import {
  acquireLifelines,
  type LifelineWatch,
} from "@babojubot/process/lifelines";
import {
  awaitedLater,
  folderMakeMs,
  killUnlessGone,
  listenerListenMs,
  type Acquiring,
} from "@babojubot/process/test-cleanup";
import { outerMarginMs, reportedPid } from "@babojubot/process/test-support";
import { providerOwnership, type CallLimits } from "./test-folders.ts";
const folders = testFolders();
/** 이 파일의 프로바이더 연결·실행 시도·트리를 같은 소유자에 맡기는 입구. */
const providers = providerOwnership(folders);
// 이 파일이 만드는 프로바이더 연결은 모두 정리가 실행을 맡는다(시험 표에 담아 넘긴 factory도 같다).
const createCodexProvider = providers.owning(
  unownedCodexProvider,
  codexCallLimits
);
it(
  "initializes an app-server, runs a turn, and keeps unreported usage null",
  async () => {
    const dataDir = await folders.within(
      folders.make("codex-test-"),
      folderMakeMs,
      "the test folder was not made"
    );
    const provider = createCodexProvider({
      dataDir,
      command: [
        process.execPath,
        path.resolve("test-fixtures/replay.mjs"),
        path.resolve("test-fixtures/codex-finish.synthetic.json"),
      ],
    });
    const result = await folders.within(
      provider.adapter.execute(request(), {
        signal: new AbortController().signal,
        emit: async () => {},
      }),
      codexCallLimits.execute,
      "the run did not end"
    );
    expect(result.stopReason).toBe("completed");
    expect(result.nextSession?.id).toBe("thread-one");
    expect(result.usage).toEqual({
      inputTokens: 9,
      outputTokens: 5,
      cacheReadTokens: 3,
      cacheWriteTokens: null,
      costUsd: null,
    });
  },
  runnerMs([folderMakeMs, codexCallLimits.execute])
);
it(
  "accepts steering only after the expected turn acknowledgment",
  async () => {
    const dataDir = await folders.within(
      folders.make("codex-steer-"),
      folderMakeMs,
      "the steer folder was not made"
    );
    const provider = createCodexProvider({
      dataDir,
      command: [
        process.execPath,
        path.resolve("test-fixtures/replay.mjs"),
        path.resolve("test-fixtures/codex-steer.synthetic.json"),
      ],
    });
    const input = request();
    const message = {
      runId: input.identity.runId,
      messageId: crypto.randomUUID(),
      conversationId: crypto.randomUUID(),
      body: "추가 검증",
    };
    expect(provider.adapter.capabilities.steer).toBe(true);
    const result = await folders.within(
      provider.adapter.execute(input, {
        signal: new AbortController().signal,
        emit: async () => {
          expect(
            await folders.within(
              required(provider.adapter, "steer")(message),
              codexCallLimits.steer,
              "the steer did not end"
            )
          ).toBe("accepted");
        },
      }),
      codexCallLimits.execute,
      "the run did not end"
    );
    expect(result.stopReason).toBe("completed");
    expect(
      await folders.within(
        required(provider.adapter, "steer")(message),
        codexCallLimits.steer,
        "the steer did not end"
      )
    ).toBe("rejected");
  },
  runnerMs([
    folderMakeMs,
    codexCallLimits.execute,
    codexCallLimits.steer,
    codexCallLimits.steer,
  ])
);
it(
  "resumes the requested thread and reports only this attempt usage",
  async () => {
    const dataDir = await folders.within(
      folders.make("codex-resume-"),
      folderMakeMs,
      "the resume folder was not made"
    );
    const provider = createCodexProvider({
      dataDir,
      command: [
        process.execPath,
        path.resolve("test-fixtures/replay.mjs"),
        path.resolve("test-fixtures/codex-resume.synthetic.json"),
      ],
    });
    const input = request();
    input.previousSession = {
      id: "thread-one",
      tokens: { inputTokens: 8, outputTokens: 1, cachedInputTokens: 2 },
    };
    const result = await folders.within(
      provider.adapter.execute(input, {
        signal: new AbortController().signal,
        emit: async () => {},
      }),
      codexCallLimits.execute,
      "the run did not end"
    );
    expect(result.stopReason).toBe("completed");
    expect(result.usage).toEqual({
      inputTokens: 3,
      outputTokens: 4,
      cacheReadTokens: 1,
      cacheWriteTokens: null,
      costUsd: null,
    });
  },
  runnerMs([folderMakeMs, codexCallLimits.execute])
);
it(
  "checks version and product login without starting a model turn",
  async () => {
    const dataDir = await folders.within(
      folders.make("codex-readiness-"),
      folderMakeMs,
      "the readiness folder was not made"
    );
    const provider = createCodexProvider({
      dataDir,
      command: [
        process.execPath,
        path.resolve("test-fixtures/replay.mjs"),
        path.resolve("test-fixtures/codex-finish.synthetic.json"),
      ],
    });
    expect(
      await folders.within(
        provider.adapter.checkReadiness(new AbortController().signal),
        codexCallLimits.checkReadiness,
        "the readiness check did not end"
      )
    ).toEqual({ status: "unknown", reason: "credentials_unverified" });
  },
  runnerMs([folderMakeMs, codexCallLimits.checkReadiness])
);
it(
  "runs the exec alternative with steering explicitly unsupported",
  async () => {
    const dataDir = await folders.within(
      folders.make("codex-exec-"),
      folderMakeMs,
      "the exec folder was not made"
    );
    const provider = createCodexProvider({
      dataDir,
      mode: "exec",
      command: [
        process.execPath,
        path.resolve("test-fixtures/replay.mjs"),
        path.resolve("test-fixtures/codex-exec.synthetic.json"),
      ],
    });
    expect(provider.adapter.capabilities.steer).toBe(false);
    expect(provider.adapter.steer).toBeUndefined();
    const result = await folders.within(
      provider.adapter.execute(request(), {
        signal: new AbortController().signal,
        emit: async () => {},
      }),
      codexCallLimits.execute,
      "the run did not end"
    );
    expect(result.stopReason).toBe("completed");
    expect(result.nextSession?.id).toBe("exec-thread");
    expect(result.usage).toEqual({
      inputTokens: 9,
      outputTokens: 5,
      cacheReadTokens: 3,
      cacheWriteTokens: null,
      costUsd: null,
    });
  },
  runnerMs([folderMakeMs, codexCallLimits.execute])
);
it(
  "reads the app-server model catalog without starting a model turn",
  async () => {
    const root = await folders.within(
      folders.make("codex-catalog-"),
      folderMakeMs,
      "the catalog folder was not made"
    );
    const fixture = path.join(root, "catalog.json");
    await writeFile(
      fixture,
      JSON.stringify({
        version: "codex-cli 9.9.9",
        steps: [
          { input: { id: 1, method: "initialize" } },
          { frame: { id: 1, result: {} } },
          { input: { method: "initialized" } },
          { input: { id: 2, method: "model/list" } },
          {
            frame: {
              id: 2,
              result: {
                data: [
                  {
                    id: "model-one",
                    model: "model-one",
                    displayName: "Model One",
                  },
                ],
                nextCursor: null,
              },
            },
          },
          { exit: 0 },
        ],
      })
    );
    const provider = createCodexProvider({
      dataDir: root,
      command: [
        process.execPath,
        path.resolve("test-fixtures/replay.mjs"),
        fixture,
      ],
    });
    expect(
      await folders.within(
        required(provider, "listModels")(new AbortController().signal),
        codexCallLimits.listModels,
        "the model list did not end"
      )
    ).toEqual([{ id: "model-one", label: "Model One" }]);
  },
  runnerMs([folderMakeMs, codexCallLimits.listModels])
);

type Saved = Record<string, number | string | null>;
describe("usage numbers outside the contract (#140)", () => {
  /** The synthetic exchange with Codex's cumulative totals replaced, run on the saved session `thread-one`. */
  async function run(
    mode: "app-server" | "exec",
    totals: Record<string, unknown>,
    saved: Saved
  ) {
    const root = await folders.within(
      folders.make("codex-usage-"),
      folderMakeMs,
      "the usage folder was not made"
    );
    const source = path.resolve(
      mode === "exec"
        ? "test-fixtures/codex-exec.synthetic.json"
        : "test-fixtures/codex-resume.synthetic.json"
    );
    const fixture = JSON.parse(await readFile(source, "utf8"));
    for (const step of fixture.steps) {
      if (step.frame?.method === "thread/tokenUsage/updated")
        step.frame.params.tokenUsage.total = totals;
      if (step.frame?.type === "turn.completed") step.frame.usage = totals;
    }
    const file = path.join(root, "fixture.json");
    await writeFile(file, JSON.stringify(fixture));
    const input = request();
    input.previousSession = { id: "thread-one", tokens: saved };
    return folders.within(
      createCodexProvider({
        dataDir: root,
        mode,
        command: [
          process.execPath,
          path.resolve("test-fixtures/replay.mjs"),
          file,
        ],
      }).adapter.execute(input, {
        signal: new AbortController().signal,
        emit: async () => {},
      }),
      codexCallLimits.execute,
      "the run did not end"
    );
  }
  const warnings = () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    return {
      lines: () => warn.mock.calls.map((call) => call.join(" ")),
      [Symbol.dispose]: () => warn.mockRestore(),
    };
  };

  it(
    "does not take a decreased total as zero and keeps a cache larger than the input",
    async () => {
      using warn = warnings();
      const result = await run(
        "app-server",
        { inputTokens: 100, outputTokens: 90, cachedInputTokens: 120 },
        { outputTokens: 100 }
      );
      expect(result.stopReason).toBe("completed");
      expect(result.nextSession?.id).toBe("thread-one");
      expect(result.usage).toEqual({
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: 120,
        cacheWriteTokens: null,
        costUsd: null,
      });
      expect(warn.lines()).toEqual([
        expect.stringMatching(/inputTokens.*negative_result/),
        expect.stringMatching(/outputTokens.*negative_result/),
      ]);
    },
    runnerMs([folderMakeMs, codexCallLimits.execute])
  );

  it(
    "leaves a bad cache and the input that needs it unreported, and the next run does not read the bad total as unreported",
    async () => {
      using warn = warnings();
      const first = await run(
        "app-server",
        { inputTokens: 10, outputTokens: 4, cachedInputTokens: 1.5 },
        {}
      );
      expect(first.stopReason).toBe("completed");
      expect(first.usage).toEqual({
        inputTokens: null,
        outputTokens: 4,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        costUsd: null,
      });
      expect(warn.lines()).toEqual([
        expect.stringMatching(/inputTokens.*invalid_operand/),
        expect.stringMatching(/cacheReadTokens.*invalid_value/),
      ]);
      const second = await run(
        "app-server",
        { inputTokens: 20, outputTokens: 9, cachedInputTokens: 6 },
        first.nextSession!.tokens as Saved
      );
      expect(second.usage).toEqual({
        inputTokens: null,
        outputTokens: 5,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        costUsd: null,
      });
    },
    runnerMs([
      folderMakeMs,
      codexCallLimits.execute,
      folderMakeMs,
      codexCallLimits.execute,
    ])
  );

  it(
    "keeps reading an unreported baseline as zero, and a total as unreported when it was not reported",
    async () => {
      const result = await run(
        "app-server",
        { inputTokens: 12, outputTokens: 5 },
        { inputTokens: 2, outputTokens: null }
      );
      expect(result.usage).toEqual({
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        costUsd: null,
      });
    },
    runnerMs([folderMakeMs, codexCallLimits.execute])
  );

  it(
    "applies the same rules to the exec alternative",
    async () => {
      using _ = warnings();
      const result = await run(
        "exec",
        {
          input_tokens: 100,
          cached_input_tokens: 120,
          output_tokens: Number.MAX_SAFE_INTEGER + 1,
          cache_write_input_tokens: 3,
        },
        { input_tokens: 0, cache_write_input_tokens: 5 }
      );
      expect(result.stopReason).toBe("completed");
      expect(result.nextSession?.id).toBe("exec-thread");
      expect(result.usage).toEqual({
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: 120,
        cacheWriteTokens: null,
        costUsd: null,
      });
    },
    runnerMs([folderMakeMs, codexCallLimits.execute])
  );

  /** The resumed exchange that reports a total and then stops before the turn completes. */
  async function unfinished(
    ending: "cancel" | "exit",
    totals: Record<string, unknown>
  ) {
    const root = await folders.within(
      folders.make("codex-usage-"),
      folderMakeMs,
      "the usage folder was not made"
    );
    const fixture = JSON.parse(
      await readFile(
        path.resolve("test-fixtures/codex-resume.synthetic.json"),
        "utf8"
      )
    );
    const steps: Record<string, any>[] = fixture.steps;
    const usage = steps.find(
      (step) => step.frame?.method === "thread/tokenUsage/updated"
    )!;
    usage.frame.params.tokenUsage.total = totals;
    const started = steps.findIndex((step) => step.frame?.id === 3);
    const rest = steps.filter(
      (step) => step !== usage && step.frame?.method !== "turn/completed"
    );
    rest.splice(rest.indexOf(steps[started]!), 0, usage);
    // Cancel: the run is cancelled once it reports that work began (after the total). Exit: the program ends without a result.
    fixture.steps = rest.filter(
      (step) => ending === "exit" || step.exit === undefined
    );
    if (ending === "exit") fixture.steps.push({ exit: 1 });
    const file = path.join(root, "fixture.json");
    await writeFile(file, JSON.stringify(fixture));
    const input = request();
    input.previousSession = { id: "thread-one", tokens: { inputTokens: 2 } };
    const controller = new AbortController();
    return folders.within(
      createCodexProvider({
        dataDir: root,
        command: [
          process.execPath,
          path.resolve("test-fixtures/replay.mjs"),
          file,
        ],
      }).adapter.execute(input, {
        signal: controller.signal,
        emit: async () => {
          if (ending === "cancel") controller.abort();
        },
      }),
      codexCallLimits.execute,
      "the run did not end"
    );
  }

  it(
    "keeps the total already reported when the run is cancelled before the turn completes",
    async () => {
      using _ = warnings();
      const result = await unfinished("cancel", {
        inputTokens: 12,
        outputTokens: 5,
        cachedInputTokens: 0.5,
      });
      expect(result.stopReason).toBe("cancelled");
      expect(result.usage).toEqual({
        inputTokens: null,
        outputTokens: 5,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        costUsd: null,
      });
    },
    runnerMs([folderMakeMs, codexCallLimits.execute])
  );

  it(
    "keeps the total already reported when the program ends without completing the turn",
    async () => {
      const result = await unfinished("exit", {
        inputTokens: 12,
        outputTokens: 5,
        cachedInputTokens: 3,
      });
      expect(result.stopReason).toBe("failed");
      expect(result.usage).toEqual({
        inputTokens: 7,
        outputTokens: 5,
        cacheReadTokens: 3,
        cacheWriteTokens: null,
        costUsd: null,
      });
    },
    runnerMs([folderMakeMs, codexCallLimits.execute])
  );
});

describe("one app-server connection per call (#145)", () => {
  // 가짜 app-server는 연결을 쥐고 돈다. 정리가 끄지 못한 프로그램은 연결이 열려 있음을 본 직후에만 그 번호로 끈다. 끝난 번호는 다른
  // 프로그램에 다시 쓰일 수 있다.
  /** 이 파일 수명의 소유자: 자손이 쥐는 연결의 서버(lifelines). 시험마다의 정리 뒤에도 살아 있어야 해 파일 끝에 닫는다. */
  const suite = testFolders(afterAll);
  let lifelines: LifelineWatch;
  beforeAll(async () => {
    lifelines = await acquireLifelines(suite);
  }, listenerListenMs + outerMarginMs);
  let setups = 0;
  /** 정리가 끝나는 중인 프로그램의 연결 닫힘을 기다리는 시간. 그 뒤 끈 프로그램의 닫힘은 정리 단계의 남은 기한 안에서 기다린다. */
  const endingMs = 3_000;
  type Step = {
    /** Answer only once the test calls `release` with this name. */
    holdUntil?: string;
    delayMs?: number;
    result?: unknown;
    error?: unknown;
    silent?: boolean;
    frames?: unknown[];
    exit?: number;
  };
  /**
   * A provider whose program is the scripted peer. `sent()` lists the frames the program received, in order. With a `clock`, the
   * request limits run on it instead of real time.
   */
  /**
   * `callLimits`는 그 연결을 맡기는 끝 상한이다. 시험이 제품 기본값과 다른 시한(`timeouts`)을 주면 그 시한에서 센 객체를 넘기고, 본문도
   * 같은 객체의 칸으로 기다린다.
   */
  async function scripted(
    steps: Record<string, Step[]>,
    timeouts?: CodexOptions["timeouts"],
    clock?: Clock,
    callLimits: CallLimits = codexCallLimits
  ) {
    const root = await folders.within(
      folders.make("codex-lifetime-"),
      folderMakeMs,
      "the lifetime folder was not made"
    );
    const log = path.join(root, "received.jsonl");
    const script = path.join(root, "script.json");
    const prefix = `codex-peer-${++setups}-`;
    await writeFile(
      script,
      JSON.stringify({
        log,
        steps,
        lifeline: { module: lifelines.module, port: lifelines.port, prefix },
      })
    );
    const provider = providers.ownProvider(
      unownedCodexProvider({
        dataDir: root,
        command: [
          process.execPath,
          path.resolve("test-fixtures/codex-peer.synthetic.mjs"),
          script,
        ],
        ...(timeouts ? { timeouts } : {}),
        ...(clock ? { clock } : {}),
      }),
      callLimits
    );
    // 프로그램이 뜨기 전에는 기록이 없다. 그 밖의 읽기 실패는 그대로 드러낸다.
    const lines = async () =>
      (
        await orIfMissing(
          () => readFile(log, "utf8"),
          hasErrorCode("ENOENT"),
          ""
        )
      )
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, any>);
    const sent = async () =>
      (await lines()).filter((line) => line.pid === undefined);
    const methods = async () => (await sent()).map((line) => line.method);
    /**
     * 이 프로바이더가 띄운 프로그램이 쥔 연결의 이름: 연결 서버가 받은, 이 장면의 접두사를 가진 이름. 프로그램은 시작하자마자 연결을
     * 쥐고 그 뒤에 요청 기록에 번호를 남기므로, 소유는 기록이 아니라 연결로 정한다(기록은 받은 요청의 단언에만 쓴다). 살아 있음·끝남은
     * 이 연결로 보고, 이름의 번호는 정리의 신호를 보낼 곳으로만 쓴다.
     */
    const programs = () =>
      lifelines.names().filter((name) => name.startsWith(prefix));
    /** 띄운 프로그램이 모두 끝났다: 프로그램마다 연결이 닫힌 것을 상한 안에서 본다. */
    const allEnded = async () => {
      for (const name of programs()) await lifelines.closed(name);
    };
    /**
     * Waits until the program has received `count` requests of `method`. The bound covers starting the program on a slow machine;
     * a handshake that never finishes fails here, not as the limit under test.
     */
    const arrived = async (method: string, count = 1) =>
      expect
        .poll(
          async () =>
            (await methods()).filter((m) => m === method).length >= count,
          { timeout: 30_000, message: `${method} ×${count} never arrived` }
        )
        .toBe(true);
    /** Lets the program answer the steps held with `holdUntil: name`. */
    const release = (name: string) => writeFile(path.join(root, name), "");
    // However the test ends, let every held answer go and see the programs end before the folder is removed (#215). The
    // cleanup first stops the provider's calls (registered later, stopped first), which ends their programs; their connections then
    // close. A program that still runs then is stopped, and that is reported as a cleanup failure apart from the test's own. Every
    // scene registers this, held answers or not. The two waits share the one deadline the owner gives this step: the closes of
    // programs already ending (at most `endingMs` of it), then the closes of the ones stopped here (the rest of it).
    const held = Object.values(steps)
      .flat()
      .flatMap((step) => (step.holdUntil ? [step.holdUntil] : []));
    folders.own(async (deadline) => {
      // 풀기 하나가 실패해도 나머지를 풀고 프로그램 확인으로 넘어간다. 그 실패는 마지막에 함께 알린다. 풀기마다 이 단계의 기한 안의
      // 단계로 기다려, 그 뒤 기한이 지나도 이미 난 풀기 실패가 기한 실패와 함께 드러난다(#270 기록 7333373901).
      const unreleased = await attemptEach(
        held.map(
          (name) => () =>
            deadline.within(release(name), `held answer ${name} to be let go`)
        )
      );
      const mine = programs();
      // 한 차례의 대기들은 끝 하나(`limit`: 기한의 몫이나 기한 그 자체)를 나눠 쓰고, 그 끝은 정리 단계의 기한을 넘지 않는다.
      const closedBy =
        (limit: { remainingMs(): number }) => (name: string) => () =>
          deadline.within(
            lifelines.closed(name, Math.max(1, limit.remainingMs())),
            `lifeline ${name} to close`
          );
      const late = await attemptEach(
        mine.map(closedBy(deadline.part(endingMs)))
      );
      if (late.length === 0) {
        if (unreleased.length > 0)
          throw combinedFailure(unreleased, "held answers could not be let go");
        return;
      }
      // 끝나지 않은 프로그램은 그 연결이 열려 있음을 본 직후(사이에 기다림 없이)에만 그 이름의 번호로 끈다. 하나를 끄지 못해도 나머지를
      // 끄고, 끝은 연결의 닫힘으로 본다.
      const left = mine.filter((name) => lifelines.open(name));
      const stopping = await attemptEach(
        left.map((name) => () => {
          if (lifelines.open(name))
            killUnlessGone(
              reportedPid(name.slice(prefix.length), `lifeline ${name}`)
            );
        })
      );
      const unclosed = await attemptEach(left.map(closedBy(deadline)));
      throw combinedFailure(
        [...unreleased, ...late, ...stopping, ...unclosed],
        `scripted programs ${left.join(", ")} still ran after the provider's calls ended; stopped them`
      );
    }, "scripted programs");
    return { provider, sent, methods, allEnded, arrived, release };
  }
  /**
   * Whether `promise` has settled by now. A rejection fails `settled` with its own cause (the `race` takes late rejections
   * too). Settling is a step the test can see; time passing is not.
   */
  const settled = async (promise: Promise<unknown>) =>
    Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
    ]);
  /** Starting the program and answering the handshake take longer than the request limit under test (#213 A). */
  const slowHandshake = { initialize: [{ delayMs: 2_500 }] };
  const page = (models: string[], nextCursor: string | null) => ({
    result: {
      data: models.map((model) => ({
        model,
        displayName: model.toUpperCase(),
      })),
      nextCursor,
    },
  });

  describe("the model list", () => {
    it(
      "follows every page and starts no model turn",
      async () => {
        const t = await scripted({
          "model/list": [page(["one"], "next"), page(["two"], null)],
        });
        expect(
          await folders.within(
            required(t.provider, "listModels")(new AbortController().signal),
            codexCallLimits.listModels,
            "the model list did not end"
          )
        ).toEqual([
          { id: "one", label: "ONE" },
          { id: "two", label: "TWO" },
        ]);
        const sent = await t.sent();
        expect(sent.map((frame) => frame.method)).toEqual([
          "initialize",
          "initialized",
          "model/list",
          "model/list",
        ]);
        expect(sent[3]!.params.cursor).toBe("next");
        await t.allEnded();
      },
      runnerMs([folderMakeMs, codexCallLimits.listModels])
    );

    it.each([
      ["an error", { error: { code: -32000, message: "no" } }],
      ["the program ending", { silent: true, exit: 1 }],
    ])(
      "returns nothing, not the pages it got, when the next page ends with %s",
      async (_case, ending) => {
        const t = await scripted({
          "model/list": [page(["one"], "next"), ending],
        });
        expect(
          await folders.within(
            required(t.provider, "listModels")(new AbortController().signal),
            codexCallLimits.listModels,
            "the model list did not end"
          )
        ).toEqual([]);
        expect(await t.methods()).toEqual([
          "initialize",
          "initialized",
          "model/list",
          "model/list",
        ]);
        await t.allEnded();
      },
      runnerMs([folderMakeMs, codexCallLimits.listModels])
    );

    it(
      "keeps one deadline for the whole list instead of starting it again for each page",
      async () => {
        // Each page takes 2.5 s on the test clock, well within the 4 s deadline, but the two together do not. The slow handshake
        // takes no time on that clock, so the deadline ends at the second page, not at the start.
        const clock = manualClock();
        const t = await scripted(
          {
            ...slowHandshake,
            "model/list": [
              { ...page(["one"], "next"), holdUntil: "first" },
              { ...page(["two"], null), holdUntil: "second" },
            ],
          },
          { modelList: 4_000 },
          clock
        );
        const listed = awaitedLater(
          required(t.provider, "listModels")(new AbortController().signal)
        );
        await t.arrived("model/list", 1);
        clock.advance(2_500);
        await t.release("first");
        await t.arrived("model/list", 2);
        clock.advance(2_500);
        // A deadline started again for the second page would still have 1.5 s left and take this answer.
        await t.release("second");
        expect(
          await folders.within(
            listed,
            codexCallLimits.listModels,
            "the model list did not end"
          )
        ).toEqual([]);
        expect(await t.methods()).toEqual([
          "initialize",
          "initialized",
          "model/list",
          "model/list",
        ]);
        await t.allEnded();
      },
      runnerMs([folderMakeMs, codexCallLimits.listModels])
    );

    it(
      "stops at once when cancelled while waiting for a page",
      async () => {
        const t = await scripted({
          "model/list": [page(["one"], "next"), { silent: true }],
        });
        const cancel = new AbortController();
        const listed = awaitedLater(
          required(t.provider, "listModels")(cancel.signal)
        );
        await t.arrived("model/list", 2);
        cancel.abort();
        // The default limit (60 s) is past the test limit, so returning at all is returning at once.
        expect(
          await folders.within(
            listed,
            codexCallLimits.listModels,
            "the model list did not end"
          )
        ).toEqual([]);
        await t.allEnded();
      },
      runnerMs([folderMakeMs, codexCallLimits.listModels])
    );
  });

  describe("a run", () => {
    const thread = { result: { thread: { id: "thread-new" } } };
    const turnThatCompletes = (threadId: string) => ({
      result: { turn: { id: "turn-one" } },
      frames: [
        {
          method: "thread/tokenUsage/updated",
          params: {
            threadId,
            tokenUsage: { total: { inputTokens: 4, outputTokens: 2 } },
          },
        },
        {
          method: "turn/completed",
          params: { threadId, turn: { id: "turn-one", status: "completed" } },
        },
      ],
    });
    const resumed = () => {
      const input = request();
      input.previousSession = {
        id: "thread-old",
        tokens: { inputTokens: 10, outputTokens: 10 },
      };
      return input;
    };
    const watch = () => {
      const progress: string[] = [];
      let returned = false,
        late = 0;
      return {
        progress,
        control: (signal = new AbortController().signal) => ({
          signal,
          emit: async (activity: unknown) => {
            if (returned) late++;
            const { type, text } = activity as { type: string; text?: string };
            if (type === "progress") progress.push(text!);
          },
        }),
        returned: () => {
          returned = true;
        },
        late: () => late,
      };
    };

    it(
      "fails when an ordinary request goes unanswered, without sending it again",
      async () => {
        const clock = manualClock();
        const t = await scripted(
          { ...slowHandshake, "thread/start": [{ silent: true }] },
          { request: 2_000 },
          clock
        );
        const running = awaitedLater(
          t.provider.adapter.execute(request(), {
            signal: new AbortController().signal,
            emit: async () => {},
          })
        );
        await t.arrived("thread/start");
        // The run waits on the unanswered request until its limit runs out, and fails only then.
        clock.advance(1_999);
        expect(await settled(running)).toBe(false);
        clock.advance(1);
        const result = await folders.within(
          running,
          codexCallLimits.execute,
          "the run did not end"
        );
        expect(result.stopReason).toBe("failed");
        expect(await t.methods()).toEqual([
          "initialize",
          "initialized",
          "thread/start",
        ]);
        await t.allEnded();
      },
      runnerMs([folderMakeMs, codexCallLimits.execute])
    );

    it(
      "fails at once, not after the request limit, when the program dies while a request waits",
      async () => {
        const t = await scripted({
          "thread/start": [{ silent: true, exit: 1 }],
        });
        const result = await folders.within(
          t.provider.adapter.execute(request(), {
            signal: new AbortController().signal,
            emit: async () => {},
          }),
          codexCallLimits.execute,
          "the run did not end"
        );
        expect(result.stopReason).toBe("failed");
        await t.allEnded();
      },
      runnerMs([folderMakeMs, codexCallLimits.execute])
    );

    it(
      "keeps the run when a steer goes unanswered, and does not send the steer again",
      async () => {
        // The one steer case on the real clock: the steer limit really runs out. The turn ends only after the record is read,
        // which happens only after that limit, so the order does not depend on how fast the machine is.
        const t = await scripted(
          {
            "thread/start": [thread],
            "turn/start": [{ result: { turn: { id: "turn-one" } } }],
            "turn/steer": [{ silent: true }],
            "thread/read": [
              {
                result: { thread: { id: "thread-new", turns: [] } },
                frames: turnThatCompletes("thread-new").frames,
              },
            ],
          },
          { steer: 200 }
        );
        const input = request();
        let steered: Acquiring<unknown> | undefined;
        const result = await folders.within(
          t.provider.adapter.execute(input, {
            signal: new AbortController().signal,
            emit: async () => {
              steered ??= required(
                t.provider.adapter,
                "steer"
              )({
                runId: input.identity.runId,
                messageId: crypto.randomUUID(),
                conversationId: crypto.randomUUID(),
                body: "추가",
              });
            },
          }),
          codexCallLimits.execute,
          "the run did not end"
        );
        // Not answered is neither accepted nor refused: the delivery is unknown.
        expect({
          error: await folders.rejection(
            steered!,
            codexCallLimits.steer,
            "the steer was not refused"
          ),
        }).toEqual({ error: expect.any(Error) });
        expect(result.stopReason).toBe("completed");
        expect(
          (await t.methods()).filter((m) => m === "turn/steer")
        ).toHaveLength(1);
      },
      runnerMs([folderMakeMs, codexCallLimits.execute, codexCallLimits.steer])
    );

    describe("when a steer goes unanswered", () => {
      const messageId = "message-206";
      const recordWith = (...clientIds: (string | null)[]) => ({
        result: {
          thread: {
            id: "thread-new",
            turns: [
              {
                id: "turn-one",
                status: "inProgress",
                items: [
                  ...clientIds.map((clientId, i) => ({
                    type: "userMessage",
                    id: `item-${i}`,
                    clientId,
                    content: [],
                  })),
                  { type: "agentMessage", id: "item-agent", text: "" },
                ],
              },
            ],
          },
        },
      });
      /** The step, then the turn completes. Tying the end to a step keeps the order fixed instead of racing a clock. */
      const thenCompletes = (step: Step): Step => ({
        ...step,
        frames: turnThatCompletes("thread-new").frames,
      });
      const limits = { steer: 200, steerRecord: 300 };
      const steerLimits = {
        ...codexCallLimits,
        steer: limits.steer + limits.steerRecord + outerMarginMs,
      } satisfies CallLimits;
      /**
       * A run that steers once, with the limits on the test clock. By default the steer is never answered: its limit runs
       * out once the program has it, and the record read decides. The record limit runs out only when a test moves the clock
       * on, so a slow answer is never taken for no answer. The turn completes only when a step says so (`thenCompletes`).
       * `steered()` settles to `{ outcome }` or `{ error }`.
       */
      async function steerOnce({
        steer = { silent: true },
        read,
        cancel = new AbortController(),
      }: {
        steer?: Step;
        read?: Step;
        cancel?: AbortController;
      }) {
        const clock = manualClock();
        const t = await scripted(
          {
            "thread/start": [thread],
            "turn/start": [{ result: { turn: { id: "turn-one" } } }],
            "turn/steer": [steer],
            ...(read ? { "thread/read": [read] } : {}),
          },
          limits,
          clock,
          steerLimits
        );
        const input = request();
        let steered: Acquiring<unknown> | undefined;
        const run = awaitedLater(
          t.provider.adapter.execute(input, {
            signal: cancel.signal,
            emit: async () => {
              steered ??= required(
                t.provider.adapter,
                "steer"
              )({
                runId: input.identity.runId,
                messageId,
                conversationId: crypto.randomUUID(),
                body: "추가",
              });
            },
          })
        );
        await t.arrived("turn/steer");
        if (steer.silent) clock.advance(limits.steer);
        return { ...t, clock, run, steered: () => steered! };
      }

      /**
       * The record answers 350 ms late in real time, past the 300 ms record limit. The limit runs on the test clock, so a slow
       * answer is still read (#213: on the real clock this answer was taken for none, and `outcome` was undefined).
       */
      const slowRead = (step: Step): Step => ({ ...step, delayMs: 350 });

      it(
        "takes the steer as accepted when the conversation record holds its message number",
        async () => {
          const t = await steerOnce({
            read: thenCompletes(slowRead(recordWith(null, messageId))),
          });
          expect(
            await folders.within(
              t.steered(),
              steerLimits.steer,
              "the steer did not end"
            )
          ).toBe("accepted");
          expect(
            (
              await folders.within(
                t.run,
                steerLimits.execute,
                "the run did not end"
              )
            ).stopReason
          ).toBe("completed");
          const methods = await t.methods();
          expect(methods.filter((m) => m === "turn/steer")).toHaveLength(1);
          expect(methods.filter((m) => m === "thread/read")).toHaveLength(1);
          // Checking the record starts no model turn.
          expect(methods.filter((m) => m === "turn/start")).toHaveLength(1);
          const read = (await t.sent()).find((f) => f.method === "thread/read");
          expect(read!.params).toEqual({
            threadId: "thread-new",
            includeTurns: true,
          });
        },
        runnerMs([folderMakeMs, steerLimits.execute, steerLimits.steer])
      );

      it(
        "takes it as accepted when the number appears more than once",
        async () => {
          const t = await steerOnce({
            read: thenCompletes(recordWith(messageId, messageId)),
          });
          expect(
            await folders.within(
              t.steered(),
              steerLimits.steer,
              "the steer did not end"
            )
          ).toBe("accepted");
          expect(
            (
              await folders.within(
                t.run,
                steerLimits.execute,
                "the run did not end"
              )
            ).stopReason
          ).toBe("completed");
        },
        runnerMs([folderMakeMs, steerLimits.execute, steerLimits.steer])
      );

      const unknownCases: [string, Step][] = [
        ["holds no such message", recordWith(null)],
        ["holds only another message's number", recordWith("message-other")],
        ["is refused", { error: { code: -32600, message: "no" } }],
        ["is not a record", { result: { thread: { id: "thread-new" } } }],
      ];
      it.each(unknownCases)(
        "keeps the delivery unknown when the record %s",
        async (_case, read) => {
          // Late too, so the delivery stays unknown for what the record says, not because its limit ran out.
          const t = await steerOnce({ read: thenCompletes(slowRead(read)) });
          expect(
            await folders.rejection(
              t.steered(),
              steerLimits.steer,
              "the steer was not refused"
            )
          ).toEqual(expect.any(Error));
          expect(
            (
              await folders.within(
                t.run,
                steerLimits.execute,
                "the run did not end"
              )
            ).stopReason
          ).toBe("completed");
        },
        runnerMs([folderMakeMs, steerLimits.execute, steerLimits.steer])
      );

      it(
        "leaves why the record could not be read when the delivery stays unknown",
        async () => {
          const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
          try {
            const t = await steerOnce({
              read: thenCompletes(
                slowRead({ error: { code: -32600, message: "no" } })
              ),
            });
            expect(
              await folders.rejection(
                t.steered(),
                steerLimits.steer,
                "the steer was not refused"
              )
            ).toEqual(expect.any(Error));
            expect(
              (
                await folders.within(
                  t.run,
                  steerLimits.execute,
                  "the run did not end"
                )
              ).stopReason
            ).toBe("completed");
            expect(warned).toHaveBeenCalledWith(
              expect.stringContaining("Codex thread record could not be read")
            );
          } finally {
            warned.mockRestore();
          }
        },
        runnerMs([folderMakeMs, steerLimits.execute, steerLimits.steer])
      );

      it(
        "keeps the delivery unknown, within both limits, when the record read goes unanswered",
        async () => {
          // The turn only ends once the test lets the read go, after both limits.
          const t = await steerOnce({
            read: thenCompletes({ silent: true, holdUntil: "turn-ends" }),
          });
          await t.arrived("thread/read");
          // The steer limit has run out; the record limit runs out now. Nothing else moves the clock, so settling here is
          // settling within the two limits.
          t.clock.advance(limits.steerRecord);
          expect(
            await folders.rejection(
              t.steered(),
              steerLimits.steer,
              "the steer was not refused"
            )
          ).toEqual(expect.any(Error));
          await t.release("turn-ends");
          expect(
            (
              await folders.within(
                t.run,
                steerLimits.execute,
                "the run did not end"
              )
            ).stopReason
          ).toBe("completed");
        },
        runnerMs([folderMakeMs, steerLimits.execute, steerLimits.steer])
      );

      it(
        "does not read the record when the program refuses the steer",
        async () => {
          const t = await steerOnce({
            steer: thenCompletes({ error: { code: -32600, message: "no" } }),
          });
          expect(
            await folders.within(
              t.steered(),
              steerLimits.steer,
              "the steer did not end"
            )
          ).toBe("rejected");
          expect(
            (
              await folders.within(
                t.run,
                steerLimits.execute,
                "the run did not end"
              )
            ).stopReason
          ).toBe("completed");
          expect(await t.methods()).not.toContain("thread/read");
        },
        runnerMs([folderMakeMs, steerLimits.execute, steerLimits.steer])
      );

      it.each([
        ["the run is cancelled", "cancel"],
        ["the program ends", "exit"],
      ] as const)(
        "stops checking at once, without accepting, when %s during the check",
        async (_case, ending) => {
          const cancel = new AbortController();
          const t = await steerOnce({
            read:
              ending === "exit"
                ? { silent: true, exit: 1 }
                : // The record would hold the number, but only after the run is gone.
                  thenCompletes({
                    ...recordWith(messageId),
                    holdUntil: "after-cancel",
                  }),
            cancel,
          });
          await t.arrived("thread/read");
          if (ending === "cancel") cancel.abort();
          // The record limit never runs out on the test clock, so settling at all is stopping at once.
          expect(
            await folders.rejection(
              t.steered(),
              steerLimits.steer,
              "the steer was not refused"
            )
          ).toEqual(expect.any(Error));
          if (ending === "cancel") await t.release("after-cancel");
          const result = await folders.within(
            t.run,
            steerLimits.execute,
            "the run did not end"
          );
          expect(result.stopReason).toBe(
            ending === "cancel" ? "cancelled" : "failed"
          );
          await t.allEnded();
        },
        runnerMs([folderMakeMs, steerLimits.execute, steerLimits.steer])
      );
    });

    it(
      "starts one new thread only when the program refuses the old one, with the usage counted from zero",
      async () => {
        const t = await scripted({
          "thread/resume": [{ error: { code: -32600, message: "not found" } }],
          "thread/start": [thread],
          "turn/start": [turnThatCompletes("thread-new")],
        });
        const w = watch();
        const result = await folders.within(
          t.provider.adapter.execute(resumed(), w.control()),
          codexCallLimits.execute,
          "the run did not end"
        );
        expect(result.stopReason).toBe("completed");
        expect(result.nextSession?.id).toBe("thread-new");
        expect(result.usage).toMatchObject({ inputTokens: 4, outputTokens: 2 });
        expect(
          w.progress.filter((text) => text.includes("새 세션"))
        ).toHaveLength(1);
        expect(await t.methods()).toEqual([
          "initialize",
          "initialized",
          "thread/resume",
          "thread/start",
          "turn/start",
        ]);
      },
      runnerMs([folderMakeMs, codexCallLimits.execute])
    );

    it(
      "tries the new thread only once when it is refused too",
      async () => {
        const refused = { error: { code: -32600, message: "no" } };
        const t = await scripted({
          "thread/resume": [refused],
          "thread/start": [refused],
        });
        const w = watch();
        const result = await folders.within(
          t.provider.adapter.execute(resumed(), w.control()),
          codexCallLimits.execute,
          "the run did not end"
        );
        expect(result.stopReason).toBe("failed");
        expect(await t.methods()).toEqual([
          "initialize",
          "initialized",
          "thread/resume",
          "thread/start",
        ]);
        expect(
          w.progress.filter((text) => text.includes("새 세션"))
        ).toHaveLength(1);
      },
      runnerMs([folderMakeMs, codexCallLimits.execute])
    );

    it.each([
      ["goes unanswered", { silent: true }],
      ["ends with the program", { silent: true, exit: 1 }],
    ])(
      "does not start a new thread when the resume %s",
      async (_case, step) => {
        const clock = manualClock();
        const t = await scripted(
          { ...slowHandshake, "thread/resume": [step] },
          { request: 2_000 },
          clock
        );
        const w = watch();
        const running = awaitedLater(
          t.provider.adapter.execute(resumed(), w.control())
        );
        await t.arrived("thread/resume");
        // Only the unanswered resume runs out its limit, and fails only then. The one that ends with the program must fail
        // without it.
        if (!("exit" in step)) {
          clock.advance(1_999);
          expect(await settled(running)).toBe(false);
          clock.advance(1);
        }
        const result = await folders.within(
          running,
          codexCallLimits.execute,
          "the run did not end"
        );
        w.returned();
        expect(result.stopReason).toBe("failed");
        expect(await t.methods()).toEqual([
          "initialize",
          "initialized",
          "thread/resume",
        ]);
        expect(w.progress).toEqual([]);
        await t.allEnded();
      },
      runnerMs([folderMakeMs, codexCallLimits.execute])
    );

    it.each([
      ["the handshake", "initialize"],
      ["the resume", "thread/resume"],
    ])(
      "takes a cancel during %s at once and starts nothing after it",
      async (_case, method) => {
        const t = await scripted({ [method]: [{ silent: true }] });
        const w = watch();
        const cancel = new AbortController();
        const running = awaitedLater(
          t.provider.adapter.execute(resumed(), w.control(cancel.signal))
        );
        await t.arrived(method);
        cancel.abort();
        const result = await folders.within(
          running,
          codexCallLimits.execute,
          "the run did not end"
        );
        w.returned();
        expect(result.stopReason).toBe("cancelled");
        const methods = await t.methods();
        expect(methods.at(-1)).toBe(method);
        expect(methods).not.toContain("thread/start");
        expect(methods).not.toContain("turn/start");
        expect(w.progress).toEqual([]);
        await t.allEnded();
        expect(w.late()).toBe(0);
      },
      runnerMs([folderMakeMs, codexCallLimits.execute])
    );

    // 취소하면 그 turn에 중단 요청을 보내고 곧 연결을 닫는다. 닫은 연결로는 답을 받을 수 없으므로 답을 기다리지 않는다.
    it(
      "sends the running turn an interrupt when cancelled and ends without waiting for its answer",
      async () => {
        const t = await scripted({
          "thread/resume": [{ result: { thread: { id: "thread-old" } } }],
          "turn/start": [{ result: { turn: { id: "turn-one" } } }],
          "turn/interrupt": [{ silent: true }],
        });
        const w = watch();
        const cancel = new AbortController();
        const running = awaitedLater(
          t.provider.adapter.execute(resumed(), w.control(cancel.signal))
        );
        await t.arrived("turn/start");
        cancel.abort();
        const result = await folders.within(
          running,
          codexCallLimits.execute,
          "the run did not end"
        );
        w.returned();
        expect(result.stopReason).toBe("cancelled");
        await t.allEnded();
        expect((await t.sent()).at(-1)).toMatchObject({
          method: "turn/interrupt",
          params: { threadId: "thread-old", turnId: "turn-one" },
        });
      },
      runnerMs([folderMakeMs, codexCallLimits.execute])
    );
  });
});
