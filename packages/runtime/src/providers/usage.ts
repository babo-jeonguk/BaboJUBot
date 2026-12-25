import {
  settleUsage,
  type Usage,
  type UsageAmount,
  type UsageField,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";

export function providerUsage(
  provider: string,
  amounts: Partial<Record<UsageField, UsageAmount>>
): Usage {
  const { usage, anomalies } = settleUsage(amounts);
  for (const { field, reason } of anomalies)
    diagnostic(
      "warn",
      "provider.usage-unreported",
      "a usage number was left unreported",
      { fields: { provider, field, reason } }
    );
  return usage;
}
