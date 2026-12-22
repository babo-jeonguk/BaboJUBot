// `vi.mock(대상, factory)`의 factory가 불러오는 파일이 값 가져오기로 그 대상에 닿으면, 대상의 적재가 factory를, factory가 그 파일을,
// 그 파일이 다시 대상을 기다려 시험 파일이 시작하지 못하고 시간 초과로만 보인다. 지연 여부는 추정하지 않고 모든 적재 부름을 지금 도는 것으로
// 본다. 정적 import 이름을 factory가 바로 읽으면 vitest가 그 자리에서 실패시키므로, 이 검사는 factory가 새로 시작하는 적재만 본다.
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

const skippedKeys = new Set(["parent", "loc", "range", "tokens", "comments"]);

const isRuleNode = (value: unknown): value is Node =>
  typeof value === "object" &&
  value !== null &&
  typeof field(value, "type") === "string";

const childEntries = (node: unknown): [string, unknown][] =>
  typeof node === "object" && node !== null
    ? Object.entries(node).filter(([key]) => !skippedKeys.has(key))
    : [];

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

const rangeOf = (node: unknown): readonly [number, number] | undefined => {
  const range = field(node, "range");
  return Array.isArray(range) &&
    typeof range[0] === "number" &&
    typeof range[1] === "number"
    ? [range[0], range[1]]
    : undefined;
};

const inside = (node: unknown, root: unknown) => {
  const at = rangeOf(node);
  const around = rangeOf(root);
  return (
    at !== undefined &&
    around !== undefined &&
    at[0] >= around[0] &&
    at[1] <= around[1]
  );
};

/** 값이 아니라 이름 자리(속성 이름, 멤버 이름)에 쓰인 식별자. */
const namePosition = (node: unknown, parent: unknown) => {
  const type = field(parent, "type");
  if (type === "MemberExpression")
    return (
      field(parent, "property") === node && field(parent, "computed") !== true
    );
  if (
    type === "Property" ||
    type === "MethodDefinition" ||
    type === "PropertyDefinition"
  )
    return (
      field(parent, "key") === node &&
      field(parent, "computed") !== true &&
      field(parent, "shorthand") !== true
    );
  return false;
};

/** 형만 담는 마디는 값을 불러오지 않는다. 식을 감싼 형 단언은 그 식만 본다. */
const typeOnlyNode = (type: string) =>
  type.startsWith("TS") &&
  type !== "TSAsExpression" &&
  type !== "TSNonNullExpression" &&
  type !== "TSSatisfiesExpression" &&
  type !== "TSTypeAssertion" &&
  type !== "TSInstantiationExpression";

type Loads = { loads: string[]; reasons: Set<string> };

/**
 * `root` 아래의 모든 식을 지연 여부와 상관없이 지금 도는 것으로 보고 적재 부름을 모은다. 적재 수단은 바로 부르는 모양만 받는다:
 * `import("이름")`, `vi.importActual/importMock("이름")`, `require("이름")`. 같은 파일의 바깥 선언을 쓰면 그 선언(함수 본문이나
 * 선언식) 안의 적재 부름도 같은 규칙으로 본다.
 */
function collectLoads(
  context: Context,
  root: unknown,
  found: Loads,
  followed: Set<unknown>
) {
  const refuse = (reason: string) => found.reasons.add(reason);
  const follow = (declaration: unknown) => {
    if (declaration === undefined || followed.has(declaration)) return;
    followed.add(declaration);
    collectLoads(context, declaration, found, followed);
  };
  const literalArgument = (call: unknown) =>
    stringLiteral(field(field(call, "arguments"), "0"));
  const reference = (node: Node, name: string) => {
    if (name === "createRequire") {
      refuse("createRequire is used");
      return;
    }
    const variable = variableNamed(context, node, name);
    const definition = variable?.defs[0];
    if (definition === undefined || inside(definition.node, root)) return;
    switch (definition.type) {
      case "FunctionName":
      case "ClassName":
        follow(definition.node);
        return;
      case "Variable":
        follow(field(definition.node, "init"));
        return;
      default:
        return;
    }
  };
  const visit = (value: unknown, parent: unknown) => {
    if (Array.isArray(value)) {
      for (const each of value) visit(each, parent);
      return;
    }
    const type = field(value, "type");
    if (typeof type !== "string" || !isRuleNode(value)) return;
    if (typeOnlyNode(type)) return;
    if (type === "ImportExpression") {
      const source = stringLiteral(field(value, "source"));
      if (source === undefined)
        refuse("a dynamic import has no literal specifier");
      else found.loads.push(source);
    }
    if (type === "CallExpression") {
      const callee = field(value, "callee");
      const calleeType = field(callee, "type");
      if (calleeType === "Identifier" && field(callee, "name") === "require") {
        const source = literalArgument(value);
        if (source === undefined) refuse("require has no literal specifier");
        else found.loads.push(source);
        for (const [key, child] of childEntries(value))
          if (key !== "callee") visit(child, value);
        return;
      }
      if (
        calleeType === "MemberExpression" &&
        field(callee, "computed") === false &&
        field(field(callee, "object"), "type") === "Identifier" &&
        field(field(callee, "object"), "name") === "vi"
      ) {
        const method = field(field(callee, "property"), "name");
        if (method === "importActual" || method === "importMock") {
          const source = literalArgument(value);
          if (source === undefined)
            refuse(`vi.${String(method)} has no literal specifier`);
          else found.loads.push(source);
        }
      }
    }
    if (type === "Identifier" && !namePosition(value, parent)) {
      const name = field(value, "name");
      if (name === "require") refuse("require is used other than called");
      else if (typeof name === "string") reference(value, name);
    }
    for (const [, child] of childEntries(value)) visit(child, value);
  };
  visit(root, field(root, "parent"));
}

/** 파일을 읽어 `create`의 규칙으로 한 번 훑는다. */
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

/** `vi`를 `vi.이름` 말고 다른 모양(별칭, 구조 분해, 계산한 이름, 값으로 넘김)으로 쓰면 그 자리의 적재를 볼 수 없다. */
const viReferenceRefusal = (node: Node): string | undefined => {
  const parent = field(node, "parent");
  const type = field(parent, "type");
  if (type === "MemberExpression" && field(parent, "object") === node)
    return field(parent, "computed") === true
      ? "vi is used as the object of a computed member"
      : undefined;
  if (type === "ImportSpecifier")
    return field(field(parent, "local"), "name") === "vi"
      ? undefined
      : "vi is imported under another name";
  if (type === "VariableDeclarator" && field(parent, "id") === node)
    return undefined;
  return "vi is used other than as vi.<name>";
};

/** factory마다 그 대상 이름과 factory가 부르는 적재, 판정하지 못한 자리. */
function mockFactories(file: string, text: string) {
  const factories: { mocked: string; loads: string[] }[] = [];
  const reasons = new Set<string>();
  let mockCalls = 0;
  scan(file, text, (context) => ({
    ImportSpecifier(node: Node & { type: "ImportSpecifier" }) {
      const imported = field(node, "imported");
      if (
        field(imported, "name") === "vi" &&
        field(field(node, "local"), "name") !== "vi"
      )
        reasons.add("vi is imported under another name");
    },
    ImportNamespaceSpecifier(
      node: Node & { type: "ImportNamespaceSpecifier" }
    ) {
      if (stringLiteral(field(field(node, "parent"), "source")) === "vitest")
        reasons.add("vitest is imported as a namespace");
    },
    Identifier(node: Node & { type: "Identifier" }) {
      if (field(node, "name") !== "vi") return;
      const parent = field(node, "parent");
      // 형 자리의 vi(예: `typeof vi`)는 값을 불러오지 않는다.
      const parentType = field(parent, "type");
      if (typeof parentType === "string" && parentType.startsWith("TS")) return;
      const refusal = viReferenceRefusal(node);
      if (refusal !== undefined) reasons.add(refusal);
    },
    CallExpression(node: Node & { type: "CallExpression" }) {
      const args = viMockArguments(node);
      if (args === undefined) return;
      mockCalls += 1;
      const mocked = stringLiteral(args[0]);
      if (mocked === undefined) {
        reasons.add("the vi.mock target is not a string literal");
        return;
      }
      if (args.length < 2) return;
      const factory = args[1];
      const factoryType = field(factory, "type");
      if (
        factoryType !== "ArrowFunctionExpression" &&
        factoryType !== "FunctionExpression"
      ) {
        reasons.add("the vi.mock factory is not an inline function");
        return;
      }
      const found: Loads = { loads: [], reasons };
      collectLoads(context, factory, found, new Set([factory]));
      for (const load of found.loads) addFactoryLoad(factories, mocked, load);
    },
  }));
  const unsupported = [...reasons].map(
    (reason) => new MockLoadUnsupported(file, reason)
  );
  return { mockCalls, factories, unsupported };
}

/** 파일이 읽히는 동안 불러올 수 있는 이름: 형 전용이 아닌 정적 가져오기·다시 내보내기·require와, 어디에 있든 모든 동적 가져오기. */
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
        const source = stringLiteral(field(node, "source"));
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
