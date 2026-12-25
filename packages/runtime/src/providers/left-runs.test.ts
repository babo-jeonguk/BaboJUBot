import { expect, it } from "vitest";
import { TreeStopFailure } from "@babojubot/process";
import { acceptLeftRun, leftRuns } from "./left-runs.ts";

const failure = (
  details: NonNullable<ConstructorParameters<typeof TreeStopFailure>[2]>
) => new TreeStopFailure("TREE_LEFT", "programs did not end", details);

it("keeps only the runs whose programs were confirmed to be left, once each", () => {
  const confirmed = {
    lease: crypto.randomUUID(),
    supervisor: { pid: 4242, start: "77" },
    failure: failure({
      leftReason: "TREE_NOT_ENDED",
      programs: {
        group: 0,
        outside: 1,
        listed: [{ place: "outside", pid: 52 }],
      },
      unchecked: 0,
    }),
  };
  const unchecked = {
    lease: crypto.randomUUID(),
    failure: failure({ leftReason: "UNCHECKED", unchecked: 2 }),
  };
  for (const run of [confirmed, unchecked, confirmed]) acceptLeftRun(run);
  expect(leftRuns()).toEqual([confirmed]);
});
