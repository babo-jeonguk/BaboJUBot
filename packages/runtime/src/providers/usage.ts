import {
  settleUsage,
  type Usage,
  type UsageAmount,
  type UsageField,
} from "@babojubot/contracts";

export function providerUsage(
  provider: string,
  amounts: Partial<Record<UsageField, UsageAmount>>
): Usage {
  const { usage, anomalies } = settleUsage(amounts);
  for (const { field, reason } of anomalies)
    console.warn(
      `[provider] ${provider} usage ${field} left unreported: ${reason}`
    );
  return usage;
}
