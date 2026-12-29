import { z } from "zod";
import { isRecord } from "./record.ts";

/** 프로바이더 원시 필드·집계 방식은 adapter가 정하고, 숫자 검사와 이상값 처리는 이 파일의 규칙을 쓴다. */
export const isTokenCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const isCostUsd = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const tokenCountSchema = z
  .number()
  .refine(isTokenCount, "0 이상 안전 정수여야 합니다.")
  .nullable();

/** 세션 누적값만 주는 프로바이더는 adapter가 이 실행 시도 몫으로 바꿔 보고한다. 캐시 읽기·쓰기는 입력과 따로 센 토큰이다. */
export const usageSchema = z.strictObject({
  inputTokens: tokenCountSchema,
  outputTokens: tokenCountSchema,
  cacheReadTokens: tokenCountSchema,
  cacheWriteTokens: tokenCountSchema,
  costUsd: z.number().refine(isCostUsd, "0 이상 유한수여야 합니다.").nullable(),
});
export type Usage = z.infer<typeof usageSchema>;
/** 캐시·비용 칸이 생기기 전에 저장한 사용량에는 그 칸이 없다. */
export const recordedUsageSchema = usageSchema.partial({
  cacheReadTokens: true,
  cacheWriteTokens: true,
  costUsd: true,
});
export type UsageField = keyof Usage;
export const usageFields = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "costUsd",
] as const satisfies readonly UsageField[];

export const unreportedUsage: Usage = {
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  costUsd: null,
};

export type UsageAnomalyReason =
  "invalid_value" | "overflow" | "negative_result" | "invalid_operand";
export type UsageAnomaly = { readonly anomaly: UsageAnomalyReason };
export type UsageAmount = number | null | UsageAnomaly;
export type UsageUnit = "tokens" | "usd";

const anomaly = (reason: UsageAnomalyReason): UsageAnomaly => ({
  anomaly: reason,
});
export const isUsageAnomaly = (amount: UsageAmount): amount is UsageAnomaly =>
  amount !== null && typeof amount === "object";
const fits = (unit: UsageUnit, value: unknown): value is number =>
  unit === "tokens" ? isTokenCount(value) : isCostUsd(value);

export function usageAmount(unit: UsageUnit, raw: unknown): UsageAmount {
  if (raw === undefined || raw === null) return null;
  return fits(unit, raw) ? raw : anomaly("invalid_value");
}

export function addUsage(
  unit: UsageUnit,
  a: UsageAmount,
  b: UsageAmount
): UsageAmount {
  if (isUsageAnomaly(a)) return a;
  if (isUsageAnomaly(b)) return b;
  if (a === null) return b;
  if (b === null) return a;
  const sum = a + b;
  return fits(unit, sum) ? sum : anomaly("overflow");
}

/** 보고 안 된 baseline을 0으로 볼지는 adapter가 정해 넘긴다. */
export function subtractUsage(
  unit: UsageUnit,
  a: UsageAmount,
  b: UsageAmount
): UsageAmount {
  if (isUsageAnomaly(a)) return a;
  if (isUsageAnomaly(b)) return anomaly("invalid_operand");
  if (a === null || b === null) return null;
  const difference = a - b;
  if (difference < 0) return anomaly("negative_result");
  return fits(unit, difference) ? difference : anomaly("invalid_value");
}

export type UsageDiagnostic = {
  field: UsageField;
  reason: UsageAnomalyReason;
};

export function settleUsage(
  amounts: Partial<Record<UsageField, UsageAmount>>
): {
  usage: Usage;
  anomalies: UsageDiagnostic[];
} {
  const usage: Usage = { ...unreportedUsage };
  const anomalies: UsageDiagnostic[] = [];
  for (const field of usageFields) {
    const amount = amounts[field] ?? null;
    if (isUsageAnomaly(amount))
      anomalies.push({ field, reason: amount.anomaly });
    // 계산을 거친 숫자도 한 번 더 검사해 범위 밖 값이 나가지 않게 한다.
    else if (amount !== null && !fits(unitOf(field), amount))
      anomalies.push({ field, reason: "invalid_value" });
    else usage[field] = amount;
  }
  return { usage, anomalies };
}
function unitOf(field: UsageField): UsageUnit {
  switch (field) {
    case "costUsd":
      return "usd";
    case "inputTokens":
    case "outputTokens":
    case "cacheReadTokens":
    case "cacheWriteTokens":
      return "tokens";
  }
}

export function isolateUsageNumbers(value: unknown): {
  value: unknown;
  anomalies: UsageDiagnostic[];
} {
  if (!isRecord(value)) return { value, anomalies: [] };
  const anomalies: UsageDiagnostic[] = [];
  const isolated: Record<string, unknown> = { ...value };
  for (const field of usageFields) {
    const raw = value[field];
    if (typeof raw !== "number" || fits(unitOf(field), raw)) continue;
    isolated[field] = null;
    anomalies.push({ field, reason: "invalid_value" });
  }
  return anomalies.length
    ? { value: isolated, anomalies }
    : { value, anomalies };
}
