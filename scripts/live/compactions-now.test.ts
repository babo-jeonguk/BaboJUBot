import assert from "node:assert/strict";
import { test } from "node:test";
import { realClock } from "@babojubot/process";
import { workWithCompactions } from "./compactions-now.ts";
import { LiveCheckFailure } from "./live-check-failure.ts";

test("runs the server's own compaction check and waits for the compaction it started", async () => {
  const { work, compactNow } = workWithCompactions(realClock);
  const steps: string[] = [];
  const stops = [
    work.every("heartbeats", 60_000, () => steps.push("heartbeats")),
    work.every("compactions", 60_000, () => {
      const endCheck = work.begin({
        kind: "periodic_check",
        check: "compactions",
      });
      steps.push("check");
      setImmediate(() => {
        const endCompaction = work.begin({ kind: "compaction", leaseId: "a" });
        endCheck();
        setImmediate(() => {
          steps.push("compacted");
          endCompaction();
        });
      });
    }),
  ];
  try {
    await compactNow();
    assert.deepEqual(steps, ["check", "compacted"]);
  } finally {
    for (const stop of stops) stop();
  }
});

test("refuses when the server installed no compaction check", async () => {
  await assert.rejects(workWithCompactions(realClock).compactNow(), (error) => {
    assert.ok(error instanceof LiveCheckFailure);
    assert.deepEqual(error.detail, { code: "NO_COMPACTION_CHECK" });
    return true;
  });
});
