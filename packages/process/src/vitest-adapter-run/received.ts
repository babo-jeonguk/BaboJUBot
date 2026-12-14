import type { TaskMeta } from "vitest";
import { StageTimeout } from "../stage-timeout.ts";

declare module "vitest" {
  interface TaskMeta {
    /** 본문이나 hook이 받은 티어 기한의 실패. 바깥 시험이 보고서에서 읽는다. */
    received?: Pick<StageTimeout, "budget" | "tier" | "ms">;
  }
}

/** 받은 실패가 시험의 티어 기한 실패일 때만 그 구조 값을 시험의 `meta`에 적고 참을 돌려준다. */
export function receivedBudget(meta: TaskMeta, failure: unknown): boolean {
  if (!(failure instanceof StageTimeout) || failure.budget !== "test")
    return false;
  meta.received = {
    budget: failure.budget,
    tier: failure.tier,
    ms: failure.ms,
  };
  return true;
}
