import type { TaskMeta } from "vitest";
import { testBudgetOf } from "../stage-timeout-support.ts";

declare module "vitest" {
  interface TaskMeta {
    /** 본문이나 hook이 받은 시험 기한의 실패. 바깥 시험이 보고서에서 읽는다. */
    received?: NonNullable<ReturnType<typeof testBudgetOf>>;
  }
}

/** 받은 실패가 시험 기한의 실패일 때만 그 값을 시험의 `meta`에 적고 참을 돌려준다. */
export function receivedBudget(meta: TaskMeta, failure: unknown): boolean {
  const received = testBudgetOf(failure);
  if (received) meta.received = received;
  return received !== undefined;
}
