// 미완성 표시(todo)는 lint가 시험 코드에서 막으므로 scripts/check-test-reports.test.mjs가 실행 중에 만든다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { needs } from "@babojubot/process/owned-test";

test("adds", () => {
  assert.equal(1 + 1, 2);
});
describe("group", () => {
  test("nested", () => {
    assert.ok(true);
  });
});
// 두 구현은 한 OS에 하나만 있어, 어느 OS에서 돌려도 건너뛴다.
test(
  "skipped on purpose",
  needs(process.platform === "win32" ? "posix-tree-cleanup" : "windows-job"),
  () => {}
);
