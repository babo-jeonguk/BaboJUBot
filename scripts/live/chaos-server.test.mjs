import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanUpScene } from "./chaos-server.mjs";

const step = (done, name, failure) => async () => {
  done.push(name);
  if (failure) throw failure;
};

test("stops every server tree when a leftover cleanup fails, and reports the failure", async () => {
  const done = [];
  const failure = new Error("the leftover database could not be stopped");
  await assert.rejects(
    cleanUpScene({
      stopServer: step(done, "stop server"),
      cleanLeftovers: [
        step(done, "leftover database", failure),
        step(done, "leftover provider records"),
      ],
      stopTrees: step(done, "stop trees"),
      message: "scene cleanup failed",
    }),
    (error) => {
      assert.equal(error, failure);
      return true;
    }
  );
  assert.deepEqual(done, [
    "stop server",
    "leftover database",
    "leftover provider records",
    "stop trees",
  ]);
});

test("stops every server tree when the server does not stop, without touching what the live server holds", async () => {
  const done = [];
  const stopFailure = new Error("the server did not stop");
  const treeFailure = new Error("a tree could not be confirmed stopped");
  await assert.rejects(
    cleanUpScene({
      stopServer: step(done, "stop server", stopFailure),
      cleanLeftovers: [step(done, "leftover database")],
      stopTrees: step(done, "stop trees", treeFailure),
      message: "scene cleanup failed",
    }),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [stopFailure, treeFailure]);
      return true;
    }
  );
  assert.deepEqual(done, ["stop server", "stop trees"]);
});
