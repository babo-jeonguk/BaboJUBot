import { overviewSchema } from "@babojubot/contracts";
import { BootCheckFailure } from "./boot-check-output.ts";

export function overviewFields(label: string, text: string): number {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    throw new BootCheckFailure(
      { code: "OVERVIEW_NOT_JSON", step: label },
      { cause, detail: `/api/overview body: ${text.slice(0, 200)}` }
    );
  }
  const parsed = overviewSchema.safeParse(body);
  if (!parsed.success)
    throw new BootCheckFailure(
      { code: "OVERVIEW_CONTRACT", step: label },
      {
        cause: parsed.error,
        detail: `/api/overview body: ${JSON.stringify(body).slice(0, 200)}`,
      }
    );
  return Object.keys(parsed.data).length;
}
