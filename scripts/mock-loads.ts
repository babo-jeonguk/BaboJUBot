// `vi.mock(대상, factory)`의 factory가 부르는 적재가 대상에 닿으면 대상과 factory가 서로 기다려 시험이 시간 초과로만 보인다. 지연 여부는
// 추정하지 않고 모든 적재 부름을 지금 도는 것으로 본다. factory가 쓰는 정적 import 이름은 그 모듈의 정적 범위 안 동적 적재만 시작점으로
// 더한다: 정적으로 대상에 닿는 이름을 바로 읽으면 vitest가 그 자리에서 실패시키지만, 불릴 때 동적으로 닿는 도움은 멈춘다.
import { isBuiltin } from "node:module";
import { extname } from "node:path";
import { Linter, type Rule } from "eslint";
import tseslint from "typescript-eslint";
import { combineVisitors, importSites } from "./eslint-imports.mjs";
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

/** `loads`: factory가 바로 부르는 적재. `helpers`: factory가 쓰는 값 이름을 정적으로 가져온 곳. */
type Loads = { loads: string[]; helpers: string[]; reasons: Set<string> };

type LoadCall =
  | { by: "import()" | "require" | "vi"; source: string }
  | { by: "import()" | "require" | "vi"; refusal: string };

/** 적재 부름의 분류(factory와 따라간 모듈이 함께 쓴다): `import("이름")`, `require("이름")`, `vi.importActual/importMock("이름")`. */
function loadCall(node: unknown): LoadCall | undefined {
  const literalArgument = () =>
    stringLiteral(field(field(node, "arguments"), "0"));
  const type = field(node, "type");
  if (type === "ImportExpression") {
    const source = stringLiteral(field(node, "source"));
    return source === undefined
      ? { by: "import()", refusal: "a dynamic import has no literal specifier" }
      : { by: "import()", source };
  }
  if (type !== "CallExpression") return undefined;
  const callee = field(node, "callee");
  const calleeType = field(callee, "type");
  if (calleeType === "Identifier" && field(callee, "name") === "require") {
    const source = literalArgument();
    return source === undefined
      ? { by: "require", refusal: "require has no literal specifier" }
      : { by: "require", source };
  }
  if (
    calleeType !== "MemberExpression" ||
    field(callee, "computed") !== false ||
    field(field(callee, "object"), "type") !== "Identifier" ||
    field(field(callee, "object"), "name") !== "vi"
  )
    return undefined;
  const method = field(field(callee, "property"), "name");
  if (method !== "importActual" && method !== "importMock") return undefined;
  const source = literalArgument();
  return source === undefined
    ? { by: "vi", refusal: `vi.${method} has no literal specifier` }
    : { by: "vi", source };
}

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
        // 선언식뿐 아니라 이름에 대입하는 모든 식을 따라간다(대상을 본문에서 나중에 불러오면 대입이 끝난 뒤일 수 있다).
        for (const each of variable?.references ?? [])
          if (each.writeExpr) follow(each.writeExpr);
        return;
      case "ImportBinding": {
        const declaration = field(definition.node, "parent");
        const source = stringLiteral(field(declaration, "source"));
        if (
          source !== undefined &&
          field(declaration, "importKind") !== "type" &&
          field(definition.node, "importKind") !== "type"
        )
          found.helpers.push(source);
        return;
      }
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
    const load = loadCall(value);
    if (load !== undefined) {
      if ("refusal" in load) refuse(load.refusal);
      else found.loads.push(load.source);
      switch (load.by) {
        case "require":
          // callee의 `require`는 부름이므로 "부르지 않고 씀"으로 세지 않는다.
          for (const [key, child] of childEntries(value))
            if (key !== "callee") visit(child, value);
          return;
        case "import()":
        case "vi":
          break;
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

const addFactoryLoads = (
  factories: { mocked: string; loads: string[]; helpers: string[] }[],
  mocked: string,
  found: Loads
) => {
  const entry = factories.find((each) => each.mocked === mocked);
  if (entry) {
    entry.loads.push(...found.loads);
    entry.helpers.push(...found.helpers);
  } else factories.push({ mocked, loads: found.loads, helpers: found.helpers });
};

/** `vi`를 `vi.이름` 말고 다른 모양(별칭, 구조 분해, 계산한 이름, 값으로 넘김)으로 쓰면 그 자리의 적재를 볼 수 없다. */
/** 바로 불러야만 적재·대역을 볼 수 있는 `vi`의 이름. 값으로 넘기거나 담으면 그 부름을 따라갈 수 없다. */
const viLoadingNames = new Set([
  "mock",
  "doMock",
  "importActual",
  "importMock",
]);

/**
 * `vi`는 `vi.이름` 멤버로만 받고, 적재·대역 이름은 그 멤버가 바로 부르는 callee일 때만 받는다. 형 질의(`typeof vi`)만 형 자리로
 * 건너뛴다. 나머지 모양(별칭, 형 단언으로 감쌈, 계산한 이름, 값으로 넘김)은 그 자리의 적재를 볼 수 없다.
 */
const viReferenceRefusal = (node: Node): string | undefined => {
  const parent = field(node, "parent");
  const type = field(parent, "type");
  // 형 질의(`typeof vi`, `typeof vi.이름`)는 값을 쓰지 않는다.
  let query: unknown = parent;
  while (field(query, "type") === "TSQualifiedName")
    query = field(query, "parent");
  if (field(query, "type") === "TSTypeQuery") return undefined;
  if (type === "VariableDeclarator" && field(parent, "id") === node)
    return undefined;
  if (type === "ImportSpecifier")
    return field(field(parent, "local"), "name") === "vi"
      ? undefined
      : "vi is imported under another name";
  if (type !== "MemberExpression" || field(parent, "object") !== node)
    return "vi is used other than as vi.<name>";
  if (field(parent, "computed") === true)
    return "vi is used as the object of a computed member";
  const name = field(field(parent, "property"), "name");
  if (typeof name !== "string" || !viLoadingNames.has(name)) return undefined;
  const call = field(parent, "parent");
  return field(call, "type") === "CallExpression" &&
    field(call, "callee") === parent
    ? undefined
    : `vi.${name} is used other than called`;
};

/** factory마다 그 대상 이름과 factory가 부르는 적재, 판정하지 못한 자리. */
function mockFactories(file: string, text: string) {
  const factories: { mocked: string; loads: string[]; helpers: string[] }[] =
    [];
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
      const found: Loads = { loads: [], helpers: [], reasons };
      collectLoads(context, factory, found, new Set([factory]));
      addFactoryLoads(factories, mocked, found);
    },
  }));
  const unsupported = [...reasons].map(
    (reason) => new MockLoadUnsupported(file, reason)
  );
  return { mockCalls, factories, unsupported };
}

/**
 * 파일이 불러올 수 있는 이름. `statics`: 파일이 읽힐 때 함께 읽히는 형 전용이 아닌 정적 가져오기·다시 내보내기·`import =`와 require.
 * `dynamics`: 불릴 때 시작할 수 있는 적재(어디에 있든 모든 동적 가져오기와 require). require는 둘 다에 든다.
 */
function valueLoads(file: string, text: string) {
  const statics: string[] = [];
  const dynamics: string[] = [];
  const unsupported: MockLoadUnsupported[] = [];
  scan(file, text, (context) => {
    const sites = importSites(context, (site) => {
      if (site.kind === "dynamic" || site.kind === "resolve") return;
      // vi.importActual·importMock은 불릴 때 시작하는 적재라 아래 분류가 센다.
      if (site.loader.startsWith("vi.")) return;
      if (site.typeOnly) return;
      if (
        site.names.length > 0 &&
        site.names.every((name) => name.typeOnly === true)
      )
        return;
      statics.push(site.source);
      if (site.kind === "require" && site.loader !== "import =")
        dynamics.push(site.source);
    });
    // 정적 가져오기와 require는 importSites가 이름 풀기까지 본다. 그 밖의 적재 부름은 factory와 같은 분류로 센다.
    const counted = (node: unknown) => {
      const load = loadCall(node);
      if (load === undefined) return;
      if ("refusal" in load) {
        unsupported.push(new MockLoadUnsupported(file, load.refusal));
        return;
      }
      switch (load.by) {
        case "require":
          return;
        case "import()":
        case "vi":
          dynamics.push(load.source);
          return;
      }
    };
    return combineVisitors(sites, {
      ImportExpression: counted,
      CallExpression: counted,
    });
  });
  return { statics, dynamics, unsupported };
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
  type FileLoads = {
    statics: ResolvedIdentity[];
    dynamics: { at: ResolvedIdentity }[];
    unsupported: MockLoadUnsupported[];
  };
  const loadsOf = new Map<string, FileLoads>();
  const loadsFrom = (file: string) => {
    let found = loadsOf.get(file);
    if (found === undefined) {
      const loaded = valueLoads(file, readable(file));
      found = {
        statics: loaded.statics.map((specifier) => identity(file, specifier)),
        dynamics: loaded.dynamics.map((specifier) => ({
          at: identity(file, specifier),
        })),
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
  /** 처음 읽은 곳에서 너비 우선으로 모든 적재를 따라가, 대상에 닿는 가장 짧은 차례를 돌려준다. */
  const reach = (start: ResolvedIdentity, target: string) => {
    if (start.key === target || start.file === undefined) return undefined;
    const cameFrom = new Map<string, string | undefined>([
      [start.key, undefined],
    ]);
    const queue = [start.file];
    for (const file of queue) {
      const from = loadsFrom(file);
      for (const problem of from.unsupported) addUnsupported(problem);
      for (const next of [...from.statics, ...from.dynamics.map((d) => d.at)]) {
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
          return chain;
        }
        if (next.file !== undefined) queue.push(next.file);
      }
    }
    return undefined;
  };
  /** 도움 모듈이 정적으로 닿는 파일마다 그 파일까지의 차례(대상은 들어가지 않는다). */
  const staticClosure = (helper: ResolvedIdentity, target: string) => {
    const paths = new Map<string, string[]>();
    if (helper.key === target || helper.file === undefined) return paths;
    paths.set(helper.file, [helper.file]);
    const queue = [helper.file];
    for (const file of queue) {
      const from = loadsFrom(file);
      for (const problem of from.unsupported) addUnsupported(problem);
      for (const next of from.statics) {
        if (next.key === target || next.file === undefined) continue;
        if (paths.has(next.file)) continue;
        paths.set(next.file, [...(paths.get(file) ?? [file]), next.file]);
        queue.push(next.file);
      }
    }
    return paths;
  };
  /** 도움 모듈의 정적 범위 안 동적 적재 중 대상에 닿는 첫 차례(도움 → 동적 적재가 있는 파일 → … → 대상). */
  const helperCycle = (helper: ResolvedIdentity, target: string) => {
    for (const [file, path] of staticClosure(helper, target))
      for (const { at } of loadsFrom(file).dynamics) {
        const chain = reach(at, target);
        if (chain !== undefined) return [...path, ...chain];
      }
    return undefined;
  };
  for (const { mocked, loads, helpers } of factories) {
    const target = identity(testFile, mocked).key;
    for (const load of new Set(loads)) {
      const chain = reach(identity(testFile, load), target);
      if (chain !== undefined)
        diagnostics.push(new MockLoadCycle(testFile, mocked, load, chain));
    }
    for (const name of new Set(helpers)) {
      const chain = helperCycle(identity(testFile, name), target);
      if (chain !== undefined)
        diagnostics.push(new MockLoadCycle(testFile, mocked, name, chain));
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
