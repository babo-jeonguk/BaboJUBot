// scripts/check-test-exit-code.mjs가 부르는 일부러 실패하는 시험. factory가 정적 import 이름을 바로 읽으면 vitest가 그 모듈을
// 읽는 자리에서 실패시킨다(멈추지 않는다): scripts/mock-loads.ts가 정적 import 이름을 고리로 세지 않는 근거다.
import { helper } from "./helper.ts";
import { start } from "./target.ts";

declare const vi: { mock(target: string, factory: () => unknown): void };
declare const it: (name: string, test: () => void) => void;

vi.mock("./target.ts", () => {
  let read: number;
  try {
    read = helper;
  } catch (error) {
    // 실패가 이 읽기에서 났음을 스크립트가 구조로 보게 표식 파일을 남긴다. factory에서는 정적 import 이름을 못 써 내장 모듈을 바로 받는다.
    const marker = process.env["MOCK_STATIC_READ_MARKER"];
    if (error instanceof ReferenceError && marker !== undefined)
      process
        .getBuiltinModule("node:fs")
        .writeFileSync(
          marker,
          JSON.stringify({ code: "MOCK_STATIC_READ_REFERENCE_ERROR" })
        );
    throw error;
  }
  return { start: read };
});

it("reads the mocked module", () => {
  if (start !== 2) throw new Error(`the mocked start is ${start}`);
});
