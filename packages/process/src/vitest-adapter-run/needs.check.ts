import { describe, expect, it } from "vitest";
import { testFolders } from "../test-folders.ts";
import { endCase, needs, noteCase } from "../vitest-needs-support.ts";

testFolders({ tier: "quick" });

// 바깥 시험(../vitest-adapter.test.ts)이 보고서에 남은 기록을 본다. 두 구현은 한 OS에 하나만 있어, 어느 OS에서 돌려도 하나는 없고 하나는 있다.
const [absent, present] =
  process.platform === "win32"
    ? (["posix-tree-cleanup", "windows-job"] as const)
    : (["windows-job", "posix-tree-cleanup"] as const);

describe("outer present", needs(present), () => {
  it("inner present", needs(present), () => {});
  it("inner absent", needs(absent), () => {
    expect.unreachable();
  });
});
describe("outer absent", needs(absent), () => {
  it("inner present", needs(present), () => {
    expect.unreachable();
  });
  it("inner absent", needs(absent), () => {
    expect.unreachable();
  });
  it.each(["a", "b"])("row %s", () => {
    expect.unreachable();
  });
});
it.each(["a", "b"])("row %s", needs(absent), () => {
  expect.unreachable();
});
it("a case the volume lacks", (context) => {
  noteCase(context, { id: "C01", outcome: "pass", detail: "" });
  endCase(context, { id: "C02", outcome: "n/a", detail: "no links" });
});
