import { describe, expect, it } from "vitest";
import { exactlyOne, RowCountBroken } from "./exactly-one.ts";

const use = { operation: "count runs", entity: "count", id: "org-1" };

describe("exactlyOne", () => {
  it("gives the only row, whatever its columns hold", () => {
    expect(exactlyOne([{ n: 0 }], use)).toEqual({ n: 0 });
    expect(exactlyOne([{ n: null }], use)).toEqual({ n: null });
  });

  it("fails with what was read when there is no row or more than one", () => {
    for (const rows of [[], [{ n: 1 }, { n: 2 }]]) {
      let failure: unknown;
      try {
        exactlyOne(rows, use);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(RowCountBroken);
      expect(failure).toMatchObject({
        code: "INVARIANT_BROKEN",
        use,
        actual: rows.length,
      });
    }
  });
});
