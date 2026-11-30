// scripts/check-test-reports.test.mjs가 run-node-tests.mjs로 돌리는 묶음. 통과·묶음 안 통과·건너뜀을 하나씩 둔다. 미완성 표시(todo)는
// lint가 시험 코드에서 막으므로 그 시험이 실행 중에 만든다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

test("adds", () => {
  assert.equal(1 + 1, 2);
});
describe("group", () => {
  test("nested", () => {
    assert.ok(true);
  });
});
test("skipped on purpose", { skip: "this fixture shows a skip" }, () => {});
