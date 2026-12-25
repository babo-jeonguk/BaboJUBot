// 건너뛴 묶음은 안쪽 시험의 사건이 없어, 묶음의 사건만 그 시험들이 돌지 않았다고 말한다. 까닭 없는 묶음은 일부러 lint가 보지 못하는 모양이다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { needs } from "@babojubot/process/owned-test";

const shared = { skip: true };

test("passes beside them", () => {
  assert.ok(true);
});
describe(
  "declared",
  needs(process.platform === "win32" ? "posix-tree-cleanup" : "windows-job"),
  () => {
    test("never runs", () => {});
  }
);
describe("outer", () => {
  describe("undeclared", { ...shared }, () => {
    test("never runs", () => {});
  });
});
