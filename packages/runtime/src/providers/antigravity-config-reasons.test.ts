import { expect, it } from "vitest";
import { describeCleanup, readCleanupReasons } from "./antigravity-config.ts";
import { cleanupReasons } from "./antigravity-config-reasons.ts";

const everyReason = () =>
  cleanupReasons
    .map((reason) => JSON.stringify({ reason, name: `${reason}.json` }))
    .join("\n");

it("reads back every reason the cleanup script can send, from the one shared list", () => {
  expect(cleanupReasons.length).toBeGreaterThan(0);
  expect(readCleanupReasons(`${everyReason()}\n`, false)).toEqual(
    cleanupReasons.map((reason) => ({ reason, name: `${reason}.json` }))
  );
});

it("says the cleanup script gave no reason when it ended unable to clear but wrote none", () => {
  const reasons = readCleanupReasons("", false);
  expect(reasons).toEqual([{ reason: "missing_output", name: "" }]);
  expect(describeCleanup(reasons)).toBe("no reasons given");
});

it("says the reasons were cut off when the cleanup script's output reached its limit", () => {
  const reasons = readCleanupReasons(`${everyReason()}\n`, true);
  expect(reasons).toEqual([
    ...cleanupReasons.map((reason) => ({ reason, name: `${reason}.json` })),
    { reason: "truncated_output", name: "" },
  ]);
  expect(describeCleanup([{ reason: "truncated_output", name: "" }])).toBe(
    "reasons cut off"
  );
});
