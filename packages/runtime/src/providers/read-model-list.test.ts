import { describe, expect, it, vi } from "vitest";
import { failureOf, ownedSpy, testFolders } from "@babojubot/process/testing";
import { ModelListFailure } from "./model-list-failure.ts";
import { readModelList } from "./read-model-list.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 가짜 프로그램에 물은 목록 조회 하나가 끝나기까지. */
    MODEL_LIST_READ: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });
const models = [{ id: "one", label: "One" }];

/** `close`를 부르면 `closing`을 하고 끝나는 프로그램. */
const programEnding = (
  end: { ended: boolean; causes: string[] },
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
const unconfirmed = { ended: false, causes: ["TREE_LEFT"] };
const aborted = {
  error: failureOf(ModelListFailure, { code: "ABORTED" }),
};

describe("reading a model list", () => {
  it("reads the answer only after the program's output ended", async () => {
    const order: string[] = [];
    expect(
      await owner.step("MODEL_LIST_READ", () =>
        readModelList(
          "Test",
          new AbortController().signal,
          () => programEnding(confirmed, () => order.push("closed")),
          async () => () => {
            order.push("read");
            return models;
          }
        )
      )
    ).toEqual(models);
    expect(order).toEqual(["closed", "read"]);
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
    expect(warned.mock.calls).toEqual([
      ["[provider] the Test model probe cleanup failed (TREE_LEFT)"],
    ]);
  });
});
