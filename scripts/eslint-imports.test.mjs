// 가져오기를 보는 저장소 규칙은 모두 scripts/eslint-imports.mjs의 판정을 쓰므로, 여기서 한 모양을 놓치면 모든 규칙이 함께 놓친다.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { mock, test } from "node:test";
import { ownedTest } from "@babojubot/process/owned-test";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import {
  importSites,
  originOf,
  packageEntry,
  workspacePackage,
  setupFilesIn,
} from "./eslint-imports.mjs";
import { resolvePackageEntries } from "./package-exports.ts";

/** @import { TieredOwner } from "@babojubot/process/test-cleanup" */

function sitesOf(code) {
  const sites = [];
  const linter = new Linter({ configType: "flat" });
  linter.verify(code, [
    {
      languageOptions: { parser: tseslint.parser, sourceType: "module" },
      plugins: {
        probe: {
          rules: {
            sites: {
              create: (context) =>
                importSites(context, (site) =>
                  sites.push({
                    kind: site.kind,
                    source: site.source,
                    loader: site.loader,
                    typeOnly: site.typeOnly,
                    names: site.names.map(
                      (name) => `${name.imported}>${name.local ?? ""}`
                    ),
                  })
                ),
            },
          },
        },
      },
      rules: { "probe/sites": "error" },
    },
  ]);
  return sites;
}

test("reads static imports with their names, defaults, namespaces and type-only imports", () => {
  assert.deepEqual(
    sitesOf(
      `import a, { b, c as d } from "m1";\nimport * as ns from "m2";\nimport type { T } from "m3";\nimport { type U } from "m4";\nimport "m5";\n`
    ),
    [
      {
        kind: "import",
        source: "m1",
        loader: "import",
        typeOnly: false,
        names: ["default>a", "b>b", "c>d"],
      },
      {
        kind: "import",
        source: "m2",
        loader: "import",
        typeOnly: false,
        names: ["*>ns"],
      },
      {
        kind: "import",
        source: "m3",
        loader: "import",
        typeOnly: true,
        names: ["T>T"],
      },
      {
        kind: "import",
        source: "m4",
        loader: "import",
        typeOnly: true,
        names: ["U>U"],
      },
      {
        kind: "import",
        source: "m5",
        loader: "import",
        typeOnly: false,
        names: [],
      },
    ]
  );
});

test("reads re-exports by name and whole", () => {
  assert.deepEqual(
    sitesOf(
      `export { a, b as c } from "m1";\nexport * from "m2";\nexport * as ns from "m3";\nexport type { T } from "m4";\nexport const x = 1;\n`
    ),
    [
      {
        kind: "export",
        source: "m1",
        loader: "export",
        typeOnly: false,
        names: ["a>a", "b>c"],
      },
      {
        kind: "export",
        source: "m2",
        loader: "export",
        typeOnly: false,
        names: ["*>"],
      },
      {
        kind: "export",
        source: "m3",
        loader: "export",
        typeOnly: false,
        names: ["*>ns"],
      },
      {
        kind: "export",
        source: "m4",
        loader: "export",
        typeOnly: true,
        names: ["T>T"],
      },
    ]
  );
});

test("reads dynamic imports with the names taken from them", () => {
  assert.deepEqual(
    sitesOf(
      `const ns = await import("m1");\nconst { a, b: c } = await import("m2");\nvoid (await import("m3")).d;\nvoid import("m4");\nconst name = "m5";\nvoid import(name);\n`
    ).map(({ kind, source, names }) => ({ kind, source, names })),
    [
      { kind: "dynamic", source: "m1", names: ["*>ns"] },
      { kind: "dynamic", source: "m2", names: ["a>a", "b>c"] },
      { kind: "dynamic", source: "m3", names: ["d>"] },
      { kind: "dynamic", source: "m4", names: ["*>"] },
    ]
  );
});

test("reads require, createRequire functions and getBuiltinModule with the names taken from them", () => {
  assert.deepEqual(
    sitesOf(
      [
        `import { createRequire } from "node:module";`,
        `import nodeModule from "node:module";`,
        `const cp = require("m1");`,
        `const { a, b: c } = require("m2");`,
        `const load = createRequire(import.meta.url);`,
        `const { d } = load("m3");`,
        `void load("m4").e;`,
        `void createRequire(import.meta.url)("m5");`,
        `const other = nodeModule.createRequire(import.meta.url);`,
        `void other("m6");`,
        `const { spawn } = process.getBuiltinModule("node:child_process");`,
        `const name = "m7";`,
        `void require(name);`,
        `void notALoader("m8");`,
      ].join("\n")
    )
      .filter((site) => site.kind !== "import")
      .map(({ kind, source, loader, names }) => ({
        kind,
        source,
        loader,
        names,
      })),
    [
      { kind: "require", source: "m1", loader: "require", names: ["*>cp"] },
      {
        kind: "require",
        source: "m2",
        loader: "require",
        names: ["a>a", "b>c"],
      },
      { kind: "require", source: "m3", loader: "load", names: ["d>d"] },
      { kind: "require", source: "m4", loader: "load", names: ["e>"] },
      {
        kind: "require",
        source: "m5",
        loader: "createRequire(…)",
        names: ["*>"],
      },
      { kind: "require", source: "m6", loader: "other", names: ["*>"] },
      {
        kind: "require",
        source: "node:child_process",
        loader: "getBuiltinModule",
        names: ["spawn>spawn"],
      },
    ]
  );
});

test("reads vitest's loaders: importActual and importMock with the names taken from them, and the module a mock factory gets as its original", () => {
  assert.deepEqual(
    sitesOf(
      [
        `import { vi } from "vitest";`,
        `const { a } = await vi.importActual("m1");`,
        `const whole = await vi.importMock("m2");`,
        `vi.mock("m3", async (original) => ({ ...(await original()) }));`,
        `vi.doMock("m4");`,
        `vi.unmock("m5");`,
        `const name = "m6";`,
        `void vi.importActual(name);`,
        `const notVi = { importActual: (m: string) => m };`,
        `void notVi.importActual("m7");`,
      ].join("\n")
    )
      .filter((site) => site.kind !== "import")
      .map(({ kind, source, loader, names }) => ({
        kind,
        source,
        loader,
        names,
      })),
    [
      {
        kind: "require",
        source: "m1",
        loader: "vi.importActual",
        names: ["a>a"],
      },
      {
        kind: "require",
        source: "m2",
        loader: "vi.importMock",
        names: ["*>whole"],
      },
      { kind: "require", source: "m3", loader: "vi.mock", names: ["*>"] },
      { kind: "require", source: "m4", loader: "vi.doMock", names: ["*>"] },
    ]
  );
});

test("tells a value taken from vitest's importActual by the module it loads", () => {
  const code = `import { vi } from "vitest";\nconst hooks = await vi.importActual("node:async_hooks");\nvoid hooks.AsyncLocalStorage;\n`;
  const found = [];
  const linter = new Linter({ configType: "flat" });
  linter.verify(code, [
    {
      languageOptions: { parser: tseslint.parser, sourceType: "module" },
      plugins: {
        probe: {
          rules: {
            origin: {
              /** @param {import("eslint").Rule.RuleContext} context */
              create: (context) => ({
                "MemberExpression[property.name='AsyncLocalStorage']"(node) {
                  found.push(originOf(context.sourceCode.getScope(node), node));
                },
              }),
            },
          },
        },
      },
      rules: { "probe/origin": "error" },
    },
  ]);
  assert.deepEqual(found, [
    { module: "async_hooks", path: ["AsyncLocalStorage"] },
  ]);
});

test("reads TypeScript import-equals requires like import-x's module visitor", () => {
  assert.deepEqual(
    sitesOf(
      `import fs = require("m1");\nimport type T = require("m2");\nimport N = Space.Inner;\n`
    ),
    [
      {
        kind: "require",
        source: "m1",
        loader: "import =",
        typeOnly: false,
        names: ["*>fs"],
      },
      {
        kind: "require",
        source: "m2",
        loader: "import =",
        typeOnly: true,
        names: ["*>T"],
      },
    ]
  );
});

test("reads resolve calls as paths without names", () => {
  assert.deepEqual(
    sitesOf(
      `import { createRequire } from "node:module";\nvoid require.resolve("m1");\nconst load = createRequire(import.meta.url);\nvoid load.resolve("m2");\nvoid createRequire(import.meta.url).resolve("m3");\nvoid path.resolve("m4");\n`
    )
      .filter((site) => site.kind !== "import")
      .map(({ kind, source, loader, names }) => ({
        kind,
        source,
        loader,
        names,
      })),
    [
      { kind: "resolve", source: "m1", loader: "require.resolve", names: [] },
      { kind: "resolve", source: "m2", loader: "load.resolve", names: [] },
      {
        kind: "resolve",
        source: "m3",
        loader: "createRequire(…).resolve",
        names: [],
      },
    ]
  );
});

function originsOf(code) {
  const origins = [];
  const linter = new Linter({ configType: "flat" });
  linter.verify(code, [
    {
      languageOptions: { parser: tseslint.parser, sourceType: "module" },
      plugins: {
        probe: {
          rules: {
            origins: {
              /** @param {import("eslint").Rule.RuleContext} context */
              create: (context) => ({
                "CallExpression > Identifier.callee"(node) {
                  const origin = originOf(
                    context.sourceCode.getScope(node),
                    node
                  );
                  origins.push(
                    `${node.name}: ${origin?.module ? `${origin.module} ${origin.path.join(".")}` : "-"}`
                  );
                },
              }),
            },
          },
        },
      },
      rules: { "probe/origins": "error" },
    },
  ]);
  return origins;
}

test("tells where a called name came from, whether imported, required or taken from a dynamic import", () => {
  assert.deepEqual(
    originsOf(
      [
        `import { createRequire } from "node:module";`,
        `import { a } from "m1";`,
        `import b from "m2";`,
        `const { c, d: e } = require("m3");`,
        `const { "i": j, ["k"]: l } = require("m3");`,
        `const load = createRequire(import.meta.url);`,
        `const { f } = load("m4");`,
        `const { g } = await import("m5");`,
        `const { h } = process.getBuiltinModule("m6");`,
        `const local = () => {};`,
        `a(); b(); c(); e(); f(); g(); h(); local(); j(); l();`,
      ].join("\n")
    ).filter(
      (line) =>
        !line.startsWith("createRequire") &&
        !line.startsWith("require") &&
        !line.startsWith("load:")
    ),
    [
      "a: m1 a",
      "b: m2 default",
      "c: m3 c",
      "e: m3 d",
      "f: m4 f",
      "g: m5 g",
      "h: m6 h",
      "local: -",
      "j: m3 i",
      "l: m3 k",
    ]
  );
});

function tagOrigins(code) {
  const origins = [];
  const linter = new Linter({ configType: "flat" });
  linter.verify(code, [
    {
      languageOptions: { parser: tseslint.parser, sourceType: "module" },
      plugins: {
        probe: {
          rules: {
            tags: {
              /** @param {import("eslint").Rule.RuleContext} context */
              create: (context) => ({
                TaggedTemplateExpression(node) {
                  const origin = originOf(
                    context.sourceCode.getScope(node),
                    node
                  );
                  origins.push(
                    origin === undefined
                      ? "-"
                      : origin.global !== undefined
                        ? `global:${[origin.global, ...origin.path].join(".")}`
                        : `module:${origin.module}:${origin.path.join(".")}`
                  );
                },
              }),
            },
          },
        },
      },
      rules: { "probe/tags": "error" },
    },
  ]);
  return origins;
}

test("tells a tagged template by the call of its tag, and nothing when the tag is a plain function or a parameter", () => {
  const cases = {
    "it.each`a`;\n": ["global:it.each()"],
    'import { it } from "vitest";\nit.skip.each`a`;\n': [
      "module:vitest:test.skip.each()",
    ],
    'import * as v from "vitest";\nv.describe.skip.each`a`;\n': [
      "module:vitest:describe.skip.each()",
    ],
    "const each = it.each;\neach`a`;\n": ["global:it.each()"],
    "it.each([1])`a`;\n": ["global:it.each()()"],
    "test`a`;\n": ["-"],
    "export const run = (tag) => tag`a`;\n": ["-"],
  };
  for (const [code, expected] of Object.entries(cases))
    assert.deepEqual(tagOrigins(code), expected, code);
});

test("finds createRequire by where it comes from: renamed, a namespace, a default, required or taken from getBuiltinModule", () => {
  const loads = [
    `import { createRequire as make } from "node:module";\nconst load = make(import.meta.url);\nconst { a } = load("m1");\n`,
    `import * as nodeModule from "module";\nvoid nodeModule.createRequire(import.meta.url)("m2");\n`,
    `import nodeModule from "node:module";\nconst { createRequire: make } = nodeModule;\nvoid make(import.meta.url)("m3");\n`,
    `const { createRequire: make } = require("node:module");\nconst load = make(import.meta.url);\nvoid load.resolve("m4");\n`,
    `const make = process.getBuiltinModule("module").createRequire;\nvoid make(import.meta.url)("m5");\n`,
    `import { createRequire } from "node:module";\nconst make = createRequire;\nconst load = make(import.meta.url);\nvoid load("m6");\n`,
    `void globalThis.process.getBuiltinModule("m7");\n`,
    // node:module의 Module은 모듈 자신이라 Module.createRequire도 같은 함수다.
    `import { Module } from "node:module";\nconst { createRequire: make } = Module;\nvoid make(import.meta.url)("m8");\n`,
  ];
  assert.deepEqual(
    loads.flatMap((code) =>
      sitesOf(code)
        .filter((site) => /^m\d$/.test(site.source))
        .map(({ kind, source }) => `${kind} ${source}`)
    ),
    [
      "require m1",
      "require m2",
      "require m3",
      "resolve m4",
      "require m5",
      "require m6",
      "require m7",
      "require m8",
    ]
  );
});

const loadedBy = (codes) =>
  codes.flatMap((code) =>
    sitesOf(code)
      .filter((site) => site.kind !== "import")
      .map((site) => site.source)
  );

test("does not take a local function named like require, createRequire or getBuiltinModule as a loader", () => {
  const locals = [
    `const require = (name) => name;\nvoid require("m1");\n`,
    `function load(require) {\n  return require("m2");\n}\nvoid load;\n`,
    `const createRequire = () => (name) => name;\nvoid createRequire(import.meta.url)("m3");\n`,
    `const process = { getBuiltinModule: (name) => name };\nvoid process.getBuiltinModule("m4");\n`,
    `const tools = { createRequire: () => (name) => name };\nconst load = tools.createRequire(import.meta.url);\nvoid load("m5");\n`,
    `const Module = { createRequire: () => (name) => name };\nvoid Module.createRequire(import.meta.url)("m8");\n`,
  ];
  assert.deepEqual(loadedBy(locals), []);
});

// 한계: 다시 대입한 이름은 무엇을 담는지 모른다. 불러오기가 아니라는 뜻이 아니다.
test("does not know what a loader name holds once it is assigned again", () => {
  const reassigned = [
    `require = (name) => name;\nvoid require("m6");\n`,
    `import { createRequire } from "node:module";\nlet load = createRequire(import.meta.url);\nload = (name) => name;\nvoid load("m7");\n`,
    `import { createRequire } from "node:module";\nlet load = (name) => name;\nload = createRequire(import.meta.url);\nvoid load("m9");\n`,
  ];
  assert.deepEqual(loadedBy(reassigned), []);
});

/** @param {TieredOwner} owner */
async function samplePackage(
  owner,
  exports,
  resolveEntries = resolvePackageEntries
) {
  const root = await owner.within(
    owner.make("eslint-imports-package-"),
    "SCRIPT_TEST_FOLDER"
  );
  const folder = "packages/sample";
  const manifest = { name: "@babojubot/sample", exports };
  mkdirSync(path.join(root, folder), { recursive: true });
  writeFileSync(
    path.join(root, folder, "package.json"),
    JSON.stringify(manifest)
  );
  return workspacePackage(folder, manifest, root, resolveEntries);
}

ownedTest(
  "resolves a workspace package entry as Node does: blocked, conditional and wildcard entries",
  "quick",
  async (owner) => {
    const pkg = await samplePackage(owner, {
      ".": { types: "./src/index.d.ts", import: "./src/index.ts" },
      "./testing": null,
      "./fixtures/*": "./src/fixtures/*.ts",
      "./browser": { browser: "./src/browser.ts" },
    });
    assert.deepEqual(
      [".", "./testing", "./fixtures/lifeline", "./browser", "./gone"].map(
        (entry) => [entry, packageEntry(pkg, entry)]
      ),
      [
        [".", { exported: true, file: "packages/sample/src/index" }],
        ["./testing", { exported: false, file: undefined }],
        [
          "./fixtures/lifeline",
          { exported: true, file: "packages/sample/src/fixtures/lifeline" },
        ],
        ["./browser", { exported: false, file: undefined }],
        ["./gone", { exported: false, file: undefined }],
      ]
    );
  }
);

ownedTest(
  "resolves workspace package entries with Node's own resolver: invalid targets and wildcard key order",
  "quick",
  async (owner) => {
    for (const order of ["short first", "long first"]) {
      const wildcards =
        order === "short first"
          ? { "./a/*": "./src/a/*.ts", "./a/*.js": "./src/aj/*.ts" }
          : { "./a/*.js": "./src/aj/*.ts", "./a/*": "./src/a/*.ts" };
      const pkg = await samplePackage(owner, {
        ".": "./src/index.ts",
        "./up": "./../outside.ts",
        "./nm": "./node_modules/x.ts",
        ...wildcards,
      });
      assert.deepEqual(
        ["./up", "./nm", "./a/x.js"].map((entry) => [
          entry,
          packageEntry(pkg, entry),
        ]),
        [
          ["./up", { exported: false, file: undefined }],
          ["./nm", { exported: false, file: undefined }],
          ["./a/x.js", { exported: true, file: "packages/sample/src/aj/x" }],
        ],
        order
      );
    }
  }
);

ownedTest(
  "asks for all the plain entries of a package at once, and for no wildcard entry",
  "quick",
  async (owner) => {
    const resolveEntries = mock.fn(resolvePackageEntries);
    const pkg = await samplePackage(
      owner,
      {
        ".": "./src/index.ts",
        "./testing": null,
        "./fixtures/*": "./src/fixtures/*.ts",
        "./other": "./src/other.ts",
      },
      resolveEntries
    );
    assert.deepEqual(pkg.files, {
      ".": "packages/sample/src/index",
      "./other": "packages/sample/src/other",
    });
    assert.deepEqual(
      resolveEntries.mock.calls.map((call) => call.arguments[2]),
      [[".", "./testing", "./other"]]
    );
  }
);

test("the setup files of a runner config are found by their static property name", () => {
  const read = (code) =>
    setupFilesIn(tseslint.parser.parseForESLint(code).ast, "vitest.config.ts");
  for (const code of [
    `export default { test: { setupFiles: ["./a.ts"] } };\n`,
    `export default { test: { "setupFiles": ["./a.ts"] } };\n`,
    `export default { test: { ["setupFiles"]: ["./a.ts"] } };\n`,
    'export default { test: { [`setupFiles`]: ["./a.ts"] } };\n',
  ])
    assert.deepEqual(read(code), ["./a.ts"], code);
  // 모양마다 code는 하나이고 글도 하나다(설정을 읽다 멈춘 사람이 볼 글).
  const message =
    "vitest.config.ts: setupFiles must be a list of literal paths for the setup-file lint (tests/no-static-import-in-setup)";
  for (const [code, shape] of [
    [
      `const config = { test: {} as { setupFiles?: string[] } };\nconfig.test.setupFiles = ["./a.ts"];\nexport default config;\n`,
      "MEMBER",
    ],
    [
      `export default { test: { get setupFiles() { return ["./a.ts"]; } } };\n`,
      "ACCESSOR",
    ],
    [
      `export default { test: { setupFiles() { return ["./a.ts"]; } } };\n`,
      "METHOD",
    ],
    [
      `const setupFiles = ["./a.ts"];\nexport default { test: { setupFiles } };\n`,
      "SHORTHAND",
    ],
    [`export default { test: { "setupFiles": "./a.ts" } };\n`, "NOT_ARRAY"],
    [
      `const a = "./a.ts";\nexport default { test: { setupFiles: [a] } };\n`,
      "NON_LITERAL_ELEMENT",
    ],
  ])
    assert.throws(
      () => read(code),
      {
        name: "SetupFilesUnreadable",
        code: "SETUP_FILES_NOT_LITERAL",
        config: "vitest.config.ts",
        shape,
        message,
      },
      code
    );
});
