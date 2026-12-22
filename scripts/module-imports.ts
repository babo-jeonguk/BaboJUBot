import path from "node:path";
import { Linter, type Rule } from "eslint";
import tseslint from "typescript-eslint";
import { importSites, loaderOf } from "./eslint-imports.mjs";
import { codeFormatNames } from "./test-files.mjs";

const commonJsFormats = new Set(
  codeFormatNames.filter((name) => name.startsWith("c"))
);
const jsxFormats = new Set(
  codeFormatNames.filter((name) => name.endsWith("x"))
);

const moduleLoader = new Set(["module", "node:module"]);
/** What node:module exports that loads no module (https://nodejs.org/api/module.html). Its other exports can load one. */
const loadsNothing = new Set(["builtinModules", "isBuiltin"]);

type Node = Rule.Node;

const field = (node: unknown, key: string): unknown =>
  typeof node === "object" && node !== null && Object.hasOwn(node, key)
    ? Object.getOwnPropertyDescriptor(node, key)?.value
    : undefined;

const rangeOf = (node: unknown) => {
  const range = field(node, "range");
  return Array.isArray(range) &&
    typeof range[0] === "number" &&
    typeof range[1] === "number"
    ? { at: range[0], length: range[1] - range[0] }
    : { at: 0, length: 0 };
};

const literal = (node: unknown) =>
  typeof node === "object" &&
  node !== null &&
  "type" in node &&
  node.type === "Literal" &&
  "value" in node &&
  typeof node.value === "string";

export type Unfollowable =
  | { code: "BUILTIN_MODULE_LOADER"; source: string }
  | { code: "MODULE_LOADER_NAMESPACE"; source: string }
  | { code: "MODULE_LOADER_IMPORT"; source: string; imported: string }
  | { code: "REQUIRE_CALL" }
  | { code: "COMMONJS_LOAD"; source: string; loader: string }
  | { code: "LOADER_AS_VALUE"; expression: string }
  | { code: "DYNAMIC_IMPORT_NAME" }
  | { code: "DYNAMIC_LOADER_NAME"; loader: string };

export function unfollowableText(detail: Unfollowable): string {
  switch (detail.code) {
    case "BUILTIN_MODULE_LOADER":
      return `loads "${detail.source}" through getBuiltinModule, which can load a module by rules this check does not follow`;
    case "MODULE_LOADER_NAMESPACE":
      return `takes the whole module from "${detail.source}", which can load a module by rules this check does not follow`;
    case "MODULE_LOADER_IMPORT":
      return `takes "${detail.imported}" from "${detail.source}", which can load a module by rules this check does not follow`;
    case "REQUIRE_CALL":
      return "calls require, which this check does not follow";
    case "COMMONJS_LOAD":
      return `loads "${detail.source}" through ${detail.loader}, which resolves by CommonJS rules this check does not follow`;
    case "LOADER_AS_VALUE":
      return `hands on a module loader (${detail.expression}) as a value, which this check cannot follow`;
    case "DYNAMIC_IMPORT_NAME":
      return "loads a module through import() with a name that is not a string literal, which this check does not follow";
    case "DYNAMIC_LOADER_NAME":
      return `calls ${detail.loader} with a name that is not a string literal, which this check does not follow`;
    default:
      return detail satisfies never;
  }
}

/** A file the linter could not read; its cause is the lint message. */
export class ModuleUnread extends Error {
  override name = "ModuleUnread";
  readonly code = "MODULE_UNREAD";
  readonly file: string;
  declare readonly cause: Linter.LintMessage;
  constructor(file: string, message: Linter.LintMessage) {
    super(`${file} was not read: ${message.message}`, { cause: message });
    this.file = file;
  }
}

/** A load this check cannot follow, so the settings that import the file cannot be fully protected. */
export class UnfollowableLoad extends Error {
  override name = "UnfollowableLoad";
  readonly code: Unfollowable["code"];
  readonly file: string;
  readonly detail: Unfollowable;
  constructor(file: string, detail: Unfollowable) {
    super(
      `${file} ${unfollowableText(detail)}; load a repository file with import and a string literal so its target can be followed (scripts/module-imports.ts)`
    );
    this.code = detail.code;
    this.file = file;
    this.detail = detail;
  }
}

function urlTargetsListener(found: string[]): Rule.RuleListener {
  return {
    NewExpression(node: Node & { type: "NewExpression" }) {
      if (node.callee.type !== "Identifier" || node.callee.name !== "URL")
        return;
      const [target, base] = node.arguments;
      if (
        target === undefined ||
        base?.type !== "MemberExpression" ||
        base.computed ||
        base.object.type !== "MetaProperty" ||
        base.object.meta.name !== "import" ||
        base.object.property.name !== "meta" ||
        base.property.type !== "Identifier" ||
        base.property.name !== "url"
      )
        return;
      let value: string | undefined;
      switch (target.type) {
        case "Literal":
          if (typeof target.value === "string") value = target.value;
          break;
        case "TemplateLiteral":
          if (target.expressions.length === 0) {
            const [quasi] = target.quasis;
            if (quasi !== undefined)
              value = quasi.value.cooked ?? quasi.value.raw;
          }
          break;
        default:
          break;
      }
      if (value !== undefined) found.push(value);
    },
  };
}

/** The specifiers a file loads by string literal, and why each other load (one whose target is computed) cannot be followed. */
export function moduleLoads(
  file: string,
  text: string
): { specifiers: string[]; unfollowable: Unfollowable[]; urls: string[] } {
  const found: string[] = [];
  const urls: string[] = [];
  const refusals: { at: number; length: number; detail: Unfollowable }[] = [];
  const collect: Rule.RuleModule = {
    create(context) {
      const scopeOf = (node: Node) => context.sourceCode.getScope(node);
      const refuseAt = (node: unknown, detail: Unfollowable) =>
        refusals.push({ ...rangeOf(node), detail });
      const sites = importSites(context, (site) => {
        const refuse = (detail: Unfollowable) => refuseAt(site.node, detail);
        if (site.kind === "resolve") return;
        if (moduleLoader.has(site.source)) {
          if (site.loader === "getBuiltinModule")
            return refuse({
              code: "BUILTIN_MODULE_LOADER",
              source: site.source,
            });
          const loader = site.names.find(
            (name) =>
              !name.typeOnly &&
              !site.typeOnly &&
              !loadsNothing.has(name.imported)
          );
          if (loader !== undefined)
            return refuse(
              loader.imported === "*"
                ? { code: "MODULE_LOADER_NAMESPACE", source: site.source }
                : {
                    code: "MODULE_LOADER_IMPORT",
                    source: site.source,
                    imported: loader.imported,
                  }
            );
        }
        if (
          site.kind === "require" &&
          site.loader !== "getBuiltinModule" &&
          site.loader !== "import ="
        )
          return refuse(
            site.loader === "require"
              ? { code: "REQUIRE_CALL" }
              : {
                  code: "COMMONJS_LOAD",
                  source: site.source,
                  loader: site.loader,
                }
          );
        found.push(site.source);
      }) as Rule.RuleListener;
      const handsOn = (node: Node) => {
        const parent = field(node, "parent");
        const type = field(parent, "type");
        if (type === "CallExpression" && field(parent, "callee") === node)
          return false;
        if (type === "VariableDeclarator" && field(parent, "init") === node)
          return field(field(parent, "id"), "type") !== "Identifier";
        const property = field(parent, "property");
        if (
          type === "MemberExpression" &&
          field(parent, "object") === node &&
          field(parent, "computed") === false &&
          field(property, "type") === "Identifier" &&
          field(property, "name") === "resolve"
        )
          return false;
        return true;
      };
      const checkValue = (node: Node) => {
        const loader: unknown = loaderOf(scopeOf(node), node);
        if (loader === undefined || !handsOn(node)) return;
        refuseAt(node, {
          code: "LOADER_AS_VALUE",
          expression: context.sourceCode.getText(node),
        });
      };
      const checkName = (node: Node & { type: "Identifier" }) => {
        const parent = field(node, "parent");
        const type = field(parent, "type");
        if (
          (type === "MemberExpression" &&
            field(parent, "property") === node &&
            field(parent, "computed") === false) ||
          (type === "Property" &&
            field(field(parent, "parent"), "type") === "ObjectPattern") ||
          (type === "VariableDeclarator" && field(parent, "id") === node) ||
          (typeof type === "string" && type.startsWith("Import"))
        )
          return;
        checkValue(node);
      };
      return {
        ...sites,
        ...urlTargetsListener(urls),
        ImportExpression(node) {
          sites.ImportExpression?.(node);
          if (!literal(node.source))
            refuseAt(node, { code: "DYNAMIC_IMPORT_NAME" });
        },
        CallExpression(node: Node & { type: "CallExpression" }) {
          sites.CallExpression?.(node);
          const loader: unknown = loaderOf(scopeOf(node), node.callee);
          if (typeof loader === "string" && !literal(node.arguments[0]))
            refuseAt(node, { code: "DYNAMIC_LOADER_NAME", loader });
          checkValue(node);
        },
        Identifier: checkName,
        MemberExpression: checkValue,
      };
    },
  };
  lintModule(file, text, collect);
  return {
    specifiers: found,
    unfollowable: refusals
      .sort((a, b) => a.at - b.at || a.length - b.length)
      .map(({ detail }) => detail),
    urls,
  };
}

/** `new URL("<literal>", import.meta.url)`의 글자 대상(풀지 않은 그대로). */
export function urlTargets(file: string, text: string): string[] {
  const found: string[] = [];
  const collect: Rule.RuleModule = {
    create() {
      return urlTargetsListener(found);
    },
  };
  lintModule(file, text, collect);
  return found;
}

function lintModule(
  file: string,
  text: string,
  collect: Rule.RuleModule
): void {
  const format = path.extname(file).slice(1);
  const linter = new Linter({ configType: "flat" });
  const messages = linter.verify(
    text,
    [
      {
        // A pattern that ends in `*` alone does not make ESLint lint a file; name the code formats.
        files: [`**/*.{${codeFormatNames.join(",")}}`],
        languageOptions: {
          parser: tseslint.parser,
          ecmaVersion: "latest",
          sourceType: commonJsFormats.has(format) ? "commonjs" : "module",
          parserOptions: { ecmaFeatures: { jsx: jsxFormats.has(format) } },
        },
        plugins: { imports: { rules: { collect } } },
        rules: { "imports/collect": "error" },
      },
    ],
    file
  );
  // The rule reports nothing, so any message (a parse error, no matching configuration) means the file was not read.
  const [unread] = messages;
  if (unread) throw new ModuleUnread(file, unread);
}

/** Every module a file can load, or an error at the first load whose target cannot be followed. */
export function importedSpecifiers(file: string, text: string): string[] {
  const {
    specifiers,
    unfollowable: [first],
  } = moduleLoads(file, text);
  if (first !== undefined) throw new UnfollowableLoad(file, first);
  return specifiers;
}
