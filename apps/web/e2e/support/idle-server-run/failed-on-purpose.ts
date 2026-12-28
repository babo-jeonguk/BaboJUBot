/** 안쪽 시험이 일부러 실패했다는 표시. 바깥 시험은 보고서의 annotation으로 본다. */
export const failedOnPurpose = "failed-on-purpose";

export class FailedOnPurpose extends Error {
  override readonly name = "FailedOnPurpose";
  readonly code = "FAILED_ON_PURPOSE";
  constructor() {
    super("the inner test fails on purpose");
  }
}
