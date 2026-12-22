// `vi.mock(대상, factory)`의 factory가 불러오는 파일이 값 가져오기로 그 대상에 닿으면, 대상의 적재가 factory를, factory가 그 파일을,
// 그 파일이 다시 대상을 기다려 시험 파일이 시작하지 못하고 시간 초과로만 보인다. 형 전용 가져오기와 나중에 도는 동적 가져오기는 적재
// 고리에 들지 않는다.
import { isBuiltin } from "node:module";
import { extname } from "node:path";
import { Linter, type Rule } from "eslint";
import tseslint from "typescript-eslint";
import { importSites } from "./eslint-imports.mjs";
import { codeFormatNames } from "./test-files.mjs";

/** 저장소 파일의 글과 이름 풀기. 바깥 이름(내장 모듈, 저장소 밖 패키지)은 따라가지 않고 그 이름으로 견준다. */
export type ModuleSource = {
  read: (file: string) => string;
  resolve: (
    from: string,
    specifier: string
  ) => { file: string } | { outside: string };
};

export class MockLoadCycle extends Error {
  override name = "MockLoadCycle";
  readonly code = "MOCK_LOAD_CYCLE";
  readonly testFile: string;
  readonly mocked: string;
  readonly load: string;
  /** 불러온 파일에서 대역 대상까지 값 가져오기로 닿는 차례. */
  readonly chain: readonly string[];
  constructor(
    testFile: string,
    mocked: string,
    load: string,
    chain: readonly string[]
  ) {
    super(
      `${testFile}: the vi.mock("${mocked}") factory loads "${load}", which reaches the mocked module by value imports (${chain.join(" -> ")}); import its types only, or load what the factory needs from a module that does not reach it`
    );
    this.testFile = testFile;
    this.mocked = mocked;
    this.load = load;
    this.chain = chain;
  }
}

export class MockLoadUnresolved extends Error {
  override name = "MockLoadUnresolved";
  readonly code = "MOCK_LOAD_UNRESOLVED";
  readonly file: string;
  constructor(file: string, options?: ErrorOptions) {
    super(`${file} could not be read to follow its imports`, options);
    this.file = file;
  }
}

export class MockLoadUnread extends Error {
  override name = "MockLoadUnread";
  readonly code = "MOCK_LOAD_UNREAD";
  readonly file: string;
  declare readonly cause: Linter.LintMessage;
  constructor(file: string, message: Linter.LintMessage) {
    super(`${file} was not parsed: ${message.message}`, { cause: message });
    this.file = file;
  }
}

export class MockLoadUnsupported extends Error {
  override name = "MockLoadUnsupported";
  readonly code = "MOCK_LOAD_UNSUPPORTED";
  readonly file: string;
  readonly reason: string;
  constructor(file: string, reason: string) {
    super(`${file}: cannot judge a vi.mock factory import (${reason})`);
    this.file = file;
    this.reason = reason;
  }
}

type Node = Rule.Node;
type Context = Parameters<Rule.RuleModule["create"]>[0];
type ScopeVariable = ReturnType<
  Context["sourceCode"]["getDeclaredVariables"]
>[number];
type ResolvedIdentity = { key: string; file?: string };

export type MockLoadFinding = MockLoadCycle | MockLoadUnsupported;

export type MockLoadAnalysis = {
  mockCalls: number;
  diagnostics: MockLoadFinding[];
};

const stringLiteral = (node: unknown): string | undefined =>
  typeof node === "object" &&
  node !== null &&
  "type" in node &&
  node.type === "Literal" &&
  "value" in node &&
  typeof node.value === "string"
    ? node.value
    : undefined;

const field = (node: unknown, key: string): unknown =>
  typeof node === "object" && node !== null && Object.hasOwn(node, key)
    ? Object.getOwnPropertyDescriptor(node, key)?.value
    : undefined;

/** `vi.mock(…)` 부름이면 그 인수들. */
const viMockArguments = (node: unknown): readonly unknown[] | undefined => {
  const callee = field(node, "callee");
  const args = field(node, "arguments");
  return field(node, "type") === "CallExpression" &&
    field(callee, "type") === "MemberExpression" &&
    field(callee, "computed") === false &&
    field(field(callee, "object"), "type") === "Identifier" &&
    field(field(callee, "object"), "name") === "vi" &&
    field(field(callee, "property"), "name") === "mock" &&
    Array.isArray(args)
    ? args
    : undefined;
};

const functionTypes = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
]);
const skippedKeys = new Set(["parent", "loc", "range", "tokens", "comments"]);

const isRuleNode = (value: unknown): value is Node =>
  typeof value === "object" &&
  value !== null &&
  typeof field(value, "type") === "string";

const childEntries = (node: unknown): [string, unknown][] =>
  typeof node === "object" && node !== null
    ? Object.entries(node).filter(([key]) => !skippedKeys.has(key))
    : [];

const propertyText = (member: unknown): string | undefined => {
  if (field(member, "computed") === true)
    return stringLiteral(field(member, "property"));
  const property = field(member, "property");
  const name = field(property, "name");
  return typeof name === "string" ? name : stringLiteral(property);
};

const paramName = (param: unknown): string | undefined => {
  const type = field(param, "type");
  if (type === "Identifier") {
    const name = field(param, "name");
    return typeof name === "string" ? name : undefined;
  }
  if (type === "AssignmentPattern") return paramName(field(param, "left"));
  if (type === "RestElement") return paramName(field(param, "argument"));
  return undefined;
};

const factoryParameters = (factory: unknown): Set<string> => {
  const params = field(factory, "params");
  return new Set(
    Array.isArray(params)
      ? params.flatMap((param) => paramName(param) ?? [])
      : []
  );
};

const declaredVariable = (
  context: Context,
  node: Node,
  name: string
): ScopeVariable | undefined =>
  context.sourceCode
    .getDeclaredVariables(node)
    .find((variable) => variable.name === name);

const variableNamed = (
  context: Context,
  node: Node,
  name: string
): ScopeVariable | undefined => {
  let scope: ReturnType<Context["sourceCode"]["getScope"]> | undefined =
    context.sourceCode.getScope(node);
  while (scope !== undefined) {
    const variable = scope.set.get(name);
    if (variable !== undefined) return variable;
    if (scope.upper === null || scope.upper === undefined) return undefined;
    scope = scope.upper;
  }
  return undefined;
};

const variableDeferred = (
  variable: ScopeVariable,
  context: Context,
  seen: Set<ScopeVariable>
): boolean => {
  if (seen.has(variable)) return false;
  const nextSeen = new Set(seen);
  nextSeen.add(variable);
  return variable.references.every(
    (reference) =>
      reference.init === true ||
      expressionDeferred(reference.identifier, context, nextSeen)
  );
};

const expressionDeferred = (
  node: unknown,
  context: Context,
  seen: Set<ScopeVariable>
): boolean => {
  const parent = field(node, "parent");
  if (!isRuleNode(parent)) return true;
  const type = field(parent, "type");
  switch (type) {
    case "ReturnStatement":
      return field(parent, "argument") === node;
    case "ArrowFunctionExpression":
      return field(parent, "body") === node;
    case "Property":
      return (
        (field(parent, "value") === node || field(parent, "key") === node) &&
        expressionDeferred(parent, context, seen)
      );
    case "ObjectExpression":
    case "ArrayExpression":
    case "MemberExpression":
      return expressionDeferred(parent, context, seen);
    case "SpreadElement":
      return (
        field(parent, "argument") === node &&
        expressionDeferred(parent, context, seen)
      );
    case "ChainExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
      return (
        field(parent, "expression") === node &&
        expressionDeferred(parent, context, seen)
      );
    case "ConditionalExpression":
      return (
        (field(parent, "consequent") === node ||
          field(parent, "alternate") === node) &&
        expressionDeferred(parent, context, seen)
      );
    case "LogicalExpression":
      return (
        (field(parent, "left") === node || field(parent, "right") === node) &&
        expressionDeferred(parent, context, seen)
      );
    case "VariableDeclarator": {
      if (field(parent, "init") !== node) return false;
      const id = field(parent, "id");
      const name = field(id, "name");
      if (field(id, "type") !== "Identifier" || typeof name !== "string")
        return false;
      const variable = declaredVariable(context, parent, name);
      return (
        variable !== undefined && variableDeferred(variable, context, seen)
      );
    }
    case "ExportSpecifier":
    case "ExportNamedDeclaration":
    case "ExportDefaultDeclaration":
      return true;
    default:
      return false;
  }
};

const functionDeferred = (
  fn: unknown,
  context: Context,
  seen: Set<ScopeVariable>
): boolean => {
  const type = field(fn, "type");
  const name = field(field(fn, "id"), "name");
  if (
    type === "FunctionDeclaration" &&
    typeof name === "string" &&
    isRuleNode(fn)
  ) {
    const variable = declaredVariable(context, fn, name);
    if (variable !== undefined)
      return variableDeferred(variable, context, seen);
  }
  return expressionDeferred(fn, context, seen);
};

const nearestFunction = (node: Node, context: Context): unknown => {
  const ancestors = context.sourceCode.getAncestors(node);
  for (let index = ancestors.length - 1; index >= 0; index--) {
    const type = field(ancestors[index], "type");
    if (typeof type === "string" && functionTypes.has(type))
      return ancestors[index];
  }
  return undefined;
};

type FactoryParts = {
  imports: { node: unknown; functions: readonly unknown[] }[];
  calls: unknown[];
};

const factoryParts = (factory: unknown): FactoryParts => {
  const imports: FactoryParts["imports"] = [];
  const calls: unknown[] = [];
  const visit = (value: unknown, functions: readonly unknown[]) => {
    if (Array.isArray(value)) {
      for (const each of value) visit(each, functions);
      return;
    }
    const type = field(value, "type");
    if (typeof type !== "string") return;
    if (type === "ImportExpression") imports.push({ node: value, functions });
    if (type === "CallExpression" && functions.length === 0) calls.push(value);
    const next = functionTypes.has(type) ? [...functions, value] : functions;
    for (const [, child] of childEntries(value)) visit(child, next);
  };
  for (const [, child] of childEntries(factory)) visit(child, []);
  return { imports, calls };
};

type CallOutcome =
  | { kind: "ok" }
  | { kind: "load"; specifier: string }
  | { kind: "unsupported"; reason: string };

const ok: CallOutcome = { kind: "ok" };

const memberRoot = (node: unknown): unknown => {
  let at = node;
  while (true) {
    const type = field(at, "type");
    if (type === "MemberExpression") at = field(at, "object");
    else if (type === "ChainExpression") at = field(at, "expression");
    else return at;
  }
};

const topLevelCall = (
  call: unknown,
  context: Context,
  params: Set<string>
): CallOutcome => {
  if (!isRuleNode(call)) return { kind: "ok" };
  const callee = field(call, "callee");
  const type = field(callee, "type");
  if (type === "Identifier") {
    const name = field(callee, "name");
    if (typeof name !== "string") return ok;
    if (params.has(name)) return ok;
    if (name === "require")
      return { kind: "unsupported", reason: "the factory calls require" };
    const variable = variableNamed(context, call, name);
    return variable === undefined
      ? ok
      : {
          kind: "unsupported",
          reason: `the factory calls ${name}, a helper whose body is not followed`,
        };
  }
  if (type === "MemberExpression") {
    const object = field(callee, "object");
    const name = field(object, "name");
    if (field(object, "type") === "Identifier" && name === "vi") {
      const method = propertyText(callee);
      if (method === "importActual" || method === "importMock") {
        const first = field(field(call, "arguments"), "0");
        const specifier = stringLiteral(first);
        return specifier === undefined
          ? {
              kind: "unsupported",
              reason: `vi.${method} has no literal specifier`,
            }
          : { kind: "load", specifier };
      }
      return ok;
    }
    const root = memberRoot(callee);
    const rootType = field(root, "type");
    if (rootType === "AwaitExpression") {
      const awaited = field(root, "argument");
      const awaitedType = field(awaited, "type");
      if (awaitedType === "ImportExpression") return ok;
      if (awaitedType === "CallExpression") {
        const inner = field(awaited, "callee");
        const innerName = field(inner, "name");
        if (
          field(inner, "type") === "Identifier" &&
          typeof innerName === "string" &&
          params.has(innerName)
        )
          return ok;
      }
      return {
        kind: "unsupported",
        reason: "the factory calls a method on an awaited helper",
      };
    }
    if (rootType === "Identifier") {
      const rootName = field(root, "name");
      if (typeof rootName !== "string") return ok;
      if (params.has(rootName)) return ok;
      if (rootName === "vi") return ok;
      const variable = variableNamed(context, call, rootName);
      return variable === undefined
        ? ok
        : {
            kind: "unsupported",
            reason: `the factory calls a method on ${rootName}, a helper whose body is not followed`,
          };
    }
    return {
      kind: "unsupported",
      reason: "the factory calls an unrecognised member expression",
    };
  }
  if (type === "FunctionExpression" || type === "ArrowFunctionExpression")
    return {
      kind: "unsupported",
      reason: "the factory calls an inline helper whose body is not followed",
    };
  return ok;
};

/** 파일을 읽어 `visit`의 규칙으로 한 번 훑는다. */
function scan(file: string, text: string, create: Rule.RuleModule["create"]) {
  const linter = new Linter({ configType: "flat" });
  const [unread] = linter.verify(
    text,
    [
      {
        files: [`**/*.{${codeFormatNames.join(",")}}`],
        languageOptions: {
          parser: tseslint.parser,
          ecmaVersion: "latest",
          sourceType: "module",
        },
        plugins: { loads: { rules: { scan: { create } } } },
        rules: { "loads/scan": "error" },
      },
    ],
    // 설정은 이름의 확장자로만 고른다: 작업 폴더 밖 경로는 어느 설정에도 들지 않는다.
    `scanned${extname(file)}`
  );
  if (unread) throw new MockLoadUnread(file, unread);
}

const addFactoryLoad = (
  factories: { mocked: string; loads: string[] }[],
  mocked: string,
  load: string
) => {
  const entry = factories.find((each) => each.mocked === mocked);
  if (entry) entry.loads.push(load);
  else factories.push({ mocked, loads: [load] });
};

/** factory마다 그 대상 이름과 factory 안의 즉시 실행 동적 가져오기, 판정하지 못한 자리. */
function mockFactories(file: string, text: string) {
  const factories: { mocked: string; loads: string[] }[] = [];
  const unsupported: MockLoadUnsupported[] = [];
  let mockCalls = 0;
  scan(file, text, (context) => ({
    CallExpression(node: Node & { type: "CallExpression" }) {
      const args = viMockArguments(node);
      if (args === undefined) return;
      mockCalls += 1;
      const mocked = stringLiteral(args[0]);
      if (mocked === undefined) {
        unsupported.push(
          new MockLoadUnsupported(
            file,
            "the vi.mock target is not a string literal"
          )
        );
        return;
      }
      if (args.length < 2) return;
      const factory = args[1];
      const factoryType = field(factory, "type");
      if (
        factoryType !== "ArrowFunctionExpression" &&
        factoryType !== "FunctionExpression"
      ) {
        unsupported.push(
          new MockLoadUnsupported(
            file,
            "the vi.mock factory is not an inline function"
          )
        );
        return;
      }
      const params = factoryParameters(factory);
      const parts = factoryParts(factory);
      for (const { node: importNode, functions } of parts.imports) {
        if (functions.length > 0) {
          const nearest = functions.at(-1);
          if (
            nearest !== undefined &&
            functionDeferred(nearest, context, new Set())
          )
            continue;
          unsupported.push(
            new MockLoadUnsupported(
              file,
              "the factory calls or passes a nested function whose imports are not followed"
            )
          );
          continue;
        }
        const load = stringLiteral(field(importNode, "source"));
        if (load === undefined) {
          unsupported.push(
            new MockLoadUnsupported(
              file,
              "the factory has a dynamic import without a literal specifier"
            )
          );
          continue;
        }
        addFactoryLoad(factories, mocked, load);
      }
      const found = new Set<string>();
      for (const call of parts.calls) {
        const outcome = topLevelCall(call, context, params);
        switch (outcome.kind) {
          case "ok":
            break;
          case "load":
            addFactoryLoad(factories, mocked, outcome.specifier);
            break;
          case "unsupported":
            if (!found.has(outcome.reason)) {
              found.add(outcome.reason);
              unsupported.push(new MockLoadUnsupported(file, outcome.reason));
            }
            break;
          default:
            outcome satisfies never;
        }
      }
    },
  }));
  return { mockCalls, factories, unsupported };
}

/** 파일이 읽히는 동안 함께 읽히는 이름: 형 전용이 아닌 정적 가져오기·다시 내보내기·require와 최상위 동적 가져오기. */
function valueLoads(file: string, text: string) {
  const loads: string[] = [];
  const unsupported: MockLoadUnsupported[] = [];
  scan(file, text, (context) => {
    const sites = importSites(context, (site) => {
      if (site.kind === "dynamic" || site.kind === "resolve") return;
      if (site.typeOnly) return;
      if (
        site.names.length > 0 &&
        site.names.every((name) => name.typeOnly === true)
      )
        return;
      loads.push(site.source);
    });
    return {
      ...sites,
      ImportExpression(node: Node & { type: "ImportExpression" }) {
        const nearest = nearestFunction(node, context);
        if (
          nearest !== undefined &&
          functionDeferred(nearest, context, new Set())
        )
          return;
        const source = stringLiteral(field(node, "source"));
        if (nearest !== undefined) {
          unsupported.push(
            new MockLoadUnsupported(
              file,
              "a loaded module calls a helper whose dynamic imports are not followed"
            )
          );
          return;
        }
        if (source === undefined) {
          unsupported.push(
            new MockLoadUnsupported(
              file,
              "a dynamic import has no literal specifier"
            )
          );
          return;
        }
        loads.push(source);
      },
    };
  });
  return { loads, unsupported };
}

const outsideName = (specifier: string) =>
  isBuiltin(specifier) ? `node:${specifier.replace(/^node:/, "")}` : specifier;

/** 시험 파일의 대역 factory를 분석해 불러오는 파일과 판정하지 못한 자리를 돌려준다. */
export function analyzeMockLoads(
  testFile: string,
  source: ModuleSource
): MockLoadAnalysis {
  const identity = (from: string, specifier: string): ResolvedIdentity => {
    const resolved = source.resolve(from, specifier);
    return "file" in resolved
      ? { key: resolved.file, file: resolved.file }
      : { key: outsideName(resolved.outside) };
  };
  const readable = (file: string) => {
    try {
      return source.read(file);
    } catch (error) {
      throw new MockLoadUnresolved(file, { cause: error });
    }
  };
  const loadsOf = new Map<
    string,
    { loads: ResolvedIdentity[]; unsupported: MockLoadUnsupported[] }
  >();
  const loadsFrom = (file: string) => {
    let found = loadsOf.get(file);
    if (found === undefined) {
      const loaded = valueLoads(file, readable(file));
      found = {
        loads: loaded.loads.map((specifier) => identity(file, specifier)),
        unsupported: loaded.unsupported,
      };
      loadsOf.set(file, found);
    }
    return found;
  };
  const { mockCalls, factories, unsupported } = mockFactories(
    testFile,
    readable(testFile)
  );
  const diagnostics: MockLoadFinding[] = [...unsupported];
  const seenUnsupported = new Set<MockLoadUnsupported>(unsupported);
  const addUnsupported = (each: MockLoadUnsupported) => {
    if (seenUnsupported.has(each)) return;
    seenUnsupported.add(each);
    diagnostics.push(each);
  };
  for (const { mocked, loads } of factories) {
    const target = identity(testFile, mocked).key;
    for (const load of loads) {
      const start = identity(testFile, load);
      if (start.key === target || start.file === undefined) continue;
      // 너비 우선으로 따라가 가장 짧은 고리를 보인다.
      const cameFrom = new Map<string, string | undefined>([
        [start.key, undefined],
      ]);
      const queue = [start.file];
      for (const file of queue) {
        const from = loadsFrom(file);
        for (const problem of from.unsupported) addUnsupported(problem);
        for (const next of from.loads) {
          if (cameFrom.has(next.key)) continue;
          cameFrom.set(next.key, file);
          if (next.key === target) {
            const chain: string[] = [];
            for (
              let at: string | undefined = next.key;
              at !== undefined;
              at = cameFrom.get(at)
            )
              chain.unshift(at);
            diagnostics.push(new MockLoadCycle(testFile, mocked, load, chain));
            break;
          }
          if (next.file !== undefined) queue.push(next.file);
        }
        if (
          diagnostics.some(
            (each) =>
              each instanceof MockLoadCycle &&
              each.testFile === testFile &&
              each.mocked === mocked &&
              each.load === load
          )
        )
          break;
      }
    }
  }
  return { mockCalls, diagnostics };
}

/** 시험 파일의 대역 factory마다, 불러오는 파일이 값 가져오기로 대역 대상에 닿는 고리. */
export function mockLoadCycles(
  testFile: string,
  source: ModuleSource
): MockLoadCycle[] {
  const { diagnostics } = analyzeMockLoads(testFile, source);
  const unsupported = diagnostics.find(
    (each): each is MockLoadUnsupported => each instanceof MockLoadUnsupported
  );
  if (unsupported !== undefined) throw unsupported;
  return diagnostics.filter(
    (each): each is MockLoadCycle => each instanceof MockLoadCycle
  );
}
