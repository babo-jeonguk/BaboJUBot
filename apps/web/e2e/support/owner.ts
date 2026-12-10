import { test as base } from "@playwright/test";
import { withOwner, type ResourceOwner } from "@babojubot/process/test-cleanup";

/**
 * 자원을 쥐는 fixture라 시한을 두지 않는다(`timeout: 0`): 본문 시한(설정 120 s)은 그대로이고, 정리의 끝은 단계마다의 기한의 합이 정한다.
 * `page`에 기댄다: Playwright는 기대는 fixture를 먼저 세우고 나중에 정리하므로, 이 소유자의 정리(붙잡은 route 풀기·떼기)가 page가 닫히기 전에 돈다.
 * 기대지 않으면 차례가 시험 인수의 순서에 달려 page가 먼저 닫힐 수 있다.
 */
export const test = base.extend<{ owner: ResourceOwner }>({
  owner: [
    async ({ page }, use) => {
      void page;
      return withOwner(use);
    },
    { timeout: 0 },
  ],
});

export function failureMessages(failure: unknown): string {
  if (!(failure instanceof Error)) return String(failure);
  const inner = [
    ...(failure instanceof AggregateError ? failure.errors : []),
    ...(failure.cause === undefined ? [] : [failure.cause]),
  ];
  return [failure.message, ...inner.map(failureMessages)].join("\n");
}
