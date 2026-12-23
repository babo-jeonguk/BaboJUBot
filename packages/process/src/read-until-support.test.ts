import { describe, expect, it } from "vitest";
import { realClock } from "./clock.ts";
import { failureOf, sameAs } from "./failure-of-support.ts";
import { readUntil } from "./read-until-support.ts";
import { TestResourceFailure } from "./resource-owner-failure.ts";
import { testFolders } from "./test-folders.ts";
import { testedRoundsOn } from "./tiered-owner-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 되풀이해 읽은 값이 기다린 상태가 되기까지. */
    READ_UNTIL_SETTLED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

describe("reading again until a value settles", () => {
  it("answers with the first settled value after reads that were not yet settled", async () => {
    const reads = ["checking", "checking", "blocked"];
    await expect(
      readUntil(
        owner,
        "READ_UNTIL_SETTLED",
        async () => reads.shift()!,
        (state) => state === "blocked"
      )
    ).resolves.toBe("blocked");
    expect(reads).toEqual([]);
  });

  // 읽기의 실패는 본문이 받을 수 없는 단계의 실패라, 회차의 정리가 그 원인을 받지 않은 실패로 다시 알린다.
  it("ends with the first failed read as its cause, without reading again", async () => {
    const rounds = testedRoundsOn(owner, realClock, "quick");
    const unreadable = new SyntaxError("the first answer was not JSON");
    let reads = 0;
    await expect(
      readUntil(
        rounds.owner,
        "READ_UNTIL_SETTLED",
        async () => {
          reads++;
          if (reads === 1) throw unreadable;
          return "blocked";
        },
        (state) => state === "blocked"
      )
    ).rejects.toBe(unreadable);
    expect(reads).toBe(1);
    await expect(rounds.finish("failed")).rejects.toEqual(
      failureOf(TestResourceFailure, {
        detail: { code: "UNRECEIVED_FAILURE", what: "READ_UNTIL_SETTLED" },
        cause: sameAs(unreadable),
      })
    );
  });
});
