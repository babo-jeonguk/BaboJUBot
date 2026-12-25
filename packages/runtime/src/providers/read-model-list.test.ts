import { describe, expect, it, vi } from "vitest";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { failureOf, ownedSpy, testFolders } from "@babojubot/process/testing";
import { ModelListFailure } from "./model-list-failure.ts";
import { readModelList } from "./read-model-list.ts";
import { loggedDiagnostics } from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 가짜 프로그램에 물은 목록 조회 하나가 끝나기까지. */
    MODEL_LIST_READ: Record<string, never>;
    /** 조회가 가짜 프로그램을 닫기까지. */
    MODEL_LIST_CLOSED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });
const models = [{ id: "one", label: "One" }];

/** `close`를 부르면 `closing`을 하고 끝나는 프로그램. */
const programEnding = (
  end: { ended: boolean; leftOutside?: true; causes: string[] },
  closing: () => void = () => {}
) => {
  const { promise, resolve } = Promise.withResolvers<typeof end>();
  return {
    done: promise,
    close: () => {
      closing();
      resolve(end);
    },
  };
};
const outcomeOf = (listing: () => Promise<unknown>) =>
  owner.step("MODEL_LIST_READ", () =>
    listing().then(
      (listed) => ({ listed }),
      (error: unknown) => ({ error })
    )
  );
const confirmed = { ended: true, causes: [] };
const unconfirmed = {
  ended: false,
  causes: ["TREE_LEFT"],
};
const aborted = {
  error: failureOf(ModelListFailure, { code: "ABORTED" }),
};

describe("reading a model list", () => {
  it("reads the answer only after the program's output ended", async () => {
    const order: string[] = [];
    const closed = owner.signal();
    const end = Promise.withResolvers<typeof confirmed>();
    const listing = awaitedLater(
      owner.step("MODEL_LIST_READ", () =>
        readModelList(
          "Test",
          new AbortController().signal,
          () => ({
            done: end.promise,
            close: () => {
              order.push("closed");
              closed.fire();
            },
          }),
          async () => () => {
            order.push("read");
            return models;
          }
        )
      )
    );
    await owner.wait(closed.arrived, "MODEL_LIST_CLOSED");
    order.push("ended");
    end.resolve(confirmed);
    expect(await listing).toEqual(models);
    expect(order).toEqual(["closed", "ended", "read"]);
  });

  it("starts no program once cancelled", async () => {
    const open = vi.fn(() => programEnding(confirmed));
    expect(
      await outcomeOf(() =>
        readModelList("Test", AbortSignal.abort(), open, async () => () => [])
      )
    ).toEqual(aborted);
    expect(open).not.toHaveBeenCalled();
  });

  it("drops the list when cancelled during cleanup", async () => {
    const cancel = new AbortController();
    expect(
      await outcomeOf(() =>
        readModelList(
          "Test",
          cancel.signal,
          () => programEnding(confirmed, () => cancel.abort()),
          async () => () => models
        )
      )
    ).toEqual(aborted);
  });

  it("keeps the failure that came before a cancel", async () => {
    const cancel = new AbortController();
    const shape = new ModelListFailure({ code: "CATALOG_SHAPE" }, "shape");
    expect(
      await outcomeOf(() =>
        readModelList(
          "Test",
          cancel.signal,
          () => programEnding(confirmed, () => cancel.abort()),
          () => Promise.reject(shape)
        )
      )
    ).toEqual({ error: shape });
  });

  it("keeps the list when what is left is only outside the program's group", async () => {
    expect(
      await outcomeOf(() =>
        readModelList(
          "Test",
          new AbortController().signal,
          () => programEnding({ ...unconfirmed, leftOutside: true }),
          async () => () => models
        )
      )
    ).toEqual({ listed: models });
  });

  it("fails when the end of the program is not confirmed, and only logs it after another failure", async () => {
    const warned = ownedSpy(owner, () => vi.spyOn(console, "warn"));
    const read = (ask: () => Promise<() => typeof models>) =>
      outcomeOf(() =>
        readModelList(
          "Test",
          new AbortController().signal,
          () => programEnding(unconfirmed),
          ask
        )
      );
    expect(await read(async () => () => models)).toEqual({
      error: failureOf(ModelListFailure, {
        code: "CLEANUP_FAILED",
        causes: ["TREE_LEFT"],
      }),
    });
    expect(warned).not.toHaveBeenCalled();
    const shape = new ModelListFailure({ code: "SESSION_LIST_SHAPE" }, "shape");
    expect(
      await read(async () => () => {
        throw shape;
      })
    ).toEqual({ error: shape });
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      {
        event: "provider.model-probe-not-ended",
        fields: { provider: "Test", causes: ["TREE_LEFT"] },
        cause: "CLEANUP_FAILED",
      },
    ]);
  });
});
