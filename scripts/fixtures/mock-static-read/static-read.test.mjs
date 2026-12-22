// scripts/check-test-exit-code.mjs가 부르는 일부러 실패하는 시험. factory가 정적 import 이름을 바로 읽으면 vitest가 그 모듈을
// 읽는 자리에서 실패시킨다(멈추지 않는다): scripts/mock-loads.ts가 정적 import 이름을 고리로 세지 않는 근거다.
import { expect, it, vi } from "vitest";
import { helper } from "./helper.mjs";
import { start } from "./target.mjs";

vi.mock("./target.mjs", () => ({ start: helper }));

it("reads the mocked module", () => {
  expect(start).toBe(2);
});
