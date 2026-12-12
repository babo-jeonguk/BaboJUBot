import assert from "node:assert/strict";
import { test } from "node:test";

test("breaks", () => {
  assert.equal(1 + 1, 3);
});
