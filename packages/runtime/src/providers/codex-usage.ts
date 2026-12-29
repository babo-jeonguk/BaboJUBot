import type { RunResult, UsageAmount, UsageField } from "@babojubot/contracts";
import {
  isUsageAnomaly,
  subtractUsage,
  usageAmount,
  fieldsOf,
} from "@babojubot/contracts";

export const failed = (): RunResult => ({
  stopReason: "failed",
  error: "프로바이더 실행이 실패했습니다.",
  summary: null,
  usage: null,
  nextSession: null,
});
export type CodexTotals = Record<
  "input" | "cachedInput" | "cacheWrite" | "output",
  UsageAmount
>;
const totalKeys: Record<keyof CodexTotals, string> = {
  input: "inputTokens",
  cachedInput: "cachedInputTokens",
  cacheWrite: "cacheWriteInputTokens",
  output: "outputTokens",
};
export const readTotals = (value: unknown): CodexTotals => {
  const saved = fieldsOf(value);
  const total = (key: keyof CodexTotals) =>
    usageAmount("tokens", saved[totalKeys[key]]);
  return {
    input: total("input"),
    cachedInput: total("cachedInput"),
    cacheWrite: total("cacheWrite"),
    output: total("output"),
  };
};
/** 숫자가 아니므로 다음 실행 시도가 읽으면 보고 안 됨(0)이 아니라 이상값이 된다. */
const invalidSavedTotal = "invalid";
export const savedTotals = (totals: CodexTotals) => {
  const saved = (amount: UsageAmount) =>
    isUsageAnomaly(amount) ? invalidSavedTotal : amount;
  return {
    [totalKeys.input]: saved(totals.input),
    [totalKeys.cachedInput]: saved(totals.cachedInput),
    [totalKeys.cacheWrite]: saved(totals.cacheWrite),
    [totalKeys.output]: saved(totals.output),
  };
};
/**
 * 재개한 세션의 누계에서 이 실행 시도의 몫만 남긴다. 보고 안 된 baseline은 0으로 본다(새 세션·그 값을 받지 못한 세션).
 * Codex의 입력은 캐시 읽기를 포함하므로 캐시 읽기를 뺀 값을 입력으로 보고한다.
 */
export const codexUsage = (
  totals: CodexTotals,
  baseline: CodexTotals
): Record<UsageField, UsageAmount> => {
  const delta = (key: keyof CodexTotals) =>
    subtractUsage("tokens", totals[key], baseline[key] ?? 0);
  const cache = delta("cachedInput");
  return {
    inputTokens: subtractUsage("tokens", delta("input"), cache ?? 0),
    outputTokens: delta("output"),
    cacheReadTokens: cache,
    cacheWriteTokens: delta("cacheWrite"),
    costUsd: null,
  };
};
