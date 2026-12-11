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

/** The specifiers a file loads by string literal, and why each other load (one whose target is computed) cannot be followed. */
export function moduleLoads(
  file: string,
  text: string
): { specifiers: string[]; unfollowable: string[] } {
  const found: string[] = [];
  const refusals: { at: number; length: number; why: string }[] = [];
  const collect: Rule.RuleModule = {
    create(context) {
      const scopeOf = (node: Node) => context.sourceCode.getScope(node);
      const refuseAt = (node: unknown, why: string) =>
        refusals.push({ ...rangeOf(node), why });
      const sites = importSites(context, (site) => {
        const refuse = (why: string) => refuseAt(site.node, why);
        if (site.kind === "resolve") return;
        if (moduleLoader.has(site.source)) {
          if (site.loader === "getBuiltinModule")
            return refuse(
              `loads "${site.source}" through getBuiltinModule, which can load a module by rules this check does not follow`
            );
          const loader = site.names.find(
            (name) =>
              !name.typeOnly &&
              !site.typeOnly &&
              !loadsNothing.has(name.imported)
          );
          if (loader !== undefined)
            return refuse(
              loader.imported === "*"
                ? `takes the whole module from "${site.source}", which can load a module by rules this check does not follow`
                : `takes "${loader.imported}" from "${site.source}", which can load a module by rules this check does not follow`
            );
        }
        if (
          site.kind === "require" &&
          site.loader !== "getBuiltinModule" &&
          site.loader !== "import ="
        )
          return refuse(
            site.loader === "require"
              ? "calls require, which this check does not follow"
              : `loads "${site.source}" through ${site.loader}, which resolves by CommonJS rules this check does not follow`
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
        refuseAt(
          node,
          `hands on a module loader (${context.sourceCode.getText(node)}) as a value, which this check cannot follow`
        );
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
        ImportExpression(node) {
          sites.ImportExpression?.(node);
          if (!literal(node.source))
            refuseAt(
              node,
              "loads a module through import() with a name that is not a string literal, which this check does not follow"
            );
        },
        CallExpression(node: Node & { type: "CallExpression" }) {
          sites.CallExpression?.(node);
          const loader: unknown = loaderOf(scopeOf(node), node.callee);
          if (typeof loader === "string" && !literal(node.arguments[0]))
            refuseAt(
              node,
              `calls ${loader} with a name that is not a string literal, which this check does not follow`
            );
          checkValue(node);
        },
        Identifier: checkName,
        MemberExpression: checkValue,
      };
    },
  };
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
  if (unread) throw new Error(`${file} was not read: ${unread.message}`);
  return {
    specifiers: found,
    unfollowable: refusals
      .sort((a, b) => a.at - b.at || a.length - b.length)
      .map(({ why }) => why),
  };
}

/** Every module a file can load, or an error at the first load whose target cannot be followed. */
export function importedSpecifiers(file: string, text: string): string[] {
  const {
    specifiers,
    unfollowable: [first],
  } = moduleLoads(file, text);
  if (first !== undefined)
    throw new Error(
      `${file} ${first}; load a repository file with import and a string literal so its target can be followed (scripts/module-imports.ts)`
    );
  return specifiers;
}
