import type { TestContext } from "vitest";
import {
  absenceOf,
  type Requirement,
  type SkipRecord,
} from "./test-needs-support.ts";

/** 파일 경계 사례 하나의 결과. `n/a`는 그 OS나 볼륨에 없다고 잰 것, `unverified`는 준비하지 못한 것이라 통과가 아니다. */
export type CaseNote = {
  id: string;
  outcome: "pass" | "limitation" | "n/a" | "unverified";
  detail: string;
};

declare module "vitest" {
  interface TaskMeta {
    /** 이 시험을 건너뛴 까닭. */
    missingNeed?: SkipRecord;
    cases?: CaseNote[];
  }
}

/**
 * 시험이나 묶음이 필요로 하는 동작을 선언한다. 없으면 건너뛰고 그 기록을 보고서에 남긴다. `it(제목, needs(…), 본문)`처럼 옵션 자리에 둔다.
 * 있으면 빈 옵션이라, 바깥 묶음이 남긴 기록을 덮지 않는다.
 */
export function needs(requirement: Requirement): {
  skip?: true;
  meta?: { missingNeed: SkipRecord };
} {
  const absent = absenceOf(requirement);
  return absent === undefined
    ? {}
    : { skip: true, meta: { missingNeed: absent } };
}

/** 사례의 결과를 그 시험의 보고서에 남긴다. */
export const noteCase = (context: TestContext, note: CaseNote) => {
  (context.task.meta.cases ??= []).push(note);
};

/** 사례를 확인하지 못하고 시험을 끝낸다: 결과를 남기고 건너뛴다. `n/a`가 곧 선언이고, `unverified`는 판정기가 거절한다. */
export function endCase(
  context: TestContext,
  note: CaseNote & { outcome: "n/a" | "unverified" }
): never {
  noteCase(context, note);
  return context.skip(note.detail);
}
