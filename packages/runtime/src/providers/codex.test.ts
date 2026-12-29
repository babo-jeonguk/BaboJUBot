import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { assert, describe, expect, it } from "vitest";
import { jsonLines } from "../testing.ts";
import { z } from "zod";
import { brokenRun, faultOf, runtimeFakes } from "./fake-programs-support.ts";
import {
  createCodexProvider as unownedCodexProvider,
  type CodexOptions,
} from "./codex.ts";
import { ProtocolClosed, ProtocolTimeout } from "./json-rpc-connection.ts";
import { ModelListFailure } from "./model-list-failure.ts";
import type { Clock } from "@babojubot/process";
import { manualClock, watchDiagnostics } from "@babojubot/process/test-support";
import { required, request, codexCallLimits } from "./test-support.ts";
import { failureOf, testFolders } from "@babojubot/process/testing";
import {
  attemptEach,
  combinedFailure,
  hasErrorCode,
  orIfMissing,
} from "@babojubot/contracts";
import { acquireLifelines } from "@babojubot/process/lifelines";
import {
  endLifeline,
  lifelineClosed,
  type Acquiring,
} from "@babojubot/process/test-cleanup";
import { providerOwnership } from "./test-folders.ts";
import { sharedFixturePoints } from "./fixture-points-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Codex 시험 폴더가 만들어지기까지. */
    CODEX_FOLDER: Record<string, never>;
    /** Codex 시험의 fixture 읽기. */
    CODEX_FIXTURE_READ: Record<string, never>;
    /** Codex 시험의 fixture·script 쓰기. */
    CODEX_FIXTURE_WRITE: Record<string, never>;
    /** 맡긴 Codex 준비 확인이 끝나기까지. */
    CODEX_READINESS: Record<string, never>;
    /** 맡긴 Codex 모델 목록 조회가 끝나기까지. */
    CODEX_LIST_MODELS: Record<string, never>;
    /** 맡긴 Codex 끼워 넣기가 끝나기까지. */
    CODEX_STEER: Record<string, never>;
    /** 가짜 peer의 요청 기록 읽기. */
    CODEX_PEER_LOG_READ: Record<string, never>;
    /** 프로그램이 받은 요청이 지점 서버에 기록되기까지. */
    CODEX_PEER_ARRIVED: Record<string, never>;
    /** 제품이 턴의 답을 받아 턴이 시작되었다고 알리기까지. */
    CODEX_TURN_STARTED: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
const fixturePoints = sharedFixturePoints(folders);
const providers = providerOwnership(folders);
const createCodexProvider = providers.owning(
  unownedCodexProvider,
  codexCallLimits
);
it("initializes an app-server, runs a turn, and keeps unreported usage null", async () => {
  const dataDir = await folders.within(
    folders.make("codex-test-"),
    "CODEX_FOLDER"
  );
  const provider = createCodexProvider({
    dataDir,
    command: [
      ...fake("replay.mjs"),
      path.resolve("test-fixtures/codex-finish.synthetic.json"),
    ],
  });
  const result = await folders.within(
    provider.adapter.execute(request(), {
      signal: new AbortController().signal,
      emit: async () => {},
    }),
    "PROVIDER_EXECUTE"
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
});
it("accepts steering only after the expected turn acknowledgment", async () => {
  const dataDir = await folders.within(
    folders.make("codex-steer-"),
    "CODEX_FOLDER"
  );
  const provider = createCodexProvider({
    dataDir,
    command: [
      ...fake("replay.mjs"),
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
  const steered: string[] = [];
  const result = await folders.within(
    provider.adapter.execute(input, {
      signal: new AbortController().signal,
      emit: async () => {
        steered.push(
          await folders.within(
            required(provider.adapter, "steer")(message),
            "CODEX_STEER"
          )
        );
      },
    }),
    "PROVIDER_EXECUTE"
  );
  expect(result.stopReason).toBe("completed");
  expect(steered).toEqual(["accepted"]);
  expect(
    await folders.within(
      required(provider.adapter, "steer")(message),
      "CODEX_STEER"
    )
  ).toBe("rejected");
});
it("resumes the requested thread and reports only this attempt usage", async () => {
  const dataDir = await folders.within(
    folders.make("codex-resume-"),
    "CODEX_FOLDER"
  );
  const provider = createCodexProvider({
    dataDir,
    command: [
      ...fake("replay.mjs"),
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
    "PROVIDER_EXECUTE"
  );
  expect(result.stopReason).toBe("completed");
  expect(result.usage).toEqual({
    inputTokens: 3,
    outputTokens: 4,
    cacheReadTokens: 1,
    cacheWriteTokens: null,
    costUsd: null,
  });
});
it("checks version and product login without starting a model turn", async () => {
  const dataDir = await folders.within(
    folders.make("codex-readiness-"),
    "CODEX_FOLDER"
  );
  const provider = createCodexProvider({
    dataDir,
    command: [
      ...fake("replay.mjs"),
      path.resolve("test-fixtures/codex-finish.synthetic.json"),
    ],
  });
  expect(
    await folders.within(
      provider.adapter.checkReadiness(new AbortController().signal),
      "CODEX_READINESS"
    )
  ).toEqual({ status: "unknown", reason: "credentials_unverified" });
});
it("replays an app-server exchange for no other subcommand, even with app-server among its arguments", async () => {
  const given = [
    path.resolve("test-fixtures/codex-finish.synthetic.json"),
    "exec",
    "app-server",
  ];
  expect(await brokenRun(folders, "replay.mjs", given)).toEqual(
    faultOf("replay.mjs", given, {
      code: "UNEXPECTED_REQUEST",
      request: "the subcommand exec instead of app-server",
    })
  );
});
it("reads the app-server model catalog without starting a model turn", async () => {
  const root = await folders.within(
    folders.make("codex-catalog-"),
    "CODEX_FOLDER"
  );
  const fixture = path.join(root, "catalog.json");
  await folders.step("CODEX_FIXTURE_WRITE", () =>
    writeFile(
      fixture,
      JSON.stringify({
        version: "codex-cli 9.9.9",
        subcommand: "app-server",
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
    )
  );
  const provider = createCodexProvider({
    dataDir: root,
    command: [...fake("replay.mjs"), fixture],
  });
  expect(
    await folders.within(
      required(provider, "listModels")(new AbortController().signal),
      "CODEX_LIST_MODELS"
    )
  ).toEqual([{ id: "model-one", label: "Model One" }]);
});

type Saved = Record<string, number | string | null>;
/** A synthetic exchange: what the program sends, and how it exits. */
const exchangeSchema = z.looseObject({
  steps: z.array(
    z.looseObject({
      frame: z
        .looseObject({
          id: z.union([z.string(), z.number()]).optional(),
          method: z.string().optional(),
          params: z
            .looseObject({ tokenUsage: z.looseObject({}).optional() })
            .optional(),
        })
        .optional(),
      exit: z.number().optional(),
    })
  ),
});
type Frame = NonNullable<
  z.infer<typeof exchangeSchema>["steps"][number]["frame"]
>;
const reportedUsage = (frame: Frame | undefined) => {
  const usage = frame?.params?.tokenUsage;
  assert(usage !== undefined);
  return usage;
};
describe("usage numbers outside the contract", () => {
  /** The synthetic exchange with Codex's cumulative totals replaced, run on the saved session `thread-one`. */
  async function run(totals: Record<string, unknown>, saved: Saved) {
    const root = await folders.within(
      folders.make("codex-usage-"),
      "CODEX_FOLDER"
    );
    const source = path.resolve("test-fixtures/codex-resume.synthetic.json");
    const fixture = exchangeSchema.parse(
      JSON.parse(
        await folders.step("CODEX_FIXTURE_READ", () => readFile(source, "utf8"))
      )
    );
    for (const { frame } of fixture.steps) {
      if (frame?.method === "thread/tokenUsage/updated")
        reportedUsage(frame).total = totals;
    }
    const file = path.join(root, "fixture.json");
    await folders.step("CODEX_FIXTURE_WRITE", () =>
      writeFile(file, JSON.stringify(fixture))
    );
    const input = request();
    input.previousSession = { id: "thread-one", tokens: saved };
    return folders.within(
      createCodexProvider({
        dataDir: root,
        command: [...fake("replay.mjs"), file],
      }).adapter.execute(input, {
        signal: new AbortController().signal,
        emit: async () => {},
      }),
      "PROVIDER_EXECUTE"
    );
  }
  const warnings = () => {
    const warn = watchDiagnostics(folders, "warn");
    return {
      diagnostics: () => warn.seen(),
    };
  };

  it("does not take a decreased total as zero and keeps a cache larger than the input", async () => {
    const warn = warnings();
    const result = await run(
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
    expect(warn.diagnostics()).toEqual([
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "codex",
          field: "inputTokens",
          reason: "negative_result",
        },
      },
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "codex",
          field: "outputTokens",
          reason: "negative_result",
        },
      },
    ]);
  });

  it("leaves a bad cache and the input that needs it unreported, and the next run does not read the bad total as unreported", async () => {
    const warn = warnings();
    const first = await run(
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
    expect(warn.diagnostics()).toEqual([
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "codex",
          field: "inputTokens",
          reason: "invalid_operand",
        },
      },
      {
        event: "provider.usage-unreported",
        fields: {
          provider: "codex",
          field: "cacheReadTokens",
          reason: "invalid_value",
        },
      },
    ]);
    const second = await run(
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
  });

  it("keeps reading an unreported baseline as zero, and a total as unreported when it was not reported", async () => {
    const result = await run(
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
  });

  it("leaves a total beyond the safe range and a decreased cache write unreported", async () => {
    warnings();
    const result = await run(
      {
        inputTokens: 100,
        cachedInputTokens: 120,
        outputTokens: Number.MAX_SAFE_INTEGER + 1,
        cacheWriteInputTokens: 3,
      },
      { inputTokens: 0, cacheWriteInputTokens: 5 }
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
  });

  /** The resumed exchange that reports a total and then stops before the turn completes. */
  async function unfinished(
    ending: "cancel" | "exit",
    totals: Record<string, unknown>
  ) {
    const root = await folders.within(
      folders.make("codex-usage-"),
      "CODEX_FOLDER"
    );
    const fixture = exchangeSchema.parse(
      JSON.parse(
        await folders.step("CODEX_FIXTURE_READ", () =>
          readFile(
            path.resolve("test-fixtures/codex-resume.synthetic.json"),
            "utf8"
          )
        )
      )
    );
    const { steps } = fixture;
    const usage = steps.find(
      (step) => step.frame?.method === "thread/tokenUsage/updated"
    )!;
    reportedUsage(usage.frame).total = totals;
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
    await folders.step("CODEX_FIXTURE_WRITE", () =>
      writeFile(file, JSON.stringify(fixture))
    );
    const input = request();
    input.previousSession = { id: "thread-one", tokens: { inputTokens: 2 } };
    const controller = new AbortController();
    return folders.within(
      createCodexProvider({
        dataDir: root,
        command: [...fake("replay.mjs"), file],
      }).adapter.execute(input, {
        signal: controller.signal,
        emit: async () => {
          if (ending === "cancel") controller.abort();
        },
      }),
      "PROVIDER_EXECUTE"
    );
  }

  it("keeps the total already reported when the run is cancelled before the turn completes", async () => {
    warnings();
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
  });

  it("keeps the total already reported when the program ends without completing the turn", async () => {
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
  });
});

describe("one app-server connection per call", () => {
  let setups = 0;
  type Step = {
    /** Answer only once the test calls `release` with this name. */
    holdUntil?: string;
    result?: unknown;
    error?: unknown;
    silent?: boolean;
    frames?: unknown[];
    exit?: number;
  };
  /** With a `clock`, the request limits run on it instead of real time. */
  async function scripted(
    steps: Record<string, Step[]>,
    timeouts?: CodexOptions["timeouts"],
    clock?: Clock
  ) {
    const lifelines = await acquireLifelines(folders);
    const root = await folders.within(
      folders.make("codex-lifetime-"),
      "CODEX_FOLDER"
    );
    const log = path.join(root, "received.jsonl");
    const script = path.join(root, "script.json");
    const prefix = `codex-peer-${++setups}-`;
    const program = `${prefix}program`;
    const p = fixturePoints.scene();
    await folders.step("CODEX_FIXTURE_WRITE", () =>
      writeFile(
        script,
        JSON.stringify({
          log,
          steps,
          lifeline: lifelines.holdEach(program),
          points: p.address,
          prefix,
        })
      )
    );
    const provider = providers.ownProvider(
      unownedCodexProvider({
        dataDir: root,
        command: [...fake("codex-peer.synthetic.mjs"), script],
        ...(timeouts ? { timeouts } : {}),
        ...(clock ? { clock } : {}),
      }),
      codexCallLimits
    );
    // 프로그램이 뜨기 전에는 기록이 없다.
    const lines = async () =>
      jsonLines(
        await folders.step("CODEX_PEER_LOG_READ", () =>
          orIfMissing(() => readFile(log, "utf8"), hasErrorCode("ENOENT"), "")
        ),
        z.looseObject({
          pid: z.number().optional(),
          method: z.string().optional(),
        })
      );
    const sent = async () =>
      (await lines()).filter((line) => line.pid === undefined);
    const methods = async () => (await sent()).map((line) => line.method);
    const programs = () => lifelines.arrivedAs(program);
    const allEnded = async () => {
      for (const name of programs()) await lifelines.closed(name);
    };
    /** Waits until the fixture point server recorded `count` requests of `method`. */
    const arrived = (
      method: string,
      count: number,
      stop: { run: Acquiring<unknown> }
    ) =>
      p.reached(`codex:${prefix}${method}`, "CODEX_PEER_ARRIVED", {
        count,
        endsWith: stop.run,
      });
    /** Lets the program answer the steps held with `holdUntil: name`. */
    const release = (name: string) => p.release(`${prefix}${name}`);
    // However the test ends, see the programs end before the folder is removed.
    // Provider calls, registered later, stop first; a program still running is stopped and reported as a cleanup failure.
    folders.own(async (deadline) => {
      const mine = programs();
      const late = await attemptEach(
        mine.map((name) => () => lifelineClosed(lifelines, name, deadline))
      );
      if (late.length === 0) return;
      // 하나를 끝내지 못해도 나머지를 끝낸다. 이미 끝난 것에는 아무것도 보내지 않는다.
      const unended = await attemptEach(
        mine.map((name) => () => endLifeline(lifelines, name, deadline))
      );
      throw combinedFailure(
        [...late, ...unended],
        `scripted programs were not seen to end after the provider's calls${unended.length === 0 ? ", and ended when told to" : ""}`
      );
    }, "scripted programs");
    return { provider, sent, methods, allEnded, arrived, release };
  }
  /** Handshake the test releases after it has started a call. */
  const slowHandshake = { initialize: [{ holdUntil: "handshake" }] };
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
    it("follows every page and starts no model turn", async () => {
      const t = await scripted({
        "model/list": [page(["one"], "next"), page(["two"], null)],
      });
      expect(
        await folders.within(
          required(t.provider, "listModels")(new AbortController().signal),
          "CODEX_LIST_MODELS"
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
      expect(sent[3]!.params).toMatchObject({ cursor: "next" });
      await t.allEnded();
    });

    it("returns an empty list the program confirmed, and reads a last page without a mark", async () => {
      const t = await scripted({ "model/list": [{ result: { data: [] } }] });
      expect(
        await folders.within(
          required(t.provider, "listModels")(new AbortController().signal),
          "CODEX_LIST_MODELS"
        )
      ).toEqual([]);
      await t.allEnded();
    });

    it("keeps only the rows it can use", async () => {
      const t = await scripted({
        "model/list": [page(["", "one", "   ", "m".repeat(201), "two"], null)],
      });
      expect(
        await folders.within(
          required(t.provider, "listModels")(new AbortController().signal),
          "CODEX_LIST_MODELS"
        )
      ).toEqual([
        { id: "one", label: "ONE" },
        { id: "two", label: "TWO" },
      ]);
      await t.allEnded();
    });

    it("fails without opening a connection when Codex is not ready", async () => {
      const root = await folders.within(
        folders.make("codex-not-ready-"),
        "CODEX_FOLDER"
      );
      const provider = createCodexProvider({
        dataDir: root,
        command: [path.join(root, "missing-codex")],
      });
      expect(
        await folders.rejection(
          required(provider, "listModels")(new AbortController().signal),
          "CODEX_LIST_MODELS"
        )
      ).toEqual(failureOf(ModelListFailure, { code: "NOT_READY" }));
    });

    it("prepares nothing and starts no program when already cancelled", async () => {
      const root = await folders.within(
        folders.make("codex-cancelled-"),
        "CODEX_FOLDER"
      );
      const warned = watchDiagnostics(folders, "warn");
      const provider = createCodexProvider({
        dataDir: root,
        command: [process.execPath, "-e", ""],
      });
      expect(
        await folders.rejection(
          required(provider, "listModels")(AbortSignal.abort()),
          "CODEX_LIST_MODELS"
        )
      ).toEqual(failureOf(ModelListFailure, { code: "ABORTED" }));
      // 준비 확인은 프로그램을 띄우기 전에 연결 폴더를 만들고, 취소로 끈 프로그램을 로그에 남긴다.
      expect(
        await folders.step("CODEX_FIXTURE_READ", () => readdir(root))
      ).toEqual([]);
      expect(warned.seen()).toEqual([]);
    });

    const outsidePage = failureOf(ModelListFailure, { code: "PAGE_SHAPE" });
    it.each([
      [
        "an error",
        { error: { code: -32000, message: "no" } },
        failureOf(ModelListFailure, { code: "REJECTED", rpcCode: -32000 }),
      ],
      [
        "the program ending",
        { silent: true, exit: 1 },
        failureOf(ProtocolClosed, { by: "exited" }),
      ],
      ["no data", { result: { nextCursor: null } }, outsidePage],
      [
        "data that is not a list",
        { result: { data: { model: "two" }, nextCursor: null } },
        outsidePage,
      ],
      [
        "rows without a usable model",
        { result: { data: [{ displayName: "Two" }], nextCursor: null } },
        outsidePage,
      ],
      [
        "rows whose IDs the contract refuses",
        {
          result: {
            data: ["", "   ", "m".repeat(201)].map((model) => ({ model })),
            nextCursor: null,
          },
        },
        outsidePage,
      ],
      [
        "a next page mark that is not text",
        { result: { data: [{ model: "two" }], nextCursor: 2 } },
        outsidePage,
      ],
    ])(
      "fails instead of returning the pages it got when the next page ends with %s",
      async (_case, ending, failure) => {
        const t = await scripted({
          "model/list": [page(["one"], "next"), ending],
        });
        expect(
          await folders.rejection(
            required(t.provider, "listModels")(new AbortController().signal),
            "CODEX_LIST_MODELS"
          )
        ).toEqual(failure);
        expect(await t.methods()).toEqual([
          "initialize",
          "initialized",
          "model/list",
          "model/list",
        ]);
        await t.allEnded();
      }
    );

    it("keeps one deadline for the whole list instead of starting it again for each page", async () => {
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
      const listed = required(
        t.provider,
        "listModels"
      )(new AbortController().signal);
      await t.arrived("initialize", 1, { run: listed });
      t.release("handshake");
      await t.arrived("model/list", 1, { run: listed });
      clock.advance(2_500);
      t.release("first");
      await t.arrived("model/list", 2, { run: listed });
      clock.advance(2_500);
      // A deadline started again for the second page would still have 1.5 s left and take this answer.
      t.release("second");
      expect(await folders.rejection(listed, "CODEX_LIST_MODELS")).toEqual(
        failureOf(ProtocolTimeout, { method: "model/list" })
      );
      expect(await t.methods()).toEqual([
        "initialize",
        "initialized",
        "model/list",
        "model/list",
      ]);
      await t.allEnded();
    });

    it("stops at once when cancelled while waiting for a page", async () => {
      const t = await scripted({
        "model/list": [page(["one"], "next"), { silent: true }],
      });
      const cancel = new AbortController();
      const listed = required(t.provider, "listModels")(cancel.signal);
      await t.arrived("model/list", 2, { run: listed });
      cancel.abort();
      // The default limit (60 s) is past the test limit, so returning at all is returning at once.
      expect(await folders.rejection(listed, "CODEX_LIST_MODELS")).toEqual(
        failureOf(ModelListFailure, { code: "ABORTED" })
      );
      await t.allEnded();
    });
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
    const watch = (extra?: (activity: unknown) => void) => {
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
            extra?.(activity);
          },
        }),
        returned: () => {
          returned = true;
        },
        late: () => late,
      };
    };

    it("fails when an ordinary request goes unanswered, without sending it again", async () => {
      const clock = manualClock();
      const t = await scripted(
        { ...slowHandshake, "thread/start": [{ silent: true }] },
        { request: 2_000 },
        clock
      );
      const running = t.provider.adapter.execute(request(), {
        signal: new AbortController().signal,
        emit: async () => {},
      });
      await t.arrived("initialize", 1, { run: running });
      t.release("handshake");
      await t.arrived("thread/start", 1, { run: running });
      // The run waits on the unanswered request until its limit runs out, and fails only then.
      clock.advance(1_999);
      expect(clock.scheduled()).toEqual([2_000]);
      clock.advance(1);
      const result = await folders.within(running, "PROVIDER_EXECUTE");
      expect(result.stopReason).toBe("failed");
      expect(await t.methods()).toEqual([
        "initialize",
        "initialized",
        "thread/start",
      ]);
      await t.allEnded();
    });

    it("fails at once, not after the request limit, when the program dies while a request waits", async () => {
      const t = await scripted({
        "thread/start": [{ silent: true, exit: 1 }],
      });
      const result = await folders.within(
        t.provider.adapter.execute(request(), {
          signal: new AbortController().signal,
          emit: async () => {},
        }),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("failed");
      await t.allEnded();
    });

    it("keeps the run when a steer goes unanswered, and does not send the steer again", async () => {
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
        "PROVIDER_EXECUTE"
      );
      // Not answered is neither accepted nor refused: the delivery is unknown.
      expect({
        error: await folders.rejection(steered!, "CODEX_STEER"),
      }).toEqual({ error: failureOf(ProtocolTimeout) });
      expect(result.stopReason).toBe("completed");
      expect(
        (await t.methods()).filter((m) => m === "turn/steer")
      ).toHaveLength(1);
    });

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
      /**
       * By default the steer is never answered: its limit runs out once the program has it, and the record read decides.
       * The record limit runs out only when a test moves the clock on, so a slow answer is never taken for no answer.
       * The turn completes only when a step says so (`thenCompletes`); `steered()` settles to `{ outcome }` or `{ error }`.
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
          clock
        );
        const input = request();
        let steered: Acquiring<unknown> | undefined;
        const run = t.provider.adapter.execute(input, {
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
        });
        await t.arrived("turn/steer", 1, { run });
        if (steer.silent) clock.advance(limits.steer);
        return { ...t, clock, run, steered: () => steered! };
      }

      /**
       * 기록 응답은 요청이 도착한 것을 확인한 뒤 시험이 놓아 줄 때까지 붙잡혀 있다.
       * 기록 제한은 시험 시계 위라 아직 지나지 않았으므로 그 답은 읽힌다.
       */
      const heldRead = (step: Step): Step => ({
        ...step,
        holdUntil: "record",
      });
      /** 기록 요청이 도착하자마자 붙잡아 둔 답을 놓는다. */
      const releaseRead = async (t: Awaited<ReturnType<typeof steerOnce>>) => {
        await t.arrived("thread/read", 1, { run: t.run });
        t.release("record");
      };

      it("takes the steer as accepted when the conversation record holds its message number", async () => {
        const t = await steerOnce({
          read: thenCompletes(heldRead(recordWith(null, messageId))),
        });
        await releaseRead(t);
        expect(await folders.within(t.steered(), "CODEX_STEER")).toBe(
          "accepted"
        );
        expect(
          (await folders.within(t.run, "PROVIDER_EXECUTE")).stopReason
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
      });

      it("takes it as accepted when the number appears more than once", async () => {
        const t = await steerOnce({
          read: thenCompletes(recordWith(messageId, messageId)),
        });
        expect(await folders.within(t.steered(), "CODEX_STEER")).toBe(
          "accepted"
        );
        expect(
          (await folders.within(t.run, "PROVIDER_EXECUTE")).stopReason
        ).toBe("completed");
      });

      const unknownCases: [string, Step][] = [
        ["holds no such message", recordWith(null)],
        ["holds only another message's number", recordWith("message-other")],
        ["is refused", { error: { code: -32600, message: "no" } }],
        ["is not a record", { result: { thread: { id: "thread-new" } } }],
      ];
      it.each(unknownCases)(
        "keeps the delivery unknown when the record %s",
        async (_case, read) => {
          // 기록 답도 요청이 도착한 뒤에야 놓아, 기록 제한이 다 되어 답을 읽지 못한 것이 아니다.
          const t = await steerOnce({ read: thenCompletes(heldRead(read)) });
          await releaseRead(t);
          expect(await folders.rejection(t.steered(), "CODEX_STEER")).toEqual(
            failureOf(ProtocolTimeout)
          );
          expect(
            (await folders.within(t.run, "PROVIDER_EXECUTE")).stopReason
          ).toBe("completed");
        }
      );

      it("leaves why the record could not be read when the delivery stays unknown", async () => {
        const warned = watchDiagnostics(folders, "warn");
        const t = await steerOnce({
          read: thenCompletes(
            heldRead({ error: { code: -32600, message: "no" } })
          ),
        });
        await releaseRead(t);
        expect(await folders.rejection(t.steered(), "CODEX_STEER")).toEqual(
          failureOf(ProtocolTimeout)
        );
        expect(
          (await folders.within(t.run, "PROVIDER_EXECUTE")).stopReason
        ).toBe("completed");
        expect(warned.seen()).toEqual([
          { event: "codex.thread-record-unread", cause: "REQUEST_REJECTED" },
        ]);
      });

      it("keeps the delivery unknown, within both limits, when the record read goes unanswered", async () => {
        // The turn only ends once the test lets the read go, after both limits.
        const t = await steerOnce({
          read: thenCompletes({ silent: true, holdUntil: "turn-ends" }),
        });
        await t.arrived("thread/read", 1, { run: t.run });
        // The steer limit has run out; the record limit runs out now. Nothing else moves the clock, so settling here is
        // settling within the two limits.
        t.clock.advance(limits.steerRecord);
        expect(await folders.rejection(t.steered(), "CODEX_STEER")).toEqual(
          failureOf(ProtocolTimeout)
        );
        t.release("turn-ends");
        expect(
          (await folders.within(t.run, "PROVIDER_EXECUTE")).stopReason
        ).toBe("completed");
      });

      it("does not read the record when the program refuses the steer", async () => {
        const t = await steerOnce({
          steer: thenCompletes({ error: { code: -32600, message: "no" } }),
        });
        expect(await folders.within(t.steered(), "CODEX_STEER")).toBe(
          "rejected"
        );
        expect(
          (await folders.within(t.run, "PROVIDER_EXECUTE")).stopReason
        ).toBe("completed");
        expect(await t.methods()).not.toContain("thread/read");
      });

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
          await t.arrived("thread/read", 1, { run: t.run });
          if (ending === "cancel") cancel.abort();
          // The record limit never runs out on the test clock, so settling at all is stopping at once.
          expect(await folders.rejection(t.steered(), "CODEX_STEER")).toEqual(
            failureOf(ProtocolTimeout)
          );
          if (ending === "cancel") t.release("after-cancel");
          const result = await folders.within(t.run, "PROVIDER_EXECUTE");
          expect(result.stopReason).toBe(
            ending === "cancel" ? "cancelled" : "failed"
          );
          await t.allEnded();
        }
      );
    });

    it.each([
      { code: -32600, message: "not found" },
      // 거절의 글에 되돌아온 모델 이름은 로그인 문제가 아니다.
      { code: -32602, message: "Unknown model: authentication-test" },
    ])(
      "starts one new thread only when the program refuses the old one with $message, with the usage counted from zero",
      async (error) => {
        const t = await scripted({
          "thread/resume": [{ error }],
          "thread/start": [thread],
          "turn/start": [turnThatCompletes("thread-new")],
        });
        const w = watch();
        const result = await folders.within(
          t.provider.adapter.execute(resumed(), w.control()),
          "PROVIDER_EXECUTE"
        );
        expect(result.stopReason).toBe("completed");
        expect(result.nextSession?.id).toBe("thread-new");
        expect(result.usage).toEqual({
          inputTokens: 4,
          outputTokens: 2,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          costUsd: null,
        });
        expect(w.progress).toEqual([
          "이전 세션을 이어 갈 수 없어 새 세션으로 시작합니다.",
          "프로바이더가 작업을 시작했습니다.",
        ]);
        expect(await t.methods()).toEqual([
          "initialize",
          "initialized",
          "thread/resume",
          "thread/start",
          "turn/start",
        ]);
      }
    );

    describe.each([
      ["no id", undefined],
      ["an empty id", ""],
      ["an id that is not a text", 7],
    ])("when the program answers with %s", (_case, id) => {
      it.each(["thread/start", "thread/resume"])(
        "starts no turn after %s",
        async (method) => {
          const t = await scripted({
            [method]: [{ result: { thread: { id } } }],
            "turn/start": [turnThatCompletes(String(id))],
          });
          const w = watch();
          const result = await folders.within(
            t.provider.adapter.execute(
              method === "thread/resume" ? resumed() : request(),
              w.control()
            ),
            "PROVIDER_EXECUTE"
          );
          expect(result).toMatchObject({
            stopReason: "failed",
            nextSession: null,
          });
          expect(await t.methods()).toEqual([
            "initialize",
            "initialized",
            method,
          ]);
        }
      );

      it("does not follow a turn it cannot name", async () => {
        const t = await scripted({
          "thread/start": [thread],
          // 번호를 글로 바꿔 쓰면 이 끝을 그 턴의 완료로 읽는다.
          "turn/start": [
            {
              result: { turn: { id } },
              frames: [
                {
                  method: "turn/completed",
                  params: {
                    threadId: "thread-new",
                    turn: { id: String(id), status: "completed" },
                  },
                },
              ],
            },
          ],
        });
        const w = watch();
        const result = await folders.within(
          t.provider.adapter.execute(request(), w.control()),
          "PROVIDER_EXECUTE"
        );
        expect(result.stopReason).toBe("failed");
        expect(w.progress).toEqual([]);
        expect(await t.methods()).toEqual([
          "initialize",
          "initialized",
          "thread/start",
          "turn/start",
        ]);
      });
    });

    describe.each(["Authentication required", "Please log in to continue"])(
      "when the program refuses a request with %j",
      (message) => {
        const refused = { error: { code: -32600, message } };
        it.each([
          ["initialize", [], request()],
          ["thread/start", ["initialized"], request()],
          ["thread/resume", ["initialized"], resumed()],
          ["turn/start", ["initialized", "thread/start"], request()],
        ])("needs a login after %s", async (method, between, asked) => {
          const t = await scripted({
            "thread/start": [thread],
            [method]: [refused],
          });
          const result = await folders.within(
            t.provider.adapter.execute(asked, watch().control()),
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
          // 거절된 요청이 마지막이다: 새 세션으로 다시 시작하지 않는다.
          expect(await t.methods()).toEqual([
            ...(method === "initialize" ? [] : ["initialize"]),
            ...between,
            method,
          ]);
        });
      }
    );

    it("tries the new thread only once when it is refused too", async () => {
      const refused = { error: { code: -32600, message: "no" } };
      const t = await scripted({
        "thread/resume": [refused],
        "thread/start": [refused],
      });
      const w = watch();
      const result = await folders.within(
        t.provider.adapter.execute(resumed(), w.control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("failed");
      expect(await t.methods()).toEqual([
        "initialize",
        "initialized",
        "thread/resume",
        "thread/start",
      ]);
      expect(w.progress).toEqual([
        "이전 세션을 이어 갈 수 없어 새 세션으로 시작합니다.",
      ]);
    });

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
        const running = t.provider.adapter.execute(resumed(), w.control());
        await t.arrived("initialize", 1, { run: running });
        t.release("handshake");
        await t.arrived("thread/resume", 1, { run: running });
        // Only the unanswered resume runs out its limit, and fails only then. The one that ends with the program must fail
        // without it.
        if (!("exit" in step)) {
          clock.advance(1_999);
          expect(clock.scheduled()).toEqual([2_000]);
          clock.advance(1);
        }
        const result = await folders.within(running, "PROVIDER_EXECUTE");
        w.returned();
        expect(result.stopReason).toBe("failed");
        expect(await t.methods()).toEqual([
          "initialize",
          "initialized",
          "thread/resume",
        ]);
        expect(w.progress).toEqual([]);
        await t.allEnded();
      }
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
        const running = t.provider.adapter.execute(
          resumed(),
          w.control(cancel.signal)
        );
        await t.arrived(method, 1, { run: running });
        cancel.abort();
        const result = await folders.within(running, "PROVIDER_EXECUTE");
        w.returned();
        expect(result.stopReason).toBe("cancelled");
        const methods = await t.methods();
        expect(methods.at(-1)).toBe(method);
        expect(methods).not.toContain("thread/start");
        expect(methods).not.toContain("turn/start");
        expect(w.progress).toEqual([]);
        await t.allEnded();
        expect(w.late()).toBe(0);
      }
    );

    // 취소하면 곧 연결을 닫으므로 그 중단 요청의 답은 받을 수 없다.
    it("sends the running turn an interrupt when cancelled and ends without waiting for its answer", async () => {
      const t = await scripted({
        "thread/resume": [{ result: { thread: { id: "thread-old" } } }],
        "turn/start": [{ result: { turn: { id: "turn-one" } } }],
        "turn/interrupt": [{ silent: true }],
      });
      const turnStarted = folders.signal();
      const w = watch((activity) => {
        // 이 장면은 이전 스레드를 이어 가므로 제품의 첫 progress는 턴의 답을 받은 뒤에 온다.
        // 새 세션으로 시작합니다 안내는 이어 가기가 실패할 때만 나온다.
        const { type } = activity as { type: string };
        if (type === "progress") turnStarted.fire();
      });
      const cancel = new AbortController();
      const running = t.provider.adapter.execute(
        resumed(),
        w.control(cancel.signal)
      );
      await t.arrived("turn/start", 1, { run: running });
      // 중단 요청에는 턴 id가 필요하고, 요청이 프로그램에 닿은 것만으로는 제품이 그 id를 알지 못한다.
      await folders.wait(turnStarted.arrived, "CODEX_TURN_STARTED", {
        unless: running,
      });
      cancel.abort();
      const result = await folders.within(running, "PROVIDER_EXECUTE");
      w.returned();
      expect(result.stopReason).toBe("cancelled");
      await t.allEnded();
      expect((await t.sent()).at(-1)).toEqual({
        id: 4,
        method: "turn/interrupt",
        params: { threadId: "thread-old", turnId: "turn-one" },
      });
    });
  });
});
