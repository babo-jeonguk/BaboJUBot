// scripts/check-test-exit-code.mjs가 부르는 일부러 실패하는 시험. factory가 정적 import 이름을 바로 읽으면 vitest가 그 모듈을
// 읽는 자리에서 실패시킨다(멈추지 않는다): scripts/mock-loads.ts가 정적 import 이름을 고리로 세지 않는 근거다.
import { helper } from "./helper.ts";
import { start } from "./target.ts";

declare const vi: { mock(target: string, factory: () => unknown): void };
declare const it: (name: string, test: () => void) => void;

vi.mock("./target.ts", () => ({ start: helper }));

it("reads the mocked module", () => {
  if (start !== 2) throw new Error(`the mocked start is ${start}`);
});
