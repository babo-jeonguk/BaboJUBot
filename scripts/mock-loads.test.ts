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

test("passes helpers that reach the mocked module only through type imports or later dynamic imports", () => {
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
        export const later = () => import("./target.ts");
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

test("refuses a factory helper call whose body is not followed", () => {
  const source = files({
    "src/a.test.ts": `async function load() { return await import("./helper.ts"); }\nvi.mock("./target.ts", async () => load());`,
    "src/helper.ts": `export const helper = 1;`,
  });
  assert.throws(
    () => mockLoadCycles(at("src/a.test.ts"), source),
    (error: unknown) =>
      error instanceof MockLoadUnsupported &&
      error.code === "MOCK_LOAD_UNSUPPORTED"
  );
});

test("refuses a nested helper that the factory calls", () => {
  const source = files({
    "src/a.test.ts": `vi.mock("./target.ts", async () => {\n  const load = async () => import("./helper.ts");\n  return { ...(await load()) };\n});`,
    "src/helper.ts": `export const helper = 1;`,
  });
  assert.throws(
    () => mockLoadCycles(at("src/a.test.ts"), source),
    (error: unknown) =>
      error instanceof MockLoadUnsupported &&
      error.code === "MOCK_LOAD_UNSUPPORTED"
  );
});

test("reports each fixture outcome through the discovery entry", () => {
  const result = checkMockLoads(fixtureFiles(), fixtureSource);
  assert.equal(result.files, 4);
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
          : { code: each.code, file: fixtureRelative(each.file) }
      )
      .sort((left, right) => left.file.localeCompare(right.file)),
    [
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
