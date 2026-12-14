import { describe, expect, it, vi } from "vitest";
import { ownedSpy } from "./resource-owner-support.ts";
import { manualClock } from "./test-support.ts";
import { tieredRoundsOn } from "./tiered-owner-support.ts";

const opened = () => {
  const rounds = tieredRoundsOn(manualClock(), "quick");
  rounds.open();
  return rounds;
};

describe("ownedSpy", () => {
  it("restores the spied method after what was acquired later is released", async () => {
    const rounds = opened();
    const target = { greet: () => "real" };
    const seen: string[] = [];
    ownedSpy(rounds.owner, () => vi.spyOn(target, "greet")).mockReturnValue(
      "spied"
    );
    rounds.owner.own(async () => {
      seen.push(target.greet());
    });
    await rounds.finish("passed");
    expect(seen).toEqual(["spied"]);
    expect(target.greet()).toBe("real");
  });

  it("leaves nothing to restore when making the spy throws", async () => {
    const rounds = opened();
    const failure = new Error("cannot spy");
    let caught: unknown;
    try {
      ownedSpy(rounds.owner, () => {
        throw failure;
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(failure);
    await rounds.finish("passed");
  });
});
