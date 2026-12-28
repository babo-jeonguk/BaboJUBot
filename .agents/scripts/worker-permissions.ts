import { parse } from "yaml";
import { numberField } from "./json-field.ts";

type UnreadableDetail =
  | { code: "PERMISSIONS_MISSING" }
  | { code: "PERMISSION_MALFORMED"; rule: unknown };

function unreadableText(detail: UnreadableDetail): string {
  switch (detail.code) {
    case "PERMISSIONS_MISSING":
      return "the worker definition has no permissions list";
    case "PERMISSION_MALFORMED":
      return `a permission of the worker definition is not action, resource and effect text: ${JSON.stringify(detail.rule)}`;
  }
}

export class WorkerDefinitionUnreadable extends Error {
  override readonly name = "WorkerDefinitionUnreadable";
  readonly code: UnreadableDetail["code"];
  readonly detail: UnreadableDetail;

  constructor(detail: UnreadableDetail) {
    super(unreadableText(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

export interface PermissionRule {
  action: RegExp;
  resource: RegExp;
  effect: string;
  everything: boolean;
}
export interface WorkerDefinition {
  steps: number | undefined;
  rules: PermissionRule[];
}

// `*` in a pattern matches any characters, `/` included, as in OpenCode permissions.
export function matcher(pattern: string) {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".");
  return new RegExp(`^${source}$`, "s");
}

function permissions(frontmatter: unknown): PermissionRule[] {
  if (
    typeof frontmatter !== "object" ||
    frontmatter === null ||
    !("permissions" in frontmatter) ||
    !Array.isArray(frontmatter.permissions)
  )
    throw new WorkerDefinitionUnreadable({ code: "PERMISSIONS_MISSING" });
  return frontmatter.permissions.map((rule: unknown) => {
    if (
      typeof rule !== "object" ||
      rule === null ||
      !("action" in rule) ||
      !("resource" in rule) ||
      !("effect" in rule) ||
      typeof rule.action !== "string" ||
      typeof rule.resource !== "string" ||
      typeof rule.effect !== "string"
    )
      throw new WorkerDefinitionUnreadable({
        code: "PERMISSION_MALFORMED",
        rule,
      });
    return {
      action: matcher(rule.action),
      resource: matcher(rule.resource),
      effect: rule.effect,
      everything: rule.resource === "*",
    };
  });
}

/** The limits a worker definition sets, or undefined when it has no frontmatter. */
export function workerDefinition(text: string): WorkerDefinition | undefined {
  const source = text.match(/^---\n([\s\S]*?)\n---/)?.[1];
  if (!source) return undefined;
  const frontmatter: unknown = parse(source);
  return {
    steps: numberField(frontmatter, "steps"),
    rules: permissions(frontmatter),
  };
}

/** OpenCode applies the last rule that matches, so a later allow can reopen a denied path. */
export function isProtected(rules: PermissionRule[], file: string) {
  return (
    rules.findLast(
      (rule) => rule.action.test("edit") && rule.resource.test(file)
    )?.effect === "deny"
  );
}

/** Whether the action is denied for every resource: denied as a whole, and nothing after that reopens a part. */
export function isShut(rules: PermissionRule[], action: string) {
  const own = rules.filter((rule) => rule.action.test(action));
  const last = own.findLastIndex((rule) => rule.everything);
  return last >= 0 && own.slice(last).every((rule) => rule.effect === "deny");
}
