import { InvariantBroken } from "@babojubot/contracts";
import { describe, expect, it } from "vitest";
import { storedAuthor } from "./stored-author.ts";

const at = "research node node-1";

describe("storedAuthor", () => {
  it("reads an agent with both ids and anyone else with neither", () => {
    expect(
      storedAuthor({ author: "agent", agentId: "a", runId: "r" }, at)
    ).toEqual({ author: "agent", agentId: "a", runId: "r" });
    for (const author of ["owner", "copy"] as const)
      expect(storedAuthor({ author, agentId: null, runId: null }, at)).toEqual({
        author,
      });
  });

  it("refuses a row whose ids do not fit its author", () => {
    for (const row of [
      { author: "agent", agentId: "a", runId: null },
      { author: "agent", agentId: null, runId: "r" },
      { author: "owner", agentId: "a", runId: null },
      { author: "copy", agentId: null, runId: "r" },
    ] as const)
      expect(() => storedAuthor(row, at)).toThrow(InvariantBroken);
  });
});
