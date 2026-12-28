/** 종료 코드 확인이 일부러 내는 실패. 다른 까닭으로 끝난 실행과 code로 가린다. */
export class IntendedFailure extends Error {
  override readonly name = "IntendedFailure";
  readonly code:
    | "INTENDED_TEST_FAILURE"
    | "INTENDED_SETUP_FAILURE"
    | "INTENDED_SUITE_FAILURE"
    | "INTENDED_FILE_FAILURE"
    | "INTENDED_UNHANDLED_FAILURE";
  constructor(code: IntendedFailure["code"]) {
    super(`the exit code check asked for this failure (${code})`);
    this.code = code;
  }
}
