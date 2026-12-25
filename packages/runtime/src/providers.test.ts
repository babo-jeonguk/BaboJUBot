import type { ModelOption } from "@babojubot/contracts";
import { describe, expect, it, vi } from "vitest";
import { createFakeProviders, listProviderModels } from "./providers.ts";
import { ownedSpy, testFolders } from "@babojubot/process/testing";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import {
  loggedDiagnostics,
  manualClock,
} from "@babojubot/process/test-support";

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
    /** 목록 요청의 기다림과 받기 시한이 걸리기까지. */
    PROVIDER_MODELS_LIMITS_SET: Record<string, never>;
  }
}

// 시험이 붙잡은 목록 받기(gate)와 기다리는 신호는 시험마다의 소유자가 맡는다: 본문이 풀지 못하고 실패해도 정리의 첫 동기 단계가 연다.
const owner = testFolders({ tier: "quick" });

const fetchModels = (connection: Parameters<typeof listProviderModels>[0]) =>
  owner.step("PROVIDER_MODELS", () => listProviderModels(connection));

describe("fake provider connections", () => {
  it("names each connection apart and gives each its own fixed models", () => {
    const [first, second] = createFakeProviders(2);
    expect([first!.id, first!.label]).toEqual(["fake", "가짜 프로바이더"]);
    expect([second!.id, second!.label]).toEqual([
      "fake-2",
      "가짜 프로바이더 2",
    ]);
    expect(first!.models.map((m) => m.id)).toEqual(["fake-mini", "fake-max"]);
    expect(second!.models.map((m) => m.id)).toEqual([
      "fake-2-mini",
      "fake-2-max",
    ]);
  });
});

describe("listProviderModels", () => {
  const [base] = createFakeProviders(1);
  const fixed = base!.models;
  const listed = (models: readonly ModelOption[]) => ({
    kind: "listed",
    models,
  });

  it("uses the fetched list, and falls back to the fixed list when fetching fails, times out or comes back empty", async () => {
    const fetched = [{ id: "live-1", label: "받아 온 모델" }];
    expect(
      await owner.step("PROVIDER_MODELS", () =>
        listProviderModels({ ...base!, listModels: async () => fetched })
      )
    ).toEqual(listed(fetched));
    expect(await fetchModels(base!)).toEqual(listed(fixed));
    const attempts: string[] = [];
    expect(
      await owner.step("PROVIDER_MODELS", () =>
        listProviderModels({
          ...base!,
          listModels: async () => {
            attempts.push("failed");
            throw new Error("offline");
          },
        })
      )
    ).toEqual(listed(fixed));
    let empty = true;
    const connection = {
      ...base!,
      listModels: async () => {
        attempts.push(empty ? "empty" : "filled");
        return empty ? [] : fetched;
      },
    };
    expect(await fetchModels(connection)).toEqual(listed(fixed));
    empty = false;
    expect(
      await owner.step("PROVIDER_MODELS", () =>
        listProviderModels(connection, { fresh: true })
      )
    ).toEqual(listed(fetched));
    expect(attempts).toEqual(["failed", "empty", "filled"]);
  });

  it("tells a confirmed empty list from a list it could not get, when it has nothing else to show", async () => {
    const without = { ...base!, models: [] };
    expect(
      await fetchModels({ ...without, listModels: async () => [] })
    ).toEqual({ kind: "empty" });
    expect(
      await fetchModels({
        ...without,
        listModels: async () => {
          throw new Error("offline");
        },
      })
    ).toEqual({ kind: "unavailable" });
    expect(await fetchModels(without)).toEqual({ kind: "unavailable" });
  });

  it("calls the list unavailable while the answer is still missing at the wait limit", async () => {
    const clock = manualClock();
    const late = owner.gate();
    const listing = awaitedLater(
      owner.step("PROVIDER_MODELS", () =>
        listProviderModels(
          {
            ...base!,
            models: [],
            listModels: async () => {
              await late.wait(new AbortController().signal);
              return [];
            },
          },
          { clock, timeoutMs: 100, fetchLimitMs: 1_000 }
        )
      )
    );
    await owner.step("PROVIDER_MODELS_WAIT_LIMIT", () =>
      clock.whenScheduled(100)
    );
    clock.advance(100);
    expect(await listing).toEqual({ kind: "unavailable" });
    late.open();
  });

  it.each([
    ["fails", () => Promise.reject(new Error("offline"))],
    ["comes back empty", () => Promise.resolve([])],
  ])("keeps the list it had when a new fetch %s", async (_name, next) => {
    const fetched = [{ id: "live-1", label: "모델" }];
    let calls = 0;
    const connection = {
      ...base!,
      models: [],
      listModels: () => (++calls === 1 ? Promise.resolve(fetched) : next()),
    };
    await fetchModels(connection);
    expect(
      await owner.step("PROVIDER_MODELS", () =>
        listProviderModels(connection, { fresh: true })
      )
    ).toEqual(listed(fetched));
    expect(calls).toBe(2);
  });

  it("shows the ID when a program gives a model no usable name, so one row cannot break the whole list", async () => {
    const models = await owner.step("PROVIDER_MODELS", () =>
      listProviderModels({
        ...base!,
        listModels: async () => [
          { id: "empty", label: "" },
          { id: "blank", label: "   " },
          { id: "named", label: "이름 있음" },
        ],
      })
    );
    expect(models).toEqual(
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
    const longest = { id: "m".repeat(200), label: "가장 긴 ID" };
    const models = await fetchModels({
      ...base!,
      listModels: async () => [
        ...unusable,
        longest,
        { id: " spaced ", label: "" },
      ],
    });
    expect(models).toEqual(
      listed([longest, { id: "spaced", label: "spaced" }])
    );
  });

  it("calls the list unavailable, not empty, when every model it got is unusable", async () => {
    const warned = ownedSpy(owner, () => vi.spyOn(console, "warn"));
    expect(
      await fetchModels({
        ...base!,
        models: [],
        listModels: async () => unusable,
      })
    ).toEqual({ kind: "unavailable" });
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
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
      ...base!,
      listModels: async () => {
        calls++;
        await late.wait(new AbortController().signal);
        return fetched;
      },
    };
    const clock = manualClock();
    const limits = { clock, timeoutMs: 100, fetchLimitMs: 1_000 };
    const first = awaitedLater(
      owner.step("PROVIDER_MODELS", () =>
        listProviderModels(connection, limits)
      )
    );
    await owner.step("PROVIDER_MODELS_WAIT_LIMIT", () =>
      clock.whenScheduled(100)
    );
    clock.advance(100);
    expect(await first).toEqual(listed(fixed));
    late.open();
    // 받은 목록의 신선함도 같은 시계로 잰다.
    const later = () =>
      owner.step("PROVIDER_MODELS", () =>
        listProviderModels(connection, limits)
      );
    expect(await later()).toEqual(listed(fetched));
    expect(await later()).toEqual(listed(fetched));
    expect(calls).toBe(1);
  });

  it("shares one fetch between callers and does not fetch again while the list is fresh", async () => {
    const fetched = [{ id: "live-1", label: "받아 온 모델" }];
    let calls = 0;
    const connection = {
      ...base!,
      listModels: async () => {
        calls++;
        return fetched;
      },
    };
    await Promise.all([fetchModels(connection), fetchModels(connection)]);
    await fetchModels(connection);
    expect(calls).toBe(1);
  });

  it("answers at once from an old list and refreshes it behind the caller", async () => {
    let version = 1;
    let calls = 0;
    const started = owner.signal();
    const released = owner.gate();
    const connection = {
      ...base!,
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
    const options = { maxAgeMs: 0 };
    expect(
      await owner.step("PROVIDER_MODELS", () =>
        listProviderModels(connection, options)
      )
    ).toEqual(listed([{ id: "live-1", label: "모델" }]));
    version = 2;
    expect(
      await owner.step("PROVIDER_MODELS", () =>
        listProviderModels(connection, options)
      )
    ).toEqual(listed([{ id: "live-1", label: "모델" }]));
    await owner.wait(started.arrived, "PROVIDER_MODELS_REFRESH");
    released.open();
    expect(
      await owner.step("PROVIDER_MODELS", () =>
        listProviderModels(connection, { fresh: true })
      )
    ).toEqual(listed([{ id: "live-2", label: "모델" }]));
    expect(await fetchModels(connection)).toEqual(
      listed([{ id: "live-2", label: "모델" }])
    );
    expect(calls).toBe(2);
  });

  it("waits for a new list when the caller asks for a fresh one", async () => {
    let version = 1;
    const connection = {
      ...base!,
      listModels: async () => [{ id: `live-${version}`, label: "모델" }],
    };
    await fetchModels(connection);
    version = 2;
    expect(await fetchModels(connection)).toEqual(
      listed([{ id: "live-1", label: "모델" }])
    );
    expect(
      await owner.step("PROVIDER_MODELS", () =>
        listProviderModels(connection, { fresh: true })
      )
    ).toEqual(listed([{ id: "live-2", label: "모델" }]));
    expect(await fetchModels(connection)).toEqual(
      listed([{ id: "live-2", label: "모델" }])
    );
  });

  it("stops a fetch that outlives its limit", async () => {
    const clock = manualClock();
    const aborted = owner.signal();
    const logged = owner.signal();
    const warned = ownedSpy(owner, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => logged.fire());
    let started = false;
    const connection = {
      ...base!,
      listModels: (signal: AbortSignal) => {
        started = true;
        return new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => {
            aborted.fire();
            reject(new Error("stopped"));
          })
        );
      },
    };
    const listing = awaitedLater(
      owner.step("PROVIDER_MODELS", () =>
        listProviderModels(connection, {
          clock,
          timeoutMs: 100,
          fetchLimitMs: 1_000,
        })
      )
    );
    expect(started).toBe(true);
    // 답을 기다리는 시한이 먼저 지나 고정 목록으로 답하고, 받기는 제 시한까지 돈다.
    await owner.step("PROVIDER_MODELS_LIMITS_SET", () =>
      clock.whenOnlyScheduled(1_000, 100)
    );
    clock.advance(100);
    expect(await listing).toEqual(listed(fixed));
    clock.advance(900);
    await owner.wait(aborted.arrived, "PROVIDER_MODELS_ABORTED");
    await owner.wait(logged.arrived, "PROVIDER_MODELS_LOGGED");
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      {
        event: "providers.model-list-unavailable",
        fields: { connectionId: "fake" },
        cause: "TIMED_OUT",
      },
    ]);
  });
});
