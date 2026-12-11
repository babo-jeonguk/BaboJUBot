export const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A field of a JSON object; undefined when the value is not an object or has no such field. undefined only says the field is
 * not there as asked: the caller decides whether that is a missing optional field or a shape it must report.
 */
export function field(value: unknown, key: string): unknown {
  if (!isObject(value)) return undefined;
  for (const [name, item] of Object.entries(value))
    if (name === key) return item;
  return undefined;
}

export function textField(value: unknown, key: string): string | undefined {
  const item = field(value, key);
  return typeof item === "string" ? item : undefined;
}

export function numberField(value: unknown, key: string): number | undefined {
  const item = field(value, key);
  return typeof item === "number" ? item : undefined;
}

export function listField(value: unknown, key: string): unknown[] | undefined {
  const item = field(value, key);
  return Array.isArray(item) ? item : undefined;
}
