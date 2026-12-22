import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkMockLoads, checkedTestFiles } from "./check-mock-loads.ts";
import {
  MockLoadCycle,
  MockLoadUnresolved,
  MockLoadUnsupported,
  analyzeMockLoads,
  mockLoadCycles,
  type ModuleSource,
} from "./mock-loads.ts";
import { isTestFile } from "./test-files.mjs";

const root = path.posix.resolve("/repository");
const at = (file: string) => path.posix.join(root, file);

/** 글로 주는 저장소: 상대 이름은 파일로, 그 밖은 바깥 이름으로 푼다. */
const files = (texts: Record<string, string>): ModuleSource => ({
  read: (file) => {
    const text = texts[path.posix.relative(root, file)];
    if (text === undefined) throw new Error(`no file ${file}`);
    return text;
  },
  resolve: (from, specifier) =>
    specifier.startsWith(".")
      ? { file: path.posix.resolve(path.posix.dirname(from), specifier) }
      : { outside: specifier },
});

const cyclesOf = (texts: Record<string, string>) =>
  mockLoadCycles(at("src/a.test.ts"), files(texts)).map((cycle) => {
    assert.ok(cycle instanceof MockLoadCycle);
    return {
      code: cycle.code,
      mocked: cycle.mocked,
      load: cycle.load,
      chain: cycle.chain.map((file) =>
        path.posix.isAbsolute(file) ? path.posix.relative(root, file) : file
      ),
    };
  });

const unsupportedDiagnosticsOf = (texts: Record<string, string>) =>
  analyzeMockLoads(at("src/a.test.ts"), files(texts)).diagnostics.map(
    (each) => {
      assert.ok(each instanceof MockLoadUnsupported);
      return { code: each.code, reason: each.reason };
    }
  );

const fixtureRoot = fileURLToPath(
  new URL("./fixtures/mock-loads", import.meta.url)
);
const fixtureSource: ModuleSource = {
  read: (file) => readFileSync(file, "utf8"),
  resolve: (from, specifier) =>
    specifier.startsWith(".")
      ? { file: path.resolve(path.dirname(from), specifier) }
      : { outside: specifier },
};
const fixtureFiles = () =>
  readdirSync(fixtureRoot)
    .map((name) => `scripts/fixtures/mock-loads/${name}`)
    .filter(isTestFile)
    .sort()
    .map((file) => path.join(fixtureRoot, path.basename(file)));

const fixtureRelative = (file: string) =>
  path.relative(fixtureRoot, file).split(path.sep).join("/");

test("finds a mock factory whose loaded helper reaches the mocked module through value imports", () => {
  assert.deepEqual(
    cyclesOf({
      "src/a.test.ts": `
        import { vi } from "vitest";
        vi.mock("./target.ts", async () => {
          const { helper } = await import("./helper.ts");
          return { run: helper };
        });
      `,
      "src/helper.ts": `export { signal } from "./signal.ts"; export const helper = 1;`,
      "src/signal.ts": `import { start } from "./target.ts"; export const signal = start;`,
      "src/target.ts": `export const start = 1;`,
    }),
    [
      {
        code: "MOCK_LOAD_CYCLE",
        mocked: "./target.ts",
        load: "./helper.ts",
        chain: ["src/helper.ts", "src/signal.ts", "src/target.ts"],
      },
    ]
  );
});

test("finds a mocked outside module that a loaded helper imports", () => {
  assert.deepEqual(
    cyclesOf({
      "src/a.test.ts": `
        vi.mock("node:fs/promises", async () => ({ ...(await import("./helper.ts")) }));
      `,
      "src/helper.ts": `import { readFile } from "fs/promises"; export const read = readFile;`,
    }),
    [
      {
        code: "MOCK_LOAD_CYCLE",
        mocked: "node:fs/promises",
        load: "./helper.ts",
        chain: ["src/helper.ts", "node:fs/promises"],
      },
    ]
  );
});

test("passes helpers that reach the mocked module only through type imports", () => {
  assert.deepEqual(
    cyclesOf({
      "src/a.test.ts": `
        vi.mock("./target.ts", async () => ({ ...(await import("./helper.ts")) }));
        vi.mock("./other.ts", async (importOriginal) => ({ ...(await importOriginal()) }));
      `,
      "src/helper.ts": `
        import type { Start } from "./target.ts";
        import { type Kind, value } from "./values.ts";
        export { type Shape } from "./target.ts";
        export const helper: Start | Kind = value;
      `,
      "src/values.ts": `import type { start } from "./target.ts"; export type Kind = typeof start; export const value = 1;`,
      "src/target.ts": `export const start = 1; export type Start = number; export type Shape = {};`,
      "src/other.ts": `export const other = 1;`,
    }),
    []
  );
});

test("refuses a load it cannot resolve instead of passing it", () => {
  const source = files({
    "src/a.test.ts": `vi.mock("./target.ts", async () => ({ ...(await import("./missing.ts")) }));`,
  });
  assert.throws(
    () => mockLoadCycles(at("src/a.test.ts"), source),
    (error: unknown) =>
      error instanceof MockLoadUnresolved &&
      error.code === "MOCK_LOAD_UNRESOLVED" &&
      error.file === at("src/missing.ts")
  );
});

test("refuses a non-literal mock target instead of passing it", () => {
  const source = files({
    "src/a.test.ts": `const target = "./target.ts";\nvi.mock(target, async () => ({ ...(await import("./helper.ts")) }));`,
    "src/helper.ts": `export const helper = 1;`,
  });
  assert.throws(
    () => mockLoadCycles(at("src/a.test.ts"), source),
    (error: unknown) =>
      error instanceof MockLoadUnsupported &&
      error.code === "MOCK_LOAD_UNSUPPORTED"
  );
});

// 지연 여부는 추정하지 않는다: 같은 파일의 바깥 함수도, 나중에 부를 함수 안의 적재도 지금 도는 적재로 센다.
test("follows the body of a same-file helper the factory uses", () => {
  assert.deepEqual(
    cyclesOf({
      "src/a.test.ts": `async function load() { return await import("./helper.ts"); }\nvi.mock("./target.ts", async () => load());`,
      "src/helper.ts": `export { start } from "./target.ts";`,
      "src/target.ts": `export const start = 1;`,
    }),
    [
      {
        code: "MOCK_LOAD_CYCLE",
        mocked: "./target.ts",
        load: "./helper.ts",
        chain: ["src/helper.ts", "src/target.ts"],
      },
    ]
  );
});

test("counts a dynamic import inside a function that runs later in a loaded module", () => {
  assert.deepEqual(
    cyclesOf({
      "src/a.test.ts": `vi.mock("./target.ts", async () => ({ ...(await import("./helper.ts")) }));`,
      "src/helper.ts": `export const later = () => import("./target.ts");`,
      "src/target.ts": `export const start = 1;`,
    }),
    [
      {
        code: "MOCK_LOAD_CYCLE",
        mocked: "./target.ts",
        load: "./helper.ts",
        chain: ["src/helper.ts", "src/target.ts"],
      },
    ]
  );
});

// 정적 import 이름을 읽는 것은 적재를 시작하지 않는다: factory가 바로 읽으면 vitest가 그 자리에서 실패시킨다(scripts/check-test-exit-code.mjs).
test("does not count a statically imported name the factory uses as a load", () => {
  assert.deepEqual(
    cyclesOf({
      "src/a.test.ts": `import { helper } from "./helper.ts";\nvi.mock("./target.ts", async () => ({ run: () => helper }));`,
      "src/helper.ts": `export { start as helper } from "./target.ts";`,
      "src/target.ts": `export const start = 1;`,
    }),
    []
  );
});

test("counts a dynamic load that a statically imported helper starts when the factory calls it", () => {
  assert.deepEqual(
    cyclesOf({
      "src/a.test.ts": `import { load } from "./lazy.ts";\nimport { start } from "./product.ts";\nvi.mock("./target.ts", async () => ({ start: await load() }));\nexport { start };`,
      "src/lazy.ts": `import { label } from "./label.ts";\nexport const load = async () => (await import("./other.ts")).other + label;`,
      "src/label.ts": `export const later = () => import("./other.ts");\nexport const label = "";`,
      "src/other.ts": `import { start } from "./target.ts";\nexport const other = start;`,
      "src/product.ts": `export { start } from "./target.ts";`,
      "src/target.ts": `export const start = 1;`,
    }),
    [
      {
        code: "MOCK_LOAD_CYCLE",
        mocked: "./target.ts",
        load: "./lazy.ts",
        chain: ["src/lazy.ts", "src/other.ts", "src/target.ts"],
      },
    ]
  );
});

test("passes a statically imported helper whose dynamic loads do not reach the mocked module", () => {
  assert.deepEqual(
    cyclesOf({
      "src/a.test.ts": `import { load } from "./lazy.ts";\nvi.mock("./target.ts", async () => ({ start: await load() }));`,
      "src/lazy.ts": `export const load = async () => (await import("./free.ts")).free;`,
      "src/free.ts": `export const free = 1;`,
      "src/target.ts": `export const start = 1;`,
    }),
    []
  );
});

test("refuses a vi loading method taken as a value or reached through a type assertion", () => {
  assert.deepEqual(
    unsupportedDiagnosticsOf({
      "src/a.test.ts": `vi.mock("./target.ts", async () => {\n  const read = vi.importActual;\n  return read("./helper.ts");\n});`,
    }),
    [
      {
        code: "MOCK_LOAD_UNSUPPORTED",
        reason: "vi.importActual is used other than called",
      },
    ]
  );
  assert.deepEqual(
    unsupportedDiagnosticsOf({
      "src/a.test.ts": `vi.mock("./target.ts", async () =>\n  (vi as unknown as { importActual(s: string): Promise<unknown> }).importActual("./helper.ts")\n);`,
    }),
    [
      {
        code: "MOCK_LOAD_UNSUPPORTED",
        reason: "vi is used other than as vi.<name>",
      },
    ]
  );
});

test("counts a vi.importActual inside a statically imported helper", () => {
  assert.deepEqual(
    cyclesOf({
      "src/a.test.ts": `import { load } from "./lazy.ts";\nvi.mock("./target.ts", async () => ({ start: await load() }));`,
      "src/lazy.ts": `export const load = () => vi.importActual("./other.ts");`,
      "src/other.ts": `import { start } from "./target.ts";\nexport const other = start;`,
      "src/target.ts": `export const start = 1;`,
    }),
    [
      {
        code: "MOCK_LOAD_CYCLE",
        mocked: "./target.ts",
        load: "./lazy.ts",
        chain: ["src/lazy.ts", "src/other.ts", "src/target.ts"],
      },
    ]
  );
});

/** 정적으로 가져온 도움 모듈(lazy.ts)이 대상에 닿는 파일을 적재하는 장면에서 판정하지 못한 자리. */
const helperUnsupported = (helper: string) =>
  unsupportedDiagnosticsOf({
    "src/a.test.ts": `import { load } from "./lazy.ts";\nvi.mock("./target.ts", async () => ({ start: await load() }));`,
    "src/lazy.ts": helper,
    "src/other.ts": `import { start } from "./target.ts";\nexport const other = start;`,
    "src/target.ts": `export const start = 1;`,
  });

test("refuses a vi loading method taken as a value inside a statically imported helper", () => {
  assert.deepEqual(
    helperUnsupported(
      `export const load = () => {\n  const read = vi.importActual;\n  return read("./other.ts");\n};`
    ),
    [
      {
        code: "MOCK_LOAD_UNSUPPORTED",
        reason: "vi.importActual is used other than called",
      },
    ]
  );
});

test("refuses vi held under another variable inside a statically imported helper", () => {
  assert.deepEqual(
    helperUnsupported(
      `const v = vi;\nexport const load = () => v.importActual("./other.ts");`
    ),
    [
      {
        code: "MOCK_LOAD_UNSUPPORTED",
        reason: "vi is used other than as vi.<name>",
      },
    ]
  );
});

test("refuses vi imported under another name inside a statically imported helper", () => {
  assert.deepEqual(
    helperUnsupported(
      `import { vi as v } from "vitest";\nexport const load = () => v.importActual("./other.ts");`
    ),
    [
      {
        code: "MOCK_LOAD_UNSUPPORTED",
        reason: "vi is imported under another name",
      },
    ]
  );
});

test("follows a load assigned to a same-file variable after its declaration", () => {
  assert.deepEqual(
    cyclesOf({
      "src/a.test.ts": `let load = async () => ({});\nvi.mock("./target.ts", async () => ({ start: await load() }));\nload = () => import("./helper.ts");`,
      "src/helper.ts": `export { start } from "./target.ts";`,
      "src/target.ts": `export const start = 1;`,
    }),
    [
      {
        code: "MOCK_LOAD_CYCLE",
        mocked: "./target.ts",
        load: "./helper.ts",
        chain: ["src/helper.ts", "src/target.ts"],
      },
    ]
  );
});

test("passes method calls on hoisted state and globals, which load no module", () => {
  assert.deepEqual(
    unsupportedDiagnosticsOf({
      "src/a.test.ts": `const state = vi.hoisted(() => ({ seen: [] }));\nvi.mock("./target.ts", async (importOriginal) => ({\n  ...(await importOriginal()),\n  run: (file) => { state.seen.push(file); process.nextTick(() => {}); },\n}));`,
    }),
    []
  );
});

test("refuses a require it cannot follow", () => {
  assert.deepEqual(
    unsupportedDiagnosticsOf({
      "src/a.test.ts": `import { createRequire } from "node:module";\nconst name = "./helper.ts";\nvi.mock("./target.ts", async () => {\n  const load = require;\n  return { a: require(name), b: createRequire(import.meta.url), c: load };\n});`,
    }),
    [
      {
        code: "MOCK_LOAD_UNSUPPORTED",
        reason: "require is used other than called",
      },
      {
        code: "MOCK_LOAD_UNSUPPORTED",
        reason: "require has no literal specifier",
      },
      { code: "MOCK_LOAD_UNSUPPORTED", reason: "createRequire is used" },
    ]
  );
});

test("follows a nested helper that the factory calls", () => {
  assert.deepEqual(
    cyclesOf({
      "src/a.test.ts": `vi.mock("./target.ts", async () => {\n  const load = async () => import("./helper.ts");\n  return { ...(await load()) };\n});`,
      "src/helper.ts": `export { start } from "./target.ts";`,
      "src/target.ts": `export const start = 1;`,
    }),
    [
      {
        code: "MOCK_LOAD_CYCLE",
        mocked: "./target.ts",
        load: "./helper.ts",
        chain: ["src/helper.ts", "src/target.ts"],
      },
    ]
  );
});

test("finds a load inside a function chosen by a conditional callee", () => {
  assert.deepEqual(
    cyclesOf({
      "src/a.test.ts": `vi.mock("./target.ts", async () => {\n  const load = async () => import("./helper.ts");\n  return (load ? load : load)();\n});`,
      "src/helper.ts": `export { start } from "./target.ts";`,
      "src/target.ts": `export const start = 1;`,
    }),
    [
      {
        code: "MOCK_LOAD_CYCLE",
        mocked: "./target.ts",
        load: "./helper.ts",
        chain: ["src/helper.ts", "src/target.ts"],
      },
    ]
  );
});

test("refuses a computed vi.mock call", () => {
  assert.deepEqual(
    unsupportedDiagnosticsOf({
      "src/a.test.ts": `vi["mock"]("./target.ts", async () => ({}));`,
    }),
    [
      {
        code: "MOCK_LOAD_UNSUPPORTED",
        reason: "vi is used as the object of a computed member",
      },
    ]
  );
});

test("refuses a vi import under another name", () => {
  assert.deepEqual(
    unsupportedDiagnosticsOf({
      "src/a.test.ts": `import { vi as v } from "vitest";\nv.mock("./target.ts", async () => ({}));`,
    }),
    [
      {
        code: "MOCK_LOAD_UNSUPPORTED",
        reason: "vi is imported under another name",
      },
    ]
  );
});

test("refuses vi.importActual inside a nested function that is called right away", () => {
  assert.deepEqual(
    unsupportedDiagnosticsOf({
      "src/a.test.ts": `vi.mock("./target.ts", async (run) => {\n  const specifier = "./helper.ts";\n  return run(async () => {\n    await vi.importActual(specifier);\n  });\n});`,
    }),
    [
      {
        code: "MOCK_LOAD_UNSUPPORTED",
        reason: "vi.importActual has no literal specifier",
      },
    ]
  );
});

test("passes a factory whose parameter, deferred loads and literal vi.importActual do not reach the mocked module", () => {
  assert.deepEqual(
    cyclesOf({
      "src/a.test.ts": `vi.mock("./target.ts", async (importOriginal) => {\n  const later = () => import("./free.ts");\n  const actual = await vi.importActual("node:fs");\n  return { ...(await importOriginal()), later, actual };\n});`,
      "src/free.ts": `export const free = 1;`,
      "src/target.ts": `export const start = 1;`,
    }),
    []
  );
});

test("reports each fixture outcome through the discovery entry", () => {
  const result = checkMockLoads(fixtureFiles(), fixtureSource);
  assert.equal(result.files, 6);
  assert.deepEqual(
    result.diagnostics
      .map((each) =>
        each instanceof MockLoadCycle
          ? {
              code: each.code,
              file: fixtureRelative(each.testFile),
              mocked: each.mocked,
              load: each.load,
              chain: each.chain.map(fixtureRelative),
            }
          : {
              code: each.code,
              file: fixtureRelative(each.file),
              reason: each.reason,
            }
      )
      .sort((left, right) => left.file.localeCompare(right.file)),
    [
      {
        code: "MOCK_LOAD_CYCLE",
        file: "conditional.test.ts",
        mocked: "./target.ts",
        load: "./helper.ts",
        chain: ["helper.ts", "target.ts"],
      },
      {
        code: "MOCK_LOAD_CYCLE",
        file: "deferred.test.ts",
        mocked: "./target.ts",
        load: "./helper.ts",
        chain: ["helper.ts", "target.ts"],
      },
      {
        code: "MOCK_LOAD_CYCLE",
        file: "immediate.test.ts",
        mocked: "./target.ts",
        load: "./helper.ts",
        chain: ["helper.ts", "target.ts"],
      },
      {
        code: "MOCK_LOAD_CYCLE",
        file: "spaced.test.ts",
        mocked: "./target.ts",
        load: "./helper.ts",
        chain: ["helper.ts", "target.ts"],
      },
      {
        code: "MOCK_LOAD_UNSUPPORTED",
        file: "unsupported.test.ts",
        reason: "a dynamic import has no literal specifier",
      },
    ]
  );
});

test("leaves deliberate fixtures out of repository discovery", () => {
  assert.deepEqual(
    checkedTestFiles([
      "scripts/fixtures/mock-loads/immediate.test.ts",
      "scripts/mock-loads.test.ts",
    ]),
    ["scripts/mock-loads.test.ts"]
  );
});
