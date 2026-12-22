// static-read.test.ts의 대조: 같은 가져오기와 같은 대역 모양에서 factory만 helper를 읽지 않는다. 이 시험이 통과해야 그쪽의 실패가
// 경로나 설정이 아니라 factory의 정적 이름 읽기 때문임을 보인다. 본문이 helper를 써서 가져오기가 지워지지 않게 한다.
import { helper } from "./helper.ts";
import { start } from "./target.ts";

declare const vi: { mock(target: string, factory: () => unknown): void };
declare const it: (name: string, test: () => void) => void;

vi.mock("./target.ts", () => ({ start: 2 }));

it("reads the mocked module through the helper", () => {
  if (start !== 2 || helper !== 3)
    throw new Error(`the mocked start is ${start} and the helper ${helper}`);
});
