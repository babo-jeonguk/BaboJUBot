import assert from "node:assert/strict";
import test from "node:test";
import { LiveCheckFailure } from "./live-check-failure.ts";
import { recordedEvents } from "./recorded-events.ts";

test("reads the finished events and leaves out the one the recording stopped in", () => {
  assert.deepEqual(
    recordedEvents(
      "a.jsonl",
      ': hello\n\nevent: x\ndata: {"type":\ndata: "one"}\n\ndata: {"type":"two"}\n\ndata: {"ty'
    ),
    [{ type: "one" }, { type: "two" }]
  );
});

test("refuses a finished event that is not JSON, naming the recording and the event", () => {
  assert.throws(
    () => recordedEvents("a.jsonl", 'data: {"type":"one"}\n\ndata: {oops\n\n'),
    (error) => {
      assert.ok(error instanceof LiveCheckFailure);
      assert.deepEqual(error.detail, {
        code: "RECORDED_EVENT_UNREADABLE",
        recording: "a.jsonl",
        event: 1,
      });
      assert.ok(error.cause instanceof SyntaxError);
      return true;
    }
  );
});
