import { TestEvidenceFailure } from "@babojubot/contracts/testing";

/** 받아들인 계획. 거절은 그 이유의 이름(글)으로 오므로, 거절이면 그 이유를 싣고 실패한다. */
export function accepted<T extends object>(plan: T | string): T {
  if (typeof plan === "string")
    throw new TestEvidenceFailure({
      code: "UNEXPECTED_KIND",
      what: "the plan",
      expected: "accepted",
      actual: plan,
    });
  return plan;
}
