// 의도한 시험 실패에 시험 밖의 실패(묶음 정리, 파일 정리, 아무도 받지 않은 오류)가 겹친 상황.
import { IntendedFailure } from "./intended-failure.ts";

describe("a suite", () => {
  afterAll(() => {
    throw new IntendedFailure("INTENDED_SUITE_FAILURE");
  });
  it("fails and leaves a failure nobody receives", () => {
    queueMicrotask(() => {
      throw new IntendedFailure("INTENDED_UNHANDLED_FAILURE");
    });
    throw new IntendedFailure("INTENDED_TEST_FAILURE");
  });
});
afterAll(() => {
  throw new IntendedFailure("INTENDED_FILE_FAILURE");
});
