import { test } from "@playwright/test";
import {
  absenceOf,
  skipText,
  type Requirement,
} from "@babojubot/process/test-needs";

/** 시험이 필요로 하는 동작을 선언한다. 없으면 그 자리에서 건너뛰고 그 기록을 보고서의 주석(`skip`)에 남긴다. 본문의 첫 줄에 둔다. */
export function requires(requirement: Requirement): void {
  const absent = absenceOf(requirement);
  if (absent !== undefined) test.skip(true, skipText(absent));
}
