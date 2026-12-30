import assert from "node:assert/strict";
import { test } from "node:test";
import { invariantBroken } from "@babojubot/contracts/failure";
import { realClock } from "@babojubot/process";
import { createServerWork, type WorkName } from "@babojubot/server";
import { LiveCheckFailure } from "./live-check-failure.ts";
import { runsSettled } from "./runs-settled.ts";

/** 읽을 때마다 차례로 `reads`를 답한다. 정한 것보다 많이 읽으면 던진다. */
function scriptedReads(...reads: (() => string[])[]) {
  return {
    read: async () => {
      const next = reads.shift();
      return next
        ? next()
        : invariantBroken("the test scripted every read it causes");
    },
    left: () => reads.length,
  };
}

for (const name of [
  { kind: "agent", agentId: "a" },
  { kind: "periodic_check", check: "heartbeats" },
] satisfies WorkName[])
  for (const seen of [["a"], []])
    test(`looks again when a ${name.kind} started while it read ${seen.length} agent(s) with wakes`, async () => {
      const work = createServerWork({ clock: realClock });
      const { read, left } = scriptedReads(
        () => {
          const end = work.begin(name);
          setImmediate(end);
          return seen;
        },
        () => {
          assert.deepEqual(work.pending(), []);
          return [];
        }
      );
      await runsSettled(work, read);
      assert.equal(left(), 0);
    });

test("fails with the number of agents left when nothing that could run them is running", async () => {
  const work = createServerWork({ clock: realClock });
  work.begin({ kind: "response", route: "GET /" });
  const { read } = scriptedReads(() => ["a", "b"]);
  await assert.rejects(runsSettled(work, read), (error) => {
    assert.ok(error instanceof LiveCheckFailure);
    assert.deepEqual(error.detail, { code: "WAKES_LEFT", agents: 2 });
    return true;
  });
});
