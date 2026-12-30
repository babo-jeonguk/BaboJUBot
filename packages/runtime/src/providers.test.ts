import { realClock, type Clock } from "@babojubot/process";
import type { ModelOption, ProviderConnection } from "@babojubot/contracts";
import { describe, expect, it } from "vitest";
import {
  createFakeProvider,
  createFakeProviders,
  createModelLists,
  modelListFetchLimitMs,
  modelListFreshMs,
  modelListWaitMs,
} from "./providers.ts";
import { testFolders } from "@babojubot/process/testing";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { watchDiagnostics, manualClock } from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 맡긴 모델 목록 요청이 답하기까지. */
    PROVIDER_MODELS: Record<string, never>;
    /** 뒤에서 다시 받는 모델 목록 요청이 시작되기까지. */
    PROVIDER_MODELS_REFRESH: Record<string, never>;
    /** 시한이 지난 목록 요청이 실제로 취소되기까지. */
    PROVIDER_MODELS_ABORTED: Record<string, never>;
    /** 시한이 지난 목록 요청의 실패가 로그에 남기까지. */
    PROVIDER_MODELS_LOGGED: Record<string, never>;
    /** 목록 요청의 기다림 시한이 걸리기까지. */
    PROVIDER_MODELS_WAIT_LIMIT: Record<string, never>;
    /** 목록 받기의 시한과, 기다리는 요청이 있으면 그 시한이 걸리기까지. */
    PROVIDER_MODELS_LIMITS_SET: Record<string, never>;
  }
}

// 시험이 붙잡은 목록 받기(gate)와 기다리는 신호는 시험마다의 소유자가 맡는다: 본문이 풀지 못하고 실패해도 정리의 첫 동기 단계가 연다.
const owner = testFolders({ tier: "quick" });

/** 시계 하나로 목록을 맡은 소유자. 그것에 묻는 일은 모두 `PROVIDER_MODELS` 단계다. */
function modelLists(clock: Clock = realClock) {
  const lists = createModelLists(clock);
  return (connection: ProviderConnection, options?: { fresh?: boolean }) =>
    owner.step("PROVIDER_MODELS", () => lists(connection, options));
}

describe("fake provider connections", () => {
  it("names each connection apart and gives each its own fixed models", () => {
    expect(
      createFakeProviders(2).map(({ id, label, models }) => ({
        id,
        label,
        models: models.map((model) => model.id),
      }))
    ).toEqual([
      {
        id: "fake",
        label: "가짜 프로바이더",
        models: ["fake-mini", "fake-max"],
      },
      {
        id: "fake-2",
        label: "가짜 프로바이더 2",
        models: ["fake-2-mini", "fake-2-max"],
      },
    ]);
  });
});

describe("model lists", () => {
  const base = createFakeProvider();
  const fixed = base.models;
  const offline = () => new Error("offline");
  const failingFetch = (): Promise<never> => Promise.reject(offline());
  const listed = (models: readonly ModelOption[]) => ({
    kind: "listed",
    models,
  });

  it("uses the fetched list, and falls back to the fixed list when fetching fails, times out or comes back empty", async () => {
    const models = modelLists();
    const fetched = [{ id: "live-1", label: "받아 온 모델" }];
    expect(await models({ ...base, listModels: async () => fetched })).toEqual(
      listed(fetched)
    );
    expect(await models(base)).toEqual(listed(fixed));
    const attempts: string[] = [];
    expect(
      await models({
        ...base,
        listModels: async () => {
          attempts.push("failed");
          return failingFetch();
        },
      })
    ).toEqual(listed(fixed));
    let empty = true;
    const connection = {
      ...base,
      listModels: async () => {
        attempts.push(empty ? "empty" : "filled");
        return empty ? [] : fetched;
      },
    };
    expect(await models(connection)).toEqual(listed(fixed));
    empty = false;
    expect(await models(connection, { fresh: true })).toEqual(listed(fetched));
    expect(attempts).toEqual(["failed", "empty", "filled"]);
  });

  it("tells a confirmed empty list from a list it could not get, when it has nothing else to show", async () => {
    const models = modelLists();
    const without = { ...base, models: [] };
    expect(await models({ ...without, listModels: async () => [] })).toEqual({
      kind: "empty",
    });
    expect(
      await models({
        ...without,
        listModels: failingFetch,
      })
    ).toEqual({ kind: "unavailable" });
    expect(await models(without)).toEqual({ kind: "unavailable" });
  });

  it("calls the list unavailable while the answer is still missing at the wait limit", async () => {
    const clock = manualClock();
    const models = modelLists(clock);
    const late = owner.gate();
    const listing = awaitedLater(
      models({
        ...base,
        models: [],
        listModels: async () => {
          await late.wait(new AbortController().signal);
          return [];
        },
      })
    );
    await owner.step("PROVIDER_MODELS_WAIT_LIMIT", () =>
      clock.whenScheduled(modelListWaitMs)
    );
    clock.advance(modelListWaitMs);
    expect(await listing).toEqual({ kind: "unavailable" });
    late.open();
  });

  it.each([
    ["fails", failingFetch],
    ["comes back empty", () => Promise.resolve([])],
  ])("keeps the list it had when a new fetch %s", async (_name, next) => {
    const models = modelLists();
    const fetched = [{ id: "live-1", label: "모델" }];
    let calls = 0;
    const connection = {
      ...base,
      models: [],
      listModels: () => (++calls === 1 ? Promise.resolve(fetched) : next()),
    };
    await models(connection);
    expect(await models(connection, { fresh: true })).toEqual(listed(fetched));
    expect(calls).toBe(2);
  });

  it("shows the ID when a program gives a model no usable name, so one row cannot break the whole list", async () => {
    const models = modelLists();
    const shown = await models({
      ...base,
      listModels: async () => [
        { id: "empty", label: "" },
        { id: "blank", label: "   " },
        { id: "named", label: "이름 있음" },
      ],
    });
    expect(shown).toEqual(
      listed([
        { id: "empty", label: "empty" },
        { id: "blank", label: "blank" },
        { id: "named", label: "이름 있음" },
      ])
    );
  });

  // 계약(`modelIdSchema`)이 받지 않는 ID다. 한 행만 있어도 화면이 목록 전체를 읽지 못한다.
  const unusable = ["", "   ", "m".repeat(201)].map((id) => ({
    id,
    label: "이름",
  }));

  it("leaves out models whose ID the contract refuses, and keeps the rest", async () => {
    const models = modelLists();
    const longest = { id: "m".repeat(200), label: "가장 긴 ID" };
    const shown = await models({
      ...base,
      listModels: async () => [
        ...unusable,
        longest,
        { id: " spaced ", label: "" },
      ],
    });
    expect(shown).toEqual(listed([longest, { id: "spaced", label: "spaced" }]));
  });

  it("calls the list unavailable, not empty, when every model it got is unusable", async () => {
    const models = modelLists();
    const warned = watchDiagnostics(owner, "warn");
    expect(
      await models({
        ...base,
        models: [],
        listModels: async () => unusable,
      })
    ).toEqual({ kind: "unavailable" });
    expect(warned.seen()).toEqual([
      {
        event: "providers.model-list-unavailable",
        fields: { connectionId: "fake" },
        cause: "NO_MODELS",
      },
    ]);
  });

  it("answers from the fixed list when the wait runs out, then uses the list that arrives late", async () => {
    const fetched = [{ id: "live-1", label: "받아 온 모델" }];
    let calls = 0;
    // The list arrives only when the test lets it, so the wait surely runs out first however slow the machine is.
    const late = owner.gate();
    const connection = {
      ...base,
      listModels: async () => {
        calls++;
        await late.wait(new AbortController().signal);
        return fetched;
      },
    };
    const clock = manualClock();
    const models = modelLists(clock);
    const first = awaitedLater(models(connection));
    await owner.step("PROVIDER_MODELS_WAIT_LIMIT", () =>
      clock.whenScheduled(modelListWaitMs)
    );
    clock.advance(modelListWaitMs);
    expect(await first).toEqual(listed(fixed));
    late.open();
    // 받은 목록의 신선함도 같은 시계로 잰다.
    const later = () => models(connection);
    expect(await later()).toEqual(listed(fetched));
    expect(await later()).toEqual(listed(fetched));
    expect(calls).toBe(1);
  });

  it("shares one fetch between callers and does not fetch again while the list is fresh", async () => {
    const models = modelLists();
    const fetched = [{ id: "live-1", label: "받아 온 모델" }];
    let calls = 0;
    const connection = {
      ...base,
      listModels: async () => {
        calls++;
        return fetched;
      },
    };
    await Promise.all([models(connection), models(connection)]);
    await models(connection);
    expect(calls).toBe(1);
  });

  it("answers at once from an old list and refreshes it behind the caller", async () => {
    let version = 1;
    let calls = 0;
    const started = owner.signal();
    const released = owner.gate();
    const connection = {
      ...base,
      listModels: () => {
        calls++;
        if (calls === 1)
          return Promise.resolve([{ id: `live-${version}`, label: "모델" }]);
        started.fire();
        return released
          .wait(new AbortController().signal)
          .then(() => [{ id: `live-${version}`, label: "모델" }]);
      },
    };
    // 붙잡은 받기가 제 시한에 끝나지 않게 시계는 목록이 낡을 만큼만 움직인다.
    const clock = manualClock();
    const list = modelLists(clock);
    const models = (fresh = false) => list(connection, { fresh });
    expect(await models()).toEqual(listed([{ id: "live-1", label: "모델" }]));
    clock.advance(modelListFreshMs);
    version = 2;
    expect(await models()).toEqual(listed([{ id: "live-1", label: "모델" }]));
    await owner.wait(started.arrived, "PROVIDER_MODELS_REFRESH");
    await owner.step("PROVIDER_MODELS_LIMITS_SET", () =>
      clock.whenScheduled(modelListFetchLimitMs)
    );
    released.open();
    expect(await models(true)).toEqual(
      listed([{ id: "live-2", label: "모델" }])
    );
    expect(await models()).toEqual(listed([{ id: "live-2", label: "모델" }]));
    expect(calls).toBe(2);
  });

  // 시계마다 0의 자리가 다르다. 남의 시계로 적은 시각과 견주면 낡은 목록이 새것으로 보인다.
  it("keeps nothing of the lists that another owner fetched on its own clock", async () => {
    const ahead = manualClock();
    ahead.advance(modelListFreshMs);
    let calls = 0;
    const connection = {
      ...base,
      listModels: async () => [{ id: `live-${++calls}`, label: "모델" }],
    };
    expect(await modelLists(ahead)(connection)).toEqual(
      listed([{ id: "live-1", label: "모델" }])
    );
    expect(await modelLists(manualClock())(connection)).toEqual(
      listed([{ id: "live-2", label: "모델" }])
    );
  });

  it("waits for a new list when the caller asks for a fresh one", async () => {
    const models = modelLists();
    let version = 1;
    const connection = {
      ...base,
      listModels: async () => [{ id: `live-${version}`, label: "모델" }],
    };
    await models(connection);
    version = 2;
    expect(await models(connection)).toEqual(
      listed([{ id: "live-1", label: "모델" }])
    );
    expect(await models(connection, { fresh: true })).toEqual(
      listed([{ id: "live-2", label: "모델" }])
    );
    expect(await models(connection)).toEqual(
      listed([{ id: "live-2", label: "모델" }])
    );
  });

  it("stops a fetch that outlives its limit", async () => {
    const clock = manualClock();
    const models = modelLists(clock);
    const aborted = owner.signal();
    const stopped = new Error("stopped");
    const warned = watchDiagnostics(owner, "warn");
    let started = false;
    const connection = {
      ...base,
      listModels: (signal: AbortSignal) => {
        started = true;
        return new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => {
            aborted.fire();
            reject(stopped);
          })
        );
      },
    };
    const listing = awaitedLater(models(connection));
    expect(started).toBe(true);
    // 답을 기다리는 시한이 먼저 지나 고정 목록으로 답하고, 받기는 제 시한까지 돈다.
    await owner.step("PROVIDER_MODELS_LIMITS_SET", () =>
      clock.whenOnlyScheduled(modelListFetchLimitMs, modelListWaitMs)
    );
    clock.advance(modelListWaitMs);
    expect(await listing).toEqual(listed(fixed));
    const logged = warned.next();
    clock.advance(modelListFetchLimitMs - modelListWaitMs);
    await owner.wait(aborted.arrived, "PROVIDER_MODELS_ABORTED");
    await owner.wait(logged, "PROVIDER_MODELS_LOGGED");
    expect(warned.seen()).toEqual([
      {
        event: "providers.model-list-unavailable",
        fields: { connectionId: "fake" },
        cause: "TIMED_OUT",
      },
    ]);
  });
});
