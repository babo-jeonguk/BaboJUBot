import { describe, expect, it, vi } from "vitest";
import { ownedSpy } from "./resource-owner-support.ts";
import { manualClock } from "./test-support.ts";
import { testFolders } from "./test-folders.ts";
import { testedRoundsOn } from "./tiered-owner-support.ts";

// 시험 대상 회차를 본문이 닫지 못해도 이 파일 소유자의 정리가 닫는다.
const outer = testFolders({ tier: "quick" });
const opened = () => testedRoundsOn(outer, manualClock(), "quick");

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

  it("adds nothing to the cleanup length of a tiered owner", async () => {
    const rounds = opened();
    const target = { greet: () => "real" };
    ownedSpy(rounds.owner, () => vi.spyOn(target, "greet"));
    rounds.owner.acquire(
      () => "server",
      async () => undefined,
      "a server",
      {
        releaseCap: 260_000,
      }
    );
    await rounds.finish("passed");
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
