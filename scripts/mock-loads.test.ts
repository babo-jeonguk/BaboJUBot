import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { present } from "@babojubot/contracts/testing";
import { checkMockLoads, checkedTestFiles } from "./check-mock-loads.ts";
import {
  MockLoadCycle,
  MockLoadUnresolved,
  mockLoadAnalysis,
  type ModuleSource,
} from "./mock-loads.ts";
import { isTestFile } from "./test-files.mjs";

const root = path.posix.resolve("/repository");
const at = (file: string) => path.posix.join(root, file);

/** 글로 주는 저장소: 상대 이름은 파일로, 그 밖은 바깥 이름으로 푼다. */
const files = (texts: Record<string, string>): ModuleSource => ({
  read: (file) =>
    present(texts[path.posix.relative(root, file)], `the file ${file}`),
  resolve: (from, specifier) =>
    specifier.startsWith(".")
      ? { file: path.posix.resolve(path.posix.dirname(from), specifier) }
      : { outside: specifier },
});

const cyclesOf = (texts: Record<string, string>) =>
  mockLoadAnalysis(files(texts))(at("src/a.test.ts")).cycles.map((cycle) => {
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

test("finds the same cycle from a vi.doMock factory", () => {
  assert.deepEqual(
    cyclesOf({
      "src/a.test.ts": `
        vi.doMock("./target.ts", async () => ({ ...(await import("./helper.ts")) }));
      `,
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

test("passes helpers that reach the mocked module only through type imports or later loads", () => {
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
        export const actual = () => vi.importActual("./target.ts");
        export const helper: Start | Kind = value;
      `,
      "src/values.ts": `import type { start } from "./target.ts"; export type Kind = typeof start; export const value = 1;`,
      "src/target.ts": `export const start = 1; export type Start = number; export type Shape = {};`,
      "src/other.ts": `export const other = 1;`,
    }),
    []
  );
});

test("counts every vi.mock and vi.doMock call, with a factory or without", () => {
  assert.equal(
    mockLoadAnalysis(
      files({
        "src/a.test.ts": `vi.mock("./target.ts"); vi.doMock("./other.ts", () => ({}));`,
      })
    )(at("src/a.test.ts")).mockCalls,
    2
  );
});

test("refuses a load it cannot resolve instead of passing it", () => {
  const source = files({
    "src/a.test.ts": `vi.mock("./target.ts", async () => ({ ...(await import("./missing.ts")) }));`,
  });
  assert.throws(
    () => mockLoadAnalysis(source)(at("src/a.test.ts")),
    (error: unknown) =>
      error instanceof MockLoadUnresolved &&
      error.code === "MOCK_LOAD_UNRESOLVED" &&
      error.file === at("src/missing.ts")
  );
});

test("reports each fixture outcome through the discovery entry", () => {
  const result = checkMockLoads(fixtureFiles(), fixtureSource);
  assert.equal(result.files, 5);
  assert.deepEqual(
    result.diagnostics
      .map((each) => ({
        code: each.code,
        file: fixtureRelative(each.testFile),
        mocked: each.mocked,
        load: each.load,
        chain: each.chain.map(fixtureRelative),
      }))
      .sort((left, right) => left.file.localeCompare(right.file)),
    ["conditional", "deferred", "immediate", "spaced"].map((name) => ({
      code: "MOCK_LOAD_CYCLE",
      file: `${name}.test.ts`,
      mocked: "./target.ts",
      load: "./helper.ts",
      chain: ["helper.ts", "target.ts"],
    }))
  );
});

test("passes a name that cannot be resolved when no mock factory leads to it", () => {
  const texts = files({
    "src/a.test.ts": `import "refused"; vi.mock("./target.ts", async () => ({ ...(await import("./helper.ts")) }));`,
    "src/helper.ts": `export const helper = 1;`,
  });
  const resolved: string[] = [];
  const { files: checked, diagnostics } = checkMockLoads(
    [at("src/a.test.ts")],
    {
      read: texts.read,
      resolve: (from, specifier) => {
        resolved.push(specifier);
        return texts.resolve(from, specifier);
      },
    }
  );
  assert.deepEqual({ checked, diagnostics }, { checked: 1, diagnostics: [] });
  assert.deepEqual(resolved, ["./target.ts", "./helper.ts"]);
});

test("reads each file once, a helper that is also a test file included, and still finds each file's own cycle", () => {
  const mocking = (target: string) =>
    `vi.mock("${target}", async () => ({ ...(await import("./helper.ts")) }));`;
  const texts = files({
    "src/a.test.ts": mocking("./target.ts"),
    "src/b.test.ts": mocking("./other.ts"),
    "src/c.test.ts": mocking("./target.ts"),
    // 다른 시험 파일을 도움 파일로 불러온다: a는 자신을 보기 전에, b는 본 뒤에.
    "src/d.test.ts": `vi.mock("./target.ts", async () => ({ ...(await import("./a.test.ts")) }));`,
    "src/e.test.ts": `vi.mock("./target.ts", async () => ({ ...(await import("./b.test.ts")) }));`,
    "src/helper.ts": `import "./target.ts"; export const helper = 1;`,
    "src/target.ts": `export const start = 1;`,
    "src/other.ts": `export const other = 1;`,
  });
  const read: string[] = [];
  const result = checkMockLoads(
    ["d", "a", "b", "c", "e"].map((name) => at(`src/${name}.test.ts`)),
    {
      resolve: texts.resolve,
      read: (file) => {
        read.push(path.posix.relative(root, file));
        return texts.read(file);
      },
    }
  );
  assert.deepEqual(
    result.diagnostics.map(({ testFile, chain }) => ({ testFile, chain })),
    ["a", "c"].map((name) => ({
      testFile: at(`src/${name}.test.ts`),
      chain: [at("src/helper.ts"), at("src/target.ts")],
    }))
  );
  assert.deepEqual(read.sort(), [
    "src/a.test.ts",
    "src/b.test.ts",
    "src/c.test.ts",
    "src/d.test.ts",
    "src/e.test.ts",
    "src/helper.ts",
    "src/target.ts",
  ]);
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
