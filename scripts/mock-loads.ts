// `vi.mock`·`vi.doMock`(대상, factory)의 factory가 `import("…")`로 불러오는 파일이 값 가져오기로 그 대상에 닿으면, 대상과 factory가
// 서로 기다려 시험이 시작하지 못하고 시간 초과로만 보인다. 이 검사는 그 흔한 모양에 이름과 경로를 붙여 진단을 돕는다. 다른 모양의
// 멈춤은 거짓 통과가 아니라 step 시한으로만 보인다.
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
      `${testFile}: the mock factory for "${mocked}" loads "${load}", which reaches the mocked module by value imports (${chain.join(" -> ")}); import its types only, or load what the factory needs from a module that does not reach it`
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

type Node = Rule.Node;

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

/** `vi.mock(…)`·`vi.doMock(…)` 부름이면 그 인수들. */
const viMockArguments = (node: unknown): readonly unknown[] | undefined => {
  const callee = field(node, "callee");
  const args = field(node, "arguments");
  const method = field(field(callee, "property"), "name");
  return field(node, "type") === "CallExpression" &&
    field(callee, "type") === "MemberExpression" &&
    field(callee, "computed") === false &&
    field(field(callee, "object"), "type") === "Identifier" &&
    field(field(callee, "object"), "name") === "vi" &&
    (method === "mock" || method === "doMock") &&
    Array.isArray(args)
    ? args
    : undefined;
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

/** 대역 부름의 수와, factory마다 그 대상 이름과 factory 안(중첩 함수 포함)의 `import("…")` 이름들. */
function mockFactories(file: string, text: string) {
  const found: { mocked: string; loads: string[] }[] = [];
  let mockCalls = 0;
  scan(file, text, (context) => ({
    CallExpression(node: Node & { type: "CallExpression" }) {
      if (viMockArguments(node) !== undefined) mockCalls += 1;
    },
    ImportExpression(node: Node & { type: "ImportExpression" }) {
      const load = stringLiteral(node.source);
      if (load === undefined) return;
      const around: unknown[] = [
        ...context.sourceCode.getAncestors(node),
        node,
      ];
      for (let index = around.length - 2; index >= 0; index--) {
        const args = viMockArguments(around[index]);
        if (args === undefined || args[1] !== around[index + 1]) continue;
        const mocked = stringLiteral(args[0]);
        if (mocked === undefined) return;
        const entry = found.find((each) => each.mocked === mocked);
        if (entry) entry.loads.push(load);
        else found.push({ mocked, loads: [load] });
        return;
      }
    },
  }));
  return { mockCalls, found };
}

/** 파일이 읽히는 동안 함께 읽히는 이름: 형 전용이 아닌 정적 가져오기·다시 내보내기·require. */
function valueLoads(file: string, text: string) {
  const found: string[] = [];
  scan(file, text, (context) =>
    importSites(context, (site) => {
      switch (site.kind) {
        case "dynamic":
        case "resolve":
          return;
        case "import":
        case "export":
        case "require":
          break;
      }
      // vi.importActual·importMock은 불릴 때 시작하는 적재다.
      if (site.loader.startsWith("vi.")) return;
      if (site.typeOnly) return;
      if (
        site.names.length > 0 &&
        site.names.every((name) => name.typeOnly === true)
      )
        return;
      found.push(site.source);
    })
  );
  return found;
}

const outsideName = (specifier: string) =>
  isBuiltin(specifier) ? `node:${specifier.replace(/^node:/, "")}` : specifier;

export type MockLoadAnalysis = { mockCalls: number; cycles: MockLoadCycle[] };

/**
 * 시험 파일의 대역 부름 수와, factory마다 불러오는 파일이 값 가져오기로 대역 대상에 닿는 고리를 찾는 함수. 읽어 낸 파일의 가져오기는
 * 그 함수로 보는 시험 파일들이 함께 쓴다.
 */
export function mockLoadAnalysis(
  source: ModuleSource
): (testFile: string) => MockLoadAnalysis {
  const identity = (from: string, specifier: string) => {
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
  const loadsOf = new Map<string, ReturnType<typeof identity>[]>();
  const loadsFrom = (file: string) => {
    let loads = loadsOf.get(file);
    if (loads === undefined) {
      loads = valueLoads(file, readable(file)).map((specifier) =>
        identity(file, specifier)
      );
      loadsOf.set(file, loads);
    }
    return loads;
  };
  return (testFile) => {
    const { mockCalls, found } = mockFactories(testFile, readable(testFile));
    const cycles = found.flatMap(({ mocked, loads }) => {
      const target = identity(testFile, mocked).key;
      return loads.flatMap((load) => {
        const start = identity(testFile, load);
        if (start.key === target || start.file === undefined) return [];
        // 너비 우선으로 따라가 가장 짧은 고리를 보인다.
        const cameFrom = new Map<string, string | undefined>([
          [start.key, undefined],
        ]);
        const queue = [start.file];
        for (const file of queue)
          for (const next of loadsFrom(file)) {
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
              return [new MockLoadCycle(testFile, mocked, load, chain)];
            }
            if (next.file !== undefined) queue.push(next.file);
          }
        return [];
      });
    });
    return { mockCalls, cycles };
  };
}
