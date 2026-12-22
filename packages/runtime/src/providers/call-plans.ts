import type {
  RunRequest,
  RunResult,
  RuntimeAdapter,
} from "@babojubot/contracts";

/**
 * 제품이 실행 호출 하나를 시작하기 전에 낸 계획. `followUp`이 `none`이면 그 호출은 실행 시도를 하나만 연다. `run`은 계획을 낸
 * 그때 받아 둔 입력으로만 돈다. 패키지 안에서만 읽는다(공개 입구로 내보내지 않는다).
 */
export type CallPlan = {
  followUp: "none" | "possible";
  run: (
    control: Parameters<RuntimeAdapter["execute"]>[1]
  ) => Promise<RunResult>;
};

const plans = new WeakMap<RuntimeAdapter, (request: RunRequest) => CallPlan>();

export function publishCallPlans(
  adapter: RuntimeAdapter,
  prepare: (request: RunRequest) => CallPlan
): void {
  plans.set(adapter, prepare);
}

/** 계획을 내지 않는 adapter면 없다. */
export function callPlanOf(
  adapter: RuntimeAdapter,
  request: RunRequest
): CallPlan | undefined {
  return plans.get(adapter)?.(request);
}
