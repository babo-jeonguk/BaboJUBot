import { orIfUnreadable, overviewSchema } from "@babojubot/contracts";

const notJson = Symbol("not JSON");

export function overviewFields(label: string, text: string): number {
  const body: unknown = orIfUnreadable(
    (): unknown => JSON.parse(text),
    notJson
  );
  if (body === notJson)
    throw new Error(
      `${label}: /api/overview answered a body that is not JSON: ${text.slice(0, 200)}`
    );
  const parsed = overviewSchema.safeParse(body);
  if (!parsed.success)
    throw new Error(
      `${label}: /api/overview answered ${JSON.stringify(body).slice(0, 200)} that breaks the overview contract: ${parsed.error.message}`
    );
  return Object.keys(parsed.data).length;
}
