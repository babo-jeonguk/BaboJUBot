import { parse } from "yaml";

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

export interface EditRule {
  action: "edit";
  resource: string;
  effect: string;
  matches: RegExp;
}

// `*` in a pattern matches any characters, `/` included, as in OpenCode permissions.
export function matcher(pattern: string) {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".");
  return new RegExp(`^${source}$`, "s");
}

function permissions(frontmatter: unknown) {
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
      action: rule.action,
      resource: rule.resource,
      effect: rule.effect,
    };
  });
}

/** The edit rules of a worker definition, or undefined when it has no frontmatter. */
export function editRules(definition: string): EditRule[] | undefined {
  const frontmatter = definition.match(/^---\n([\s\S]*?)\n---/)?.[1];
  if (!frontmatter) return undefined;
  return permissions(parse(frontmatter)).flatMap((rule) =>
    rule.action === "edit"
      ? [{ ...rule, action: "edit", matches: matcher(rule.resource) }]
      : []
  );
}

/** OpenCode applies the last rule that matches, so a later allow can reopen a denied path. */
export function isProtected(rules: EditRule[], file: string) {
  return rules.findLast((rule) => rule.matches.test(file))?.effect === "deny";
}
