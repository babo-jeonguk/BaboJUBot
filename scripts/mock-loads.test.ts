import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import {
  MockLoadCycle,
  MockLoadUnresolved,
  mockLoadCycles,
  type ModuleSource,
} from "./mock-loads.ts";

const root = path.resolve("/repository");
const at = (file: string) => path.join(root, file);

/** 글로 주는 저장소: 상대 이름은 파일로, 그 밖은 바깥 이름으로 푼다. */
const files = (texts: Record<string, string>): ModuleSource => ({
  read: (file) => {
    const text = texts[path.relative(root, file)];
    if (text === undefined) throw new Error(`no file ${file}`);
    return text;
  },
  resolve: (from, specifier) =>
    specifier.startsWith(".")
      ? { file: path.resolve(path.dirname(from), specifier) }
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
        path.isAbsolute(file) ? path.relative(root, file) : file
      ),
    };
  });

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
