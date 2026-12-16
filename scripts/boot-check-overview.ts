import { orIfUnreadable, overviewSchema } from "@babojubot/contracts";
import { BootCheckFailure } from "./boot-check-output.ts";

const notJson = Symbol("not JSON");

export function overviewFields(label: string, text: string): number {
  const body: unknown = orIfUnreadable(
    (): unknown => JSON.parse(text),
    notJson
  );
  if (body === notJson)
    throw new BootCheckFailure(
      { code: "OVERVIEW_NOT_JSON", step: label },
      `/api/overview body: ${text.slice(0, 200)}`
    );
  const parsed = overviewSchema.safeParse(body);
  if (!parsed.success)
    throw new BootCheckFailure(
      { code: "OVERVIEW_CONTRACT", step: label },
      `/api/overview body: ${JSON.stringify(body).slice(0, 200)}\n${parsed.error.message}`
    );
  return Object.keys(parsed.data).length;
}
