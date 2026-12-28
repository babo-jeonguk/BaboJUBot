// scripts/check-test-exit-code.mjs가 부르는 일부러 실패하는 시험. 각 패키지의 `pnpm test`는 이 폴더를 찾지 않는다. `it`은 그 스크립트가 vitest를
// --globals로 돌려 넣는다(lint의 전역 이름은 eslint.config.js).
import { IntendedFailure } from "./intended-failure.ts";

it("always fails", () => {
  throw new IntendedFailure("INTENDED_TEST_FAILURE");
});
