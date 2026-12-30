import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { ESLint } from "eslint";
import { launchMessages, restrictedSyntax } from "../eslint.config.js";
import { accessShapes } from "./lint-access-shapes.mjs";
import {
  diagnostic,
  lintIdentifiers,
  restricted,
  ruleLinter,
  times,
} from "./lint-rule-testing.mjs";

const repository = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const eslint = new ESLint({ cwd: repository });
const lint = ruleLinter(repository);
const { idsOf, reportedAs } = lintIdentifiers(lint);

// src 안은 타입 정보로 검사하므로(TypeScript 프로젝트에 든 파일만) 있는 파일 자리를 빌린다.
const productPlaces = [
  "apps/server/src/app.ts",
  "apps/web/src/api.ts",
  "packages/db/src/approvals.ts",
  "packages/runtime/src/providers/claude.ts",
];
const toolPlaces = [
  "scripts/live/chaos-interrupt.ts",
  ".agents/scripts/worker-run.ts",
];
const testPlaces = [
  "packages/runtime/src/providers/process.test.ts",
  "packages/runtime/src/providers/test-support.ts",
];

// 가져오기는 product/launch-boundary가, 가져오기 검사를 피하는 문법(계산한 경로, getBuiltinModule, process의 계산한 이름)은 no-restricted-syntax가 본다.
const launchRules = ["product/launch-boundary", "no-restricted-syntax"];

const launches = {
  "a named import": `import { spawn } from "node:child_process";\nspawn("x");\n`,
  "a namespace import": `import * as cp from "child_process";\ncp.execFile("x");\n`,
  "a re-export": `export { execFile } from "node:child_process";\n`,
  "a dynamic import": `const cp = await import("node:child_process");\ncp.spawn("x");\n`,
  // runtime이 의존하는 cross-spawn도 같은 실행이다.
  "cross-spawn": `import spawn from "cross-spawn";\nspawn("x");\n`,
  "cross-spawn dynamically": `const { default: spawn } = await import("cross-spawn");\nspawn("x");\n`,
  "a require": `const cp = require("node:child_process");\ncp.spawn("x");\n`,
  "an import-equals require": `import cp = require("child_process");\ncp.spawn("x");\n`,
  // 실행 경계 검사를 거치지 않고 모듈을 불러오는 길도 막는다. 계산한 경로·template literal의 import는 무엇을 가져오는지 lint가 볼 수 없다.
  "a computed dynamic import": `const name = ["node", "child_process"].join(":");\nconst cp = await import(name);\n`,
  "a template literal dynamic import":
    "const cp = await import(`node:child_process`);\n",
  createRequire: `import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nload("child_process");\n`,
  "createRequire renamed": `import { createRequire as make } from "module";\nmake(import.meta.url)("child_process");\n`,
  "createRequire on the module": `import nodeModule from "node:module";\nnodeModule.createRequire(import.meta.url)("child_process");\n`,
  "createRequire from a dynamic import": `const { createRequire } = await import("node:module");\ncreateRequire(import.meta.url)("child_process");\n`,
  "createRequire re-exported": `export { createRequire } from "node:module";\n`,
  "createRequire by a string key": `import * as nodeModule from "node:module";\nnodeModule["createRequire"](import.meta.url)("child_process");\n`,
  // node:module은 createRequire 말고도 Module._load처럼 import 검사를 거치지 않는 길이 있어 모듈째 막는다.
  "Module._load": `import { Module } from "node:module";\nModule._load("child_process");\n`,
  "process.getBuiltinModule": `process.getBuiltinModule("node:child_process").spawn("x");\n`,
  "getBuiltinModule from node:process": `import { getBuiltinModule } from "node:process";\ngetBuiltinModule("child_process");\n`,
  "getBuiltinModule destructured": `const { getBuiltinModule } = process;\ngetBuiltinModule("child_process");\n`,
  "a computed name on process": `const name = ["getBuiltin", "Module"].join("");\nprocess[name]("child_process");\n`,
  "a computed name on globalThis.process": `const name = ["getBuiltin", "Module"].join("");\nglobalThis.process[name]("child_process");\n`,
};
const boundary = diagnostic("product/launch-boundary", "launch");
const loader = diagnostic("product/launch-boundary", "loader");
const launchBoundaryReports = {
  "a named import": boundary,
  "a namespace import": boundary,
  "a re-export": boundary,
  "a dynamic import": boundary,
  "cross-spawn": boundary,
  "cross-spawn dynamically": boundary,
  "a require": boundary,
  "an import-equals require": boundary,
  createRequire: loader,
  "createRequire renamed": loader,
  "createRequire on the module": loader,
  "createRequire from a dynamic import": loader,
  "createRequire re-exported": loader,
  "createRequire by a string key": loader,
  "Module._load": loader,
};
const launchReports = (packageLaunch) => ({
  ...launchBoundaryReports,
  "a computed dynamic import": restricted(packageLaunch.computedImport),
  "a template literal dynamic import": restricted(packageLaunch.computedImport),
  "process.getBuiltinModule": restricted(packageLaunch.getBuiltinModule),
  "getBuiltinModule from node:process": restricted(
    packageLaunch.getBuiltinModule
  ),
  "getBuiltinModule destructured": restricted(packageLaunch.getBuiltinModule),
  "a computed name on process": restricted(
    packageLaunch.computedProcessProperty
  ),
  "a computed name on globalThis.process": restricted(
    packageLaunch.computedProcessProperty
  ),
});
const runtimeLaunchReports = launchReports(restrictedSyntax.runtimeLaunch);
const processLaunchReports = launchReports(
  restrictedSyntax.processPackageLaunch
);

test("runtime code launches programs only through the process owners", async () => {
  for (const place of [
    "packages/runtime/src/providers/claude.ts",
    "packages/runtime/src/providers/codex-connection.ts",
    "packages/runtime/src/index.ts",
  ])
    for (const [shape, code] of Object.entries(launches))
      await reportedAs(
        code,
        place,
        launchRules,
        [runtimeLaunchReports[shape]],
        `${place}: ${shape}`
      );
});

test("process package code launches programs only through its launch owners", async () => {
  for (const place of [
    "packages/process/src/launch.ts",
    "packages/process/src/supervisor.ts",
    "packages/process/src/lease.ts",
    "packages/process/src/clock.ts",
    "packages/process/src/remove-folder.ts",
  ])
    for (const [shape, code] of Object.entries(launches))
      await reportedAs(
        code,
        place,
        launchRules,
        [processLaunchReports[shape]],
        `${place}: ${shape}`
      );
});

test("launch-boundary checks the launch messages the config exports, only at the runtime and process package places", async () => {
  const configured = new ESLint({ cwd: repository });
  assert.notEqual(launchMessages.runtime, launchMessages.processPackage);
  const ownLauncher = "packages/runtime/src/providers/start-process";
  const runtimePlaces = async (places, allowed) => {
    for (const place of places) {
      const setting = (await configured.calculateConfigForFile(place)).rules?.[
        "product/launch-boundary"
      ];
      assert.ok(setting, `${place}: product/launch-boundary is not set`);
      assert.deepEqual(
        setting.slice(1),
        [{ message: launchMessages.runtime, ownLauncher, ...allowed }],
        place
      );
    }
  };
  await runtimePlaces(
    [
      "packages/runtime/src/providers/codex-connection.ts",
      "packages/runtime/src/providers/start-process.ts",
      "packages/runtime/src/index.ts",
    ],
    {}
  );
  await runtimePlaces(startProcessCallers, { allows: "ownLauncher" });
  await runtimePlaces(processOwners, { allows: "programs" });
  for (const place of [
    "packages/process/src/launch.ts",
    "packages/process/src/supervisor.ts",
    "packages/process/src/lease.ts",
    "packages/process/src/clock.ts",
    "packages/process/src/remove-folder.ts",
  ]) {
    const setting = (await configured.calculateConfigForFile(place)).rules?.[
      "product/launch-boundary"
    ];
    assert.ok(setting, `${place}: product/launch-boundary is not set`);
    assert.deepEqual(
      setting.slice(1),
      [{ message: launchMessages.processPackage }],
      place
    );
  }
  for (const place of [
    "packages/process/src/supervised.ts",
    "packages/process/src/bounded-command.ts",
    "packages/runtime/src/providers/process.test.ts",
    ...testPlaces,
  ])
    assert.equal(
      (await configured.calculateConfigForFile(place)).rules?.[
        "product/launch-boundary"
      ],
      undefined,
      place
    );
});

const startProcessCallers = [
  "packages/runtime/src/providers/json-rpc-connection.ts",
  "packages/runtime/src/providers/claude.ts",
  "packages/runtime/src/providers/opencode.ts",
];
const processOwners = [
  "packages/runtime/src/providers/container.ts",
  "packages/runtime/src/providers/recovery.ts",
  "packages/runtime/src/providers/login.ts",
];
const startProcessLoads = {
  "a named import": `import { startProcess } from "./start-process.ts";\nstartProcess(options);\n`,
  "a renamed import": `import { startProcess as start } from "./start-process.ts";\nstart(options);\n`,
  "another spelling of the path": `import { startProcess } from "../providers/start-process.ts";\nstartProcess(options);\n`,
  "a namespace import": `import * as own from "./start-process.ts";\nown.startProcess(options);\n`,
  "a dynamic import": `const own = await import("./start-process.ts");\nown.startProcess(options);\n`,
  "a require": `const own = require("./start-process.ts");\nown.startProcess(options);\n`,
  "an import-equals require": `import own = require("./start-process.ts");\nown.startProcess(options);\n`,
  "a re-export": `export { startProcess } from "./start-process.ts";\n`,
  "a re-export of everything": `export * from "./start-process.ts";\n`,
};

test("only the listed runtime files load startProcess, whatever way they load it", async () => {
  for (const place of [
    "packages/runtime/src/providers/codex-connection.ts",
    "packages/runtime/src/providers/codex.ts",
    "packages/runtime/src/providers/acp-session.ts",
    ...processOwners,
  ])
    for (const [shape, code] of Object.entries(startProcessLoads))
      await reportedAs(
        code,
        place,
        launchRules,
        [diagnostic("product/launch-boundary", "ownLauncher")],
        `${place}: ${shape}`
      );
});

test("the files that may load startProcess only call it, and hand it to no other file", async () => {
  const handsOver = {
    ...startProcessLoads,
    "an export of the import": `import { startProcess } from "./start-process.ts";\nexport { startProcess };\n`,
    "a default export": `import { startProcess } from "./start-process.ts";\nexport default startProcess;\n`,
    "another name": `import { startProcess } from "./start-process.ts";\nexport const start = startProcess;\n`,
    "an argument": `import { startProcess } from "./start-process.ts";\nregister(startProcess);\n`,
    "a property": `import { startProcess } from "./start-process.ts";\nexport const launchers = { startProcess };\n`,
    "a bound copy": `import { startProcess } from "./start-process.ts";\nexport const start = startProcess.bind(undefined);\n`,
  };
  const calls = new Set([
    "a named import",
    "a renamed import",
    "another spelling of the path",
  ]);
  for (const place of startProcessCallers)
    for (const [shape, code] of Object.entries(handsOver))
      await reportedAs(
        code,
        place,
        launchRules,
        calls.has(shape)
          ? []
          : [diagnostic("product/launch-boundary", "handedOver")],
        `${place}: ${shape}`
      );
});

test("a type of startProcess may be read anywhere, and tests may start programs", async () => {
  const typed = `import type { startProcess } from "./start-process.ts";\nexport type Attempt = ReturnType<typeof startProcess>;\n`;
  for (const place of [
    "packages/runtime/src/providers/codex-connection.ts",
    ...startProcessCallers,
    ...processOwners,
  ])
    assert.deepEqual(await lint(typed, place, launchRules), [], place);
  assert.deepEqual(
    await lint(
      `import { startProcess } from "./start-process.ts";\nstartProcess(options);\nexport type Attempt = ReturnType<typeof startProcess>;\n`,
      "packages/runtime/src/providers/claude.ts",
      launchRules
    ),
    []
  );
  for (const [shape, code] of Object.entries(startProcessLoads))
    assert.deepEqual(
      await lint(
        code,
        "packages/runtime/src/providers/process.test.ts",
        launchRules
      ),
      [],
      shape
    );
});

test("the process owners cannot reach a module the import check does not see", async () => {
  for (const place of processOwners)
    for (const [shape, code] of Object.entries(launches)) {
      const report = runtimeLaunchReports[shape];
      await reportedAs(
        code,
        place,
        launchRules,
        report === boundary ? [] : [report],
        `${place}: ${shape}`
      );
    }
});

test("process owners, type imports and code outside runtime may use child_process", async () => {
  const named = `import { execFile } from "node:child_process";\nexecFile("x");\n`;
  for (const place of [
    "packages/process/src/supervised.ts",
    "packages/process/src/bounded-command.ts",
    "packages/runtime/src/providers/container.ts",
    "packages/runtime/src/providers/recovery.ts",
    "packages/runtime/src/providers/login.ts",
    "packages/process/src/ready-line-support.ts",
    "packages/runtime/src/providers/process.test.ts",
    "packages/db/src/embedded.ts",
    "apps/server/src/workspace.ts",
  ])
    assert.deepEqual(await lint(named, place, launchRules), [], place);
  for (const [shape, code] of Object.entries({
    "a string dynamic import": `const claude = await import("./claude.ts");\nvoid claude;\n`,
    "a type from node:module": `import type { Module } from "node:module";\nexport type Loader = Module;\n`,
    "a computed name under process": `const name = String(Date.now());\nvoid process.env[name];\nvoid process.argv[Number(name)];\nvoid process["pid"];\n`,
  }))
    assert.deepEqual(
      await lint(code, "packages/runtime/src/providers/claude.ts", launchRules),
      [],
      shape
    );
  const bypasses = `import { createRequire } from "node:module";\nconst name = String(Date.now());\nawait import(name);\ncreateRequire(import.meta.url)(name);\nvoid process[name as keyof typeof process];\n`;
  for (const place of [
    "packages/process/src/supervised.ts",
    "packages/runtime/src/providers/process.test.ts",
    "packages/db/src/embedded.ts",
    "apps/server/src/workspace.ts",
  ])
    assert.deepEqual(await lint(bypasses, place, launchRules), [], place);
  assert.deepEqual(
    await lint(
      `import type { ChildProcess } from "node:child_process";\nexport type Child = ChildProcess;\n`,
      "packages/runtime/src/providers/claude.ts",
      launchRules
    ),
    []
  );
});

// packages의 src에는 아직 .tsx가 없어 파일 자리를 빌릴 수 없으므로, 그 자리에 걸리는 설정을 본다.
test("product rules reach .tsx files in packages as they reach .ts files", async () => {
  const productRuleNames = [
    "product/no-ignored-error",
    "@typescript-eslint/no-floating-promises",
    "@typescript-eslint/switch-exhaustiveness-check",
  ];
  const typed = (config) =>
    Boolean(config.languageOptions?.parserOptions?.projectService);
  for (const place of [
    "packages/db/src/view.tsx",
    "packages/runtime/src/providers/view.tsx",
    "apps/server/src/view.tsx",
  ]) {
    const ts = await eslint.calculateConfigForFile(place.replace(/x$/, ""));
    const tsx = await eslint.calculateConfigForFile(place);
    for (const rule of productRuleNames) {
      assert.ok(ts.rules[rule], `${place}: ${rule} is not on .ts`);
      assert.deepEqual(tsx.rules[rule], ts.rules[rule], `${place}: ${rule}`);
    }
    assert.ok(typed(tsx), `${place}: no type information`);
    assert.deepEqual(
      tsx.rules["no-restricted-syntax"],
      ts.rules["no-restricted-syntax"],
      `${place}: no-restricted-syntax`
    );
    assert.deepEqual(
      tsx.rules["no-restricted-imports"],
      ts.rules["no-restricted-imports"],
      `${place}: no-restricted-imports`
    );
  }
  const testTsx = await eslint.calculateConfigForFile(
    "packages/db/src/view.test.tsx"
  );
  assert.equal(testTsx.rules["product/no-bare-error"], undefined);
});

const unsafeRules = [
  "@typescript-eslint/no-unsafe-assignment",
  "@typescript-eslint/no-unsafe-member-access",
  "@typescript-eslint/no-unsafe-call",
  "@typescript-eslint/no-unsafe-return",
  "@typescript-eslint/no-unsafe-argument",
];

test("code may not use outside data before checking its shape", async () => {
  const unchecked = {
    assignment: `export function read(text: string) {\n  const row = JSON.parse(text);\n  return typeof row;\n}\n`,
    "member access": `export function read(text: string): unknown {\n  return JSON.parse(text).id;\n}\n`,
    call: `export function read(text: string): void {\n  JSON.parse(text)();\n}\n`,
    return: `export function read(text: string): number {\n  return JSON.parse(text);\n}\n`,
    argument: `const use = (n: number) => n;\nexport function read(text: string) {\n  return use(JSON.parse(text));\n}\n`,
  };
  for (const place of productPlaces)
    for (const [shape, code] of Object.entries(unchecked))
      assert.notDeepEqual(
        await lint(code, place, unsafeRules),
        [],
        `${place}: ${shape} not reported`
      );
  // 러너의 대역(`expect.any`)이 any라 시험은 담는 자리(assignment)가 아니라 읽는 자리에서 본다.
  const { assignment, ...used } = unchecked;
  for (const place of testPlaces) {
    for (const [shape, code] of Object.entries(used))
      assert.notDeepEqual(
        await lint(code, place, unsafeRules),
        [],
        `${place}: ${shape} not reported`
      );
    assert.deepEqual(await lint(assignment, place, unsafeRules), [], place);
  }
});

test("code may read outside data as unknown and check it", async () => {
  const checked = `export function read(text: string): number | undefined {\n  const row: unknown = JSON.parse(text);\n  return typeof row === "object" && row !== null && "id" in row && typeof row.id === "number"\n    ? row.id\n    : undefined;\n}\n`;
  for (const place of [...productPlaces, ...testPlaces])
    assert.deepEqual(await lint(checked, place, unsafeRules), [], place);
});

const assertionRule = ["@typescript-eslint/consistent-type-assertions"];

test("code declares the type of an object literal instead of asserting it", async () => {
  const asserted = [
    `type Row = { id: number };\nexport const row = { id: 1 } as Row;\n`,
    `type Row = { id: number };\nexport const rows = [1].map((id) => ({ id }) as Row);\n`,
  ];
  for (const place of [...productPlaces, ...testPlaces])
    for (const code of asserted)
      assert.deepEqual(
        await idsOf(code, place, assertionRule),
        [
          diagnostic(
            "@typescript-eslint/consistent-type-assertions",
            "unexpectedObjectTypeAssertion"
          ),
        ],
        `${place}: ${code}`
      );
  const allowed = [
    `type Row = { id: number };\nexport const row: Row = { id: 1 };\n`,
    `type Row = { id: number };\nexport const row = { id: 1 } satisfies Row;\n`,
    `export const row = { id: 1 } as const;\n`,
    // 객체 리터럴이 아닌 값의 단언은 이 규칙의 대상이 아니다.
    `export const text = (value: unknown) => value as string;\n`,
  ];
  for (const place of [...productPlaces, ...testPlaces])
    for (const code of allowed)
      assert.deepEqual(
        await lint(code, place, assertionRule),
        [],
        `${place}: ${code}`
      );
});

const equalityRule = ["eqeqeq"];

test("product code compares strictly except for the null check", async () => {
  for (const place of productPlaces) {
    for (const code of [
      `export const same = (a: unknown, b: unknown) => a == b;\n`,
      `export const other = (a: unknown) => a != 0;\n`,
    ])
      assert.deepEqual(
        await idsOf(code, place, equalityRule),
        [diagnostic("eqeqeq", "unexpected")],
        `${place}: ${code}`
      );
    assert.deepEqual(
      await lint(
        `export const missing = (a: unknown) => a == null || a != null;\n`,
        place,
        equalityRule
      ),
      [],
      place
    );
  }
});

// 물려받은 이름은 객체가 어디서 왔든(지역 객체 리터럴, 읽은 JSON, 설정) 있으므로 제품 코드·스크립트·시험·가짜 프로그램·설정 모두 본다.
const computedInRule = ["product/no-computed-in"];
const everyCodePlace = [
  ...productPlaces,
  "apps/web/src/shell.tsx",
  ...testPlaces,
  "apps/web/e2e/sample.spec.ts",
  "scripts/sample.mjs",
  "scripts/live/sample.mjs",
  ".agents/scripts/sample.mjs",
  "packages/runtime/test-fixtures/sample.mjs",
  "docker/runner/sample.mjs",
  "eslint.config.js",
];

test("code does not check a computed key with in", async () => {
  const caught = {
    "an argument against a local table": `const table = { a: 1 };\nexport const allowed = (key) => key in table;\n`,
    "a field against read data": `export const listed = (manifest, name) => name in manifest.dependencies;\n`,
    "a template with a value":
      "export const has = (table, key) => `x-${key}` in table;\n",
    "a call result": `export const has = (table, raw) => raw.trim() in table;\n`,
  };
  for (const place of everyCodePlace)
    for (const [shape, code] of Object.entries(caught))
      await reportedAs(
        code,
        place,
        computedInRule,
        [diagnostic("product/no-computed-in", "computed")],
        `${place}: ${shape}`
      );
});

const filePathRule = ["product/no-file-url-pathname"];

test("code does not take the path of a file URL from its pathname", async () => {
  const caught = {
    "the module's own address": `export const file = new URL(import.meta.url).pathname;\n`,
    "a file beside the module": `export const file = new URL("./x.json", import.meta.url).pathname;\n`,
    "a kept address": `const here = new URL(".", import.meta.url);\nexport const file = here.pathname;\n`,
    "a destructured address": `export const { pathname } = new URL(import.meta.url);\n`,
    "a destructured address under another name": `const here = new URL(import.meta.url);\nconst { pathname: file } = here;\nexport { file };\n`,
    "a string key": `export const file = new URL(import.meta.url)["pathname"];\n`,
    "a written file address": `export const file = new URL("file:///tmp/a%20b").pathname;\n`,
    "a worked out path on a written file address": `export const file = (name) => new URL(name, "file:///tmp/").pathname;\n`,
    "a written file address with a base": `export const file = new URL("FILE:///tmp/a", "https://example.org").pathname;\n`,
    "a file address object before a web address": `const page = new URL("file:///tmp/a");\nexport const file = new URL(page, "https://example.org").pathname;\n`,
    "a written file address after a space": `export const file = new URL(" file:///tmp/a").pathname;\n`,
    "a path that a colon follows": `export const file = new URL("./a:b.json", import.meta.url).pathname;\n`,
    "an address made from another": `import { pathToFileURL } from "node:url";\nexport const file = new URL("x", pathToFileURL("/tmp/").href).pathname;\n`,
  };
  const wrong = [];
  const check = async (code, place, expected, what) => {
    const found = await idsOf(code, place, filePathRule);
    if (!isDeepStrictEqual(found, expected)) wrong.push(`${place}: ${what}`);
  };
  const reported = [diagnostic("product/no-file-url-pathname", "pathname")];
  for (const place of everyCodePlace)
    for (const [shape, code] of Object.entries(caught))
      await check(code, place, reported, shape);
  for (const [
    value,
    use,
  ] of /** @type {[import("./lint-access-shapes.mjs").AccessShapeOptions["value"], (made: string) => string][]} */ ([
    [
      { module: "node:url", path: ["pathToFileURL"] },
      (made) => `export const file = ${made}("/tmp/a b").pathname;\n`,
    ],
    [
      { module: "node:url", path: ["URL"] },
      (made) => `export const file = new ${made}(import.meta.url).pathname;\n`,
    ],
    [
      { global: "URL", path: [] },
      (made) => `export const file = new ${made}(import.meta.url).pathname;\n`,
    ],
  ]))
    for (const { shape, code, same } of accessShapes({ value, use }))
      await check(code, "scripts/sample.mjs", same ? reported : [], shape);
  for (const allowed of [
    `export const path = (request) => new URL(request.url, "http://localhost").pathname;\n`,
    `import { fileURLToPath } from "node:url";\nexport const file = fileURLToPath(new URL("./x", import.meta.url));\n`,
    `export const file = (at) => at.pathname;\n`,
    `export const path = new URL("https://example.org/a", import.meta.url).pathname;\n`,
    "export const path = new URL(`HTTPS://example.org/${name}`, import.meta.url).pathname;\n",
    `const page = "https://example.org/a";\nexport const path = new URL(page, import.meta.url).pathname;\n`,
    `const page = new URL("https://example.org/a");\nexport const path = new URL(page, import.meta.url).pathname;\n`,
    `const page = new URL("https://example.org/a");\nexport const path = new URL(page.href, import.meta.url).pathname;\n`,
    `export const path = new URL(" \\n\\0https://example.org/a", import.meta.url).pathname;\n`,
    `export function Made() {\n  this.path = new.target.url.pathname;\n  this.other = new URL("./a", new.target.url).pathname;\n}\n`,
    `const here = new URL(".", here);\nexport const file = here.pathname;\n`,
    `const here = new URL(here, here);\nexport const file = here.pathname;\n`,
  ])
    await check(allowed, "scripts/sample.mjs", [], allowed);
  assert.deepEqual(wrong, []);
});

test("code may check a written key with in, and checks a computed key with Object.hasOwn or a Map", async () => {
  // 적어 둔 이름은 그 모양을 가진 값인지 가리는 확인이다(TypeScript가 그 이름으로 타입을 좁힌다). 물려받은 이름을 적을 일이 없다.
  const allowed = [
    `export const coded = (error) => typeof error === "object" && error !== null && "code" in error;\n`,
    "export const written = (value) => `code` in value;\n",
    `export const first = (list) => 0 in list;\n`,
    `export class Box {\n  #value = 1;\n  static is(other) {\n    return #value in other;\n  }\n}\n`,
    `const table = { a: 1 };\nexport const allowed = (key) => Object.hasOwn(table, key);\n`,
    `const table = new Map([["a", 1]]);\nexport const allowed = (key) => table.has(key);\n`,
    `export function each(table) {\n  for (const key in table) console.log(key);\n}\n`,
  ];
  for (const place of everyCodePlace)
    for (const code of allowed)
      assert.deepEqual(
        await lint(code, place, computedInRule),
        [],
        `${place}: ${code}`
      );
});

const asyncWork = `const work = async () => 1;\n`;
const floatingRule = ["@typescript-eslint/no-floating-promises"];

test("product code handles the failure of every promise it starts", async () => {
  const floating = {
    "a bare call": `${asyncWork}export function run() {\n  work();\n}\n`,
    "then without a rejection handler": `${asyncWork}export function run() {\n  work().then(() => 1);\n}\n`,
  };
  for (const place of productPlaces)
    for (const [shape, code] of Object.entries(floating))
      assert.deepEqual(
        await idsOf(code, place, floatingRule),
        [diagnostic("@typescript-eslint/no-floating-promises", "floatingVoid")],
        `${place}: ${shape}`
      );
  const handled = {
    awaited: `${asyncWork}export async function run() {\n  await work();\n}\n`,
    "marked with void": `${asyncWork}export function run() {\n  void work();\n}\n`,
    caught: `${asyncWork}export function run() {\n  work().catch((error: unknown) => console.warn(error));\n}\n`,
    returned: `${asyncWork}export function run() {\n  return work();\n}\n`,
  };
  for (const [shape, code] of Object.entries(handled))
    assert.deepEqual(
      await lint(code, productPlaces[0], floatingRule),
      [],
      shape
    );
  for (const place of testPlaces)
    assert.deepEqual(
      await idsOf(floating["a bare call"], place, floatingRule),
      [diagnostic("@typescript-eslint/no-floating-promises", "floating")],
      place
    );
});

const thenableRule = ["@typescript-eslint/await-thenable"];

test("code awaits only what can settle later", async () => {
  const idle = `const read = () => 1;\nexport const run = async () => await read();\n`;
  const settling = `${asyncWork}export const run = async () => await work();\n`;
  for (const place of [...productPlaces, ...toolPlaces, ...testPlaces]) {
    await reportedAs(
      idle,
      place,
      thenableRule,
      [diagnostic("@typescript-eslint/await-thenable", "await")],
      place
    );
    assert.deepEqual(await lint(settling, place, thenableRule), [], place);
  }
});

const misusedRule = ["@typescript-eslint/no-misused-promises"];

test("product code does not pass an async function where the result is dropped", async () => {
  const misused = {
    "a callback": [
      `${asyncWork}export const run = (items: number[]) => items.forEach(work);\n`,
      "voidReturnArgument",
    ],
    "a handler property": [
      `const on = (handlers: { onError: () => void }) => handlers;\nexport const run = () => on({ onError: async () => {} });\n`,
      "voidReturnProperty",
    ],
    "a condition": [
      `${asyncWork}export const run = () => (work() ? 1 : 2);\n`,
      "conditional",
    ],
  };
  for (const place of productPlaces)
    for (const [shape, [code, messageId]] of Object.entries(misused))
      assert.deepEqual(
        await idsOf(code, place, misusedRule),
        [diagnostic("@typescript-eslint/no-misused-promises", messageId)],
        `${place}: ${shape}`
      );
  assert.deepEqual(
    await idsOf(
      `export const view = <button onClick={async () => {}} />;\n`,
      "apps/web/src/shell.tsx",
      misusedRule
    ),
    [
      diagnostic(
        "@typescript-eslint/no-misused-promises",
        "voidReturnAttribute"
      ),
    ]
  );
  assert.deepEqual(
    await lint(
      `${asyncWork}export const view = <button onClick={() => void work()} />;\n`,
      "apps/web/src/shell.tsx",
      misusedRule
    ),
    []
  );
  for (const place of testPlaces)
    assert.deepEqual(
      await idsOf(misused["a callback"][0], place, misusedRule),
      [
        diagnostic(
          "@typescript-eslint/no-misused-promises",
          "voidReturnArgument"
        ),
      ],
      place
    );
});

const deprecatedRule = ["@typescript-eslint/no-deprecated"];

test("product code does not use what is marked deprecated", async () => {
  const uses = (tag) =>
    `${tag}const old = () => 1;\nexport const value = old();\n`;
  const deprecated = uses(`/** @deprecated 새 함수를 씁니다. */\n`);
  for (const place of productPlaces)
    assert.deepEqual(
      await idsOf(deprecated, place, deprecatedRule),
      [diagnostic("@typescript-eslint/no-deprecated", "deprecatedWithReason")],
      place
    );
  assert.deepEqual(await lint(uses(""), productPlaces[0], deprecatedRule), []);
});

const parsedRule = ["product/no-assertion-on-parsed-data"];

test("code does not assert a type on data it has just read", async () => {
  const asserted = {
    "parsed text": `type Row = { id: number };\nexport const read = (text: string) => JSON.parse(text) as Row;\n`,
    "a const alias of JSON.parse": `type Row = { id: number };\nconst parse = JSON.parse;\nexport const read = (text: string) => parse(text) as Row;\n`,
    "a destructured JSON.parse": `type Row = { id: number };\nconst { parse } = JSON;\nexport const read = (text: string) => parse(text) as Row;\n`,
    "parsed text or null": `type Row = { id: number };\nexport const read = (text: string) => JSON.parse(text) as Row | null;\n`,
    "through unknown": `type Row = { id: number };\nexport const read = (text: string) => JSON.parse(text) as unknown as Row;\n`,
    "a response body": `type Row = { id: number };\nexport const read = async (res: Response) => (await res.json()) as Row;\n`,
    "a body promise": `type Row = { id: number };\nexport const read = (res: Response) => res.json() as Promise<Row>;\n`,
    "a sent request's body": `type Row = { id: number };\nexport const read = (sent: { postDataJSON(): unknown }) => sent.postDataJSON() as Row;\n`,
    "parsed text with a default": `type Row = { id: number };\nexport const read = (text: string) => (JSON.parse(text) ?? {}) as Row;\n`,
    "a body with a default": `type Row = { id: number };\nexport const read = async (res: Response) => ((await res.json()) ?? {}) as Row;\n`,
    "a body read in then": `type Row = { id: number };\nexport const read = (url: string) => fetch(url).then((res) => res.json()) as Promise<Row>;\n`,
    "parsed text in angle brackets": `type Row = { id: number };\nexport const read = (text: string) => <Row>JSON.parse(text);\n`,
    "a declaration that names a type": `type Row = { id: number };\nexport const read = (text: string) => {\n  const row: Row = JSON.parse(text);\n  return row;\n};\n`,
    "a declared body that names a type": `type Row = { id: number };\nexport const read = async (res: Response) => {\n  const row: Row = await res.json();\n  return row;\n};\n`,
    "a declared body promise": `type Row = { id: number };\nexport const read = (res: Response) => {\n  const row: Promise<Row> = res.json();\n  return row;\n};\n`,
    "a field that names a type": `type Row = { id: number };\nexport class Kept {\n  row: Row = JSON.parse("{}");\n}\n`,
    "an assertion inside a declaration": `type Row = { id: number };\nexport const read = (text: string) => {\n  const row: Row = JSON.parse(text) as Row;\n  return row;\n};\n`,
    "a type of its own named Promise": `type Promise<T> = { id: T };\nexport const read = (text: string) => JSON.parse(text) as Promise<unknown>;\n`,
    "a body with a fallback": `type Row = { id: number };\nexport const read = async (res: Response) =>\n  (await res.json().catch(() => undefined)) as Row | undefined;\n`,
  };
  for (const place of [...productPlaces, ...testPlaces])
    for (const [shape, code] of Object.entries(asserted))
      await reportedAs(
        code,
        place,
        parsedRule,
        [diagnostic("product/no-assertion-on-parsed-data", "asserted")],
        `${place}: ${shape}`
      );
  const checked = {
    "received as unknown": `export const read = (text: string) => {\n  const row: unknown = JSON.parse(text);\n  return typeof row === "number" ? row : undefined;\n};\n`,
    "asserted as unknown": `export const read = (text: string) => JSON.parse(text) as unknown;\n`,
    "a body as unknown": `export const read = async (res: Response): Promise<unknown> => res.json();\n`,
    "a body promise received as unknown": `export const read = (res: Response) => {\n  const body: Promise<unknown> = res.json();\n  return body;\n};\n`,
    "in angle brackets as unknown": `export const read = (text: string) => <unknown>JSON.parse(text);\n`,
    "a declaration of another value": `export const read = (text: string) => {\n  const n: number = Number(text);\n  return n;\n};\n`,
    "another value": `export const read = (value: unknown) => value as string;\n`,
    "another then": `export const read = (work: Promise<unknown>) => work.then((value) => String(value)) as Promise<string>;\n`,
  };
  await reportedAs(
    `type Row = { id: number };\nconst Json = JSON;\nexport const read = (text: string) => Json.parse(text) as Row;\n`,
    productPlaces[0],
    parsedRule,
    [diagnostic("product/no-assertion-on-parsed-data", "asserted")],
    "an alias of JSON"
  );
  checked["a local JSON"] =
    `type Row = { id: number };\nconst JSON = { parse: (text: string): Row => ({ id: text.length }) };\nexport const read = (text: string) => JSON.parse(text) as Row;\n`;
  for (const [shape, code] of Object.entries(checked))
    assert.deepEqual(await lint(code, productPlaces[0], parsedRule), [], shape);
});

const assertedTypeRules = [
  "@typescript-eslint/no-unsafe-type-assertion",
  "@typescript-eslint/no-unnecessary-type-assertion",
  "@typescript-eslint/no-non-null-assertion",
  "@typescript-eslint/no-shadow",
  "product/no-definite-assignment",
];

test("product code and tools claim no type, value or name they have not shown", async () => {
  const unsafe = (messageId) =>
    diagnostic("@typescript-eslint/no-unsafe-type-assertion", messageId);
  const shadowed = diagnostic("@typescript-eslint/no-shadow", "noShadow");
  const definite = diagnostic("product/no-definite-assignment", "definite");
  const claims = {
    "a narrower type": [
      `export const read = (value: unknown) => value as string;\n`,
      unsafe("unsafeTypeAssertion"),
    ],
    "a type through unknown": [
      `export const read = (value: { id: number }) => value as unknown as string;\n`,
      unsafe("unsafeTypeAssertion"),
    ],
    "a type on any": [
      `export const read = (value: any) => value as string;\n`,
      unsafe("unsafeOfAnyTypeAssertion"),
    ],
    "a type it already has": [
      `export const read = (value: string) => value as string;\n`,
      diagnostic(
        "@typescript-eslint/no-unnecessary-type-assertion",
        "unnecessaryAssertion"
      ),
    ],
    "a value that may be missing": [
      `export const read = (list: string[]) => list[0]!;\n`,
      diagnostic("@typescript-eslint/no-non-null-assertion", "noNonNull"),
    ],
    "a variable as assigned": [
      `let kept!: string;\nexport const read = () => kept;\n`,
      definite,
    ],
    "a field as assigned": [
      `export class Kept {\n  value!: string;\n}\n`,
      definite,
    ],
    "a name of an outer value": [
      `const row = 1;\nexport const read = (row: number) => row;\nexport { row };\n`,
      shadowed,
    ],
    "a name declared outside later": [
      `export const read = (row: number) => row;\nexport const row = 1;\n`,
      shadowed,
    ],
    "a name of an outer type": [
      `type Row = number;\nexport const read = (Row: Row) => Row;\n`,
      shadowed,
    ],
  };
  // 모든 코드 파일이 이 규칙들을 받는지는 lint-scope.test.mjs가 본다.
  for (const place of [productPlaces[0], toolPlaces[0]])
    for (const [shape, [code, expected]] of Object.entries(claims))
      await reportedAs(
        code,
        place,
        assertedTypeRules,
        [expected],
        `${place}: ${shape}`
      );
  const shown = {
    "a wider type": `export const read = (value: string) => value as string | undefined;\n`,
    "a constant": `export const kinds = ["a", "b"] as const;\n`,
    "a checked literal": `export const row = { id: 1 } satisfies { id: number };\n`,
    "a value assigned later": `let kept: string | undefined;\nexport const read = () => (kept ??= "a");\n`,
    "the same name side by side": `export const a = (row: number) => row;\nexport const b = (row: number) => row;\n`,
  };
  for (const [shape, code] of Object.entries(shown))
    assert.deepEqual(
      await lint(code, productPlaces[0], assertedTypeRules),
      [],
      shape
    );
});

const elementRule = ["product/no-claimed-element"];

test("code does not name the class of an element it looked up without checking it", async () => {
  const written = diagnostic(elementRule[0], "written");
  const inferred = diagnostic(elementRule[0], "inferred");
  const claims = {
    "one element": [
      `export const read = (root: Element) => root.querySelector<HTMLElement>(".a");\n`,
      written,
    ],
    "every element": [
      `export const read = () => document.querySelectorAll<SVGGElement>(".a");\n`,
      written,
    ],
    "an ancestor": [
      `export const read = (from: Element) => from.closest<HTMLElement>(".a");\n`,
      written,
    ],
    "a tag name given a class": [
      `export const read = () => document.querySelector<HTMLInputElement>("h1");\n`,
      written,
    ],
    "an optional root": [
      `export const read = (root?: Element) => root?.querySelector<HTMLElement>(".a");\n`,
      written,
    ],
    "an optional method": [
      `export const read = (root: Element) => root.querySelector?.<HTMLElement>(".a");\n`,
      written,
    ],
    "a written key": [
      `export const read = (root: Element) => root["querySelector"]<HTMLElement>(".a");\n`,
      written,
    ],
    "a narrowed root": [
      `export const read = (root: Pick<ParentNode, "querySelector">) => root.querySelector<HTMLElement>(".a");\n`,
      written,
    ],
    "a method taken by destructuring": [
      `export const read = ({ closest }: Element) => closest<HTMLElement>(".a");\n`,
      written,
    ],
    "the class of the variable": [
      `export const found: HTMLElement | null = document.querySelector(".a");\n`,
      inferred,
    ],
    "the class of the result": [
      `export const read = (from: Element): HTMLElement | null => from.closest(".a");\n`,
      inferred,
    ],
    "the class of a parameter": [
      `const focus = (element: HTMLElement | null) => element?.focus();\nexport const read = () => focus(document.querySelector(".a"));\n`,
      inferred,
    ],
    "the class of a list": [
      `export const found: NodeListOf<HTMLElement> = document.querySelectorAll(".a");\n`,
      inferred,
    ],
    "a class the caller names": [
      `export const read = <E extends Element>(selector: string): E | null => document.querySelector(selector);\n`,
      inferred,
    ],
  };
  const places = [
    "apps/web/src/api.ts",
    "apps/web/e2e/research-map.spec.ts",
    "scripts/live/chaos-interrupt.ts",
  ];
  const dom = `/// <reference lib="dom" />\n`;
  for (const place of places)
    for (const [shape, [code, expected]] of Object.entries(claims))
      await reportedAs(
        dom + code,
        place,
        elementRule,
        [expected],
        `${place}: ${shape}`
      );
  const checked = {
    "an element as it comes": `export const read = (root: Element) => root.querySelector(".a");\n`,
    "an element where any is taken": `export const found: Element | null = document.querySelector(".a");\n`,
    "a node where any is taken": `export const found: Node | null = document.querySelector(".a");\n`,
    "a value of unknown type": `export const found: unknown = document.querySelector(".a");\n`,
    "a class a tag name tells": `export const found: HTMLHeadingElement | null = document.querySelector("h1");\n`,
    "a tag name written twice": `export const read = () => document.querySelector<"h1">("h1");\n`,
    "a checked class": `export const read = (root: Element) => {\n  const found = root.querySelector(".a");\n  return found instanceof HTMLElement ? found : null;\n};\n`,
    "a listener": `export const listen = () => document.addEventListener<"click">("click", (event) => event.clientX);\n`,
    "a method of the same name": `export const read = (own: { querySelector<T>(selector: string): T }) => own.querySelector<number>(".a");\n`,
  };
  for (const [shape, code] of Object.entries(checked))
    assert.deepEqual(await lint(dom + code, places[0], elementRule), [], shape);
  assert.deepEqual(
    await lint(
      `import { empty } from "../fixtures/dom-names/lib.dom.helpers.ts";\nexport const none = empty<number>();\n`,
      "scripts/live/chaos-interrupt.ts",
      elementRule
    ),
    [],
    "a file of the repository named like the DOM declarations"
  );
});

const commitRule = ["product/after-commit-only"];
const commitHead = `import type { AfterCommitDeps } from "./after-commit.ts";\nimport type { RunDispatcher } from "./dispatcher.ts";\nimport type { EventHub } from "./event-hub.ts";\n`;

test("server code reaches the hub and the dispatcher after a commit only through applyAfterCommit", async () => {
  const direct = {
    "a publish": `export const run = (hub: EventHub) => hub.publish();\n`,
    "a settings signal": `export const run = (hub: EventHub) => hub.publishSettingsChanged();\n`,
    "a narrowed hub": `export const run = ({ hub }: AfterCommitDeps) => hub.publish();\n`,
    "a hub under another name": `export const run = (events: EventHub) => events.publish();\n`,
    "a private field": `export class Holder {\n  readonly #hub: EventHub;\n  constructor(hub: EventHub) {\n    this.#hub = hub;\n  }\n  run() {\n    this.#hub.publish();\n  }\n}\n`,
    "a written key": `export const run = (hub: EventHub) => hub["publish"]();\n`,
    "a computed key": `export const run = (hub: EventHub, key: "publish" | "publishSettingsChanged") => hub[key]();\n`,
    "an optional hub": `export const run = (hub?: EventHub) => hub?.publish();\n`,
    "a method handed over": `export const run = (hub: EventHub) => [1].forEach(hub.publishSettingsChanged);\n`,
    "a method taken by destructuring": `export const run = (hub: EventHub) => {\n  const { publishSettingsChanged: tell } = hub;\n  tell();\n};\n`,
    "a cancel": `export const run = (dispatcher: RunDispatcher) => dispatcher.cancel(null);\n`,
    "a kick": `export const run = (runs: RunDispatcher) => runs.kick("a");\n`,
    "an organization kick": `export const run = (runs: RunDispatcher) => runs.kickOrganization("o");\n`,
    "a provider kick": `export const run = (deps: AfterCommitDeps) => deps.dispatcher.kickProvider("p");\n`,
  };
  for (const [shape, code] of Object.entries(direct))
    await reportedAs(
      commitHead + code,
      "apps/server/src/app.ts",
      commitRule,
      [diagnostic(commitRule[0], "direct")],
      shape
    );
  const allowed = {
    "a subscription": `export const run = (hub: EventHub) => hub.subscribeSettings(() => {});\n`,
    "a steer": `export const run = (runs: RunDispatcher) => runs.running("r");\n`,
    "the hub handed on": `export const run = (hub: EventHub, use: (hub: EventHub) => void) => use(hub);\n`,
    "a private field of the hub's own": `export class Holder {\n  readonly #hub: EventHub;\n  constructor(hub: EventHub) {\n    this.#hub = hub;\n  }\n  own() {\n    return this.#hub;\n  }\n}\n`,
    "another hub": `export const run = (hub: { publish(): void }) => hub.publish();\n`,
    "another cancel": `export const run = (dispatcher: ReadableStream) => dispatcher.cancel();\n`,
  };
  for (const [shape, code] of Object.entries(allowed))
    assert.deepEqual(
      await lint(commitHead + code, "apps/server/src/app.ts", commitRule),
      [],
      shape
    );
  for (const place of ["after-commit.ts", "dispatcher.ts", "readiness.ts"])
    assert.deepEqual(
      await lint(
        `import type { EventHub } from "./event-hub.ts";\nexport const run = (hub: EventHub) => hub.publish();\n`,
        `apps/server/src/${place}`,
        commitRule
      ),
      [],
      place
    );
});

const routeRule = ["product/no-own-express-route"];

test("server code registers HTTP routes only in the modules that own a list of them", async () => {
  const head = `import express from "express";\n`;
  const own = {
    "an app": `const app = express();\napp.get("/api/new", (_req, res) => res.end());\n`,
    "a router": `const router = express.Router();\nrouter.post("/new", (_req, res) => res.end());\n`,
    "a received app": `export const add = (server: express.Express) => server.patch("/api/new", (_req, res) => res.end());\n`,
    "a narrowed app": `export const add = (app: Pick<express.Express, "put">) => app.put("/api/new", (_req, res) => res.end());\n`,
    "every method": `express().all("/api/new", (_req, res) => res.end());\n`,
    "a route": `express().route("/api/new");\n`,
    "a written key": `express()["delete"]("/api/new", (_req, res) => res.end());\n`,
    "a computed key": `export const add = (app: express.Express, method: "get" | "post") => app[method]("/api/new", (_req, res) => res.end());\n`,
    "a method taken by destructuring": `const { get } = express.Router();\nvoid get;\n`,
    "a method handed over": `const router = express.Router();\nexport const add = router.get;\n`,
  };
  for (const [shape, code] of Object.entries(own))
    await reportedAs(
      head + code,
      "apps/server/src/app.ts",
      routeRule,
      [diagnostic(routeRule[0], "own")],
      shape
    );
  const allowed = {
    "a mount": `const app = express();\napp.use("/api/tools", express.Router());\n`,
    "a request header": `export const host = (req: express.Request) => req.get("host");\n`,
    "a response header": `export const type = (res: express.Response) => res.get("content-type");\n`,
    "another get": `export const read = (values: Map<string, string>) => values.get("a");\n`,
  };
  for (const [shape, code] of Object.entries(allowed))
    assert.deepEqual(
      await lint(head + code, "apps/server/src/app.ts", routeRule),
      [],
      shape
    );
  for (const place of ["owner-routes.ts", "tools.ts", "channel-routes.ts"])
    assert.deepEqual(
      await lint(head + own["an app"], `apps/server/src/${place}`, routeRule),
      [],
      place
    );
});

test("the read-assertion rule does not replace the bans already on runtime code", async () => {
  // 같은 규칙 이름을 뒤 블록이 덮어쓰면 기존 금지가 조용히 사라진다.
  await reportedAs(
    `const name = ["node", "child_process"].join(":");\nconst cp = await import(name);\nvoid cp;\n`,
    "packages/runtime/src/providers/claude.ts",
    ["no-restricted-syntax"],
    [restricted(restrictedSyntax.runtimeLaunch.computedImport)],
    "the runtime's launch bypass ban is gone"
  );
  await reportedAs(
    `const cp = await import("node:child_process");\ncp.spawn("x");\n`,
    "packages/runtime/src/providers/claude.ts",
    ["product/launch-boundary"],
    [diagnostic("product/launch-boundary", "launch")],
    "the runtime's launch ban is gone"
  );
});

const syncCommandRule = ["product/sync-command-timeout"];

test("product and test code runs a program synchronously only with a timeout", async () => {
  const places = [...productPlaces, ...testPlaces];
  const unbounded = {
    "an execFileSync without options": `import { execFileSync } from "node:child_process";\nexport const out = () => execFileSync("ps", ["-o", "lstart="]);\n`,
    "an execFileSync without a timeout": `import { execFileSync } from "node:child_process";\nexport const out = () => execFileSync("ps", [], { encoding: "utf8" });\n`,
    "a spawnSync without a timeout": `import { spawnSync } from "child_process";\nexport const out = () => spawnSync("taskkill", ["/F"], { stdio: "ignore" });\n`,
    "an execSync without a timeout": `import { execSync } from "node:child_process";\nexport const out = () => execSync("ps");\n`,
    "a renamed import": `import { execFileSync as run } from "node:child_process";\nexport const out = () => run("ps", []);\n`,
    "a namespace call": `import * as cp from "node:child_process";\nexport const out = () => cp.spawnSync("ps", [], { encoding: "utf8" });\n`,
    // Node는 timeout이 0이거나 undefined면 기다림에 끝을 두지 않는다.
    "a zero timeout": `import { execFileSync } from "node:child_process";\nexport const out = () => execFileSync("ps", [], { timeout: 0 });\n`,
    "an undefined timeout": `import { spawnSync } from "node:child_process";\nexport const out = () => spawnSync("ps", [], { timeout: undefined });\n`,
    // 옵션을 변수로 넘기면 상한이 있는지 확인할 수 없다.
    "options in a variable": `import { execFileSync } from "node:child_process";\nconst options = { timeout: 1000 };\nexport const out = () => execFileSync("ps", [], options);\n`,
    "a name taken from a dynamic import": `const { execFileSync } = await import("node:child_process");\nexport const out = () => execFileSync("ps", []);\n`,
    "a name taken from getBuiltinModule": `const { spawnSync: run } = process.getBuiltinModule("node:child_process");\nexport const out = () => run("ps", []);\n`,
    "a const alias": `import { execFileSync } from "node:child_process";\nconst run = execFileSync;\nexport const out = () => run("ps", []);\n`,
    "an alias of the module object": `import * as cp from "node:child_process";\nconst tools = cp;\nexport const out = () => tools.spawnSync("ps", []);\n`,
  };
  for (const place of places)
    for (const [shape, code] of Object.entries(unbounded))
      assert.deepEqual(
        await idsOf(code, place, syncCommandRule),
        [diagnostic("product/sync-command-timeout", "missing")],
        `${place}: ${shape}`
      );
  // 시한은 있지만 시한에 신호(기본 SIGTERM)만 보내 끝을 보장하지 않는다.
  const soft = {
    "a timeout without a kill signal": `import { execFileSync } from "node:child_process";\nexport const out = () => execFileSync("ps", [], { timeout: 5000 });\n`,
    "a timeout with SIGTERM": `import { spawnSync } from "node:child_process";\nexport const out = () => spawnSync("ps", [], { timeout: 5000, killSignal: "SIGTERM" });\n`,
    "a kill signal in a variable": `import { execSync } from "node:child_process";\nconst killSignal = "SIGKILL";\nexport const out = () => execSync("ps", { timeout: 5000, killSignal });\n`,
  };
  for (const place of places)
    for (const [shape, code] of Object.entries(soft))
      assert.deepEqual(
        await idsOf(code, place, syncCommandRule),
        [diagnostic("product/sync-command-timeout", "soft")],
        `${place}: ${shape}`
      );
  const bounded = [
    `import { execFileSync } from "node:child_process";\nexport const out = () => execFileSync("ps", [], { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" });\n`,
    `import { spawnSync } from "node:child_process";\nconst timeout = 5000;\nexport const out = () => spawnSync("ps", ["-p", "1"], { timeout, killSignal: "SIGKILL" });\n`,
    `import { execSync } from "node:child_process";\nexport const out = () => execSync("ps", { timeout: 5000, "killSignal": "SIGKILL" });\n`,
    `const execFileSync = (name: string) => name;\nexport const out = () => execFileSync("ps");\n`,
    `import { execFileSync } from "node:child_process";\nvoid execFileSync;\nexport const out = (execFileSync: (name: string) => string) => execFileSync("ps");\n`,
    `const fake = { spawnSync: (name: string) => name };\nexport const out = () => fake.spawnSync("ps");\n`,
  ];
  for (const place of places)
    for (const code of bounded)
      assert.deepEqual(
        await lint(code, place, syncCommandRule),
        [],
        `${place}: ${code}`
      );
});

const ignoredErrorRule = ["product/no-ignored-error"];

test("product and test code do not drop an error without naming it", async () => {
  const dropped = {
    "a catch without an error variable": `export function read(text: string) {\n  try {\n    return JSON.parse(text) as unknown;\n  } catch {\n    return undefined;\n  }\n}\n`,
    "an empty catch without an error variable": `export function run(work: () => void) {\n  try {\n    work();\n  } catch {\n    // 실패해도 괜찮다.\n  }\n}\n`,
    "a .catch handler without a parameter": `export const read = (work: Promise<string>) => work.catch(() => "");\n`,
    "a .catch function expression without a parameter": `export const read = (work: Promise<string>) => work.catch(function () {\n  return "";\n});\n`,
    "a .then rejection handler without a parameter": `export const read = (work: Promise<string>) => work.then((text) => text, () => "");\n`,
    "a handler on a promise other than the one returned": `export function later(work: Promise<string>, other: Promise<string>) {\n  work.catch(() => {});\n  return other;\n}\n`,
    "an underscored catch variable": `export function read(text: string) {\n  try {\n    return JSON.parse(text) as unknown;\n  } catch (_error) {\n    return undefined;\n  }\n}\n`,
    "an underscored .catch parameter": `export const read = (work: Promise<string>) => work.catch((_error: unknown) => "");\n`,
    "an underscored .then rejection parameter": `export const read = (work: Promise<string>) => work.then(undefined, (_error: unknown) => "");\n`,
    "a catch that throws another error without the cause": `export function read(text: string) {\n  try {\n    return JSON.parse(text) as unknown;\n  } catch {\n    throw new Error("unreadable");\n  }\n}\n`,
    "a .catch handler that throws another error without the cause": `export const read = (work: Promise<string>) => work.catch(() => {\n  throw new Error("unreadable");\n});\n`,
    "a bracketed .catch handler without a parameter": `export const read = (work: Promise<string>) => work["catch"](() => "");\n`,
  };
  const droppedAs = {
    "a catch without an error variable": "unnamed",
    "an empty catch without an error variable": "unnamed",
    "a .catch handler without a parameter": "unnamed",
    "a .catch function expression without a parameter": "unnamed",
    "a .then rejection handler without a parameter": "unnamed",
    "a handler on a promise other than the one returned": "unnamed",
    "an underscored catch variable": "underscore",
    "an underscored .catch parameter": "underscore",
    "an underscored .then rejection parameter": "underscore",
    "a catch that throws another error without the cause": "unnamed",
    "a .catch handler that throws another error without the cause": "unnamed",
    "a bracketed .catch handler without a parameter": "unnamed",
  };
  for (const place of [...productPlaces, ...testPlaces])
    for (const [shape, code] of Object.entries(dropped))
      assert.deepEqual(
        await idsOf(code, place, ignoredErrorRule),
        [diagnostic("product/no-ignored-error", droppedAs[shape])],
        `${place}: ${shape}`
      );
  const kept = [
    // 받은 약속을 그대로 돌려주면 오류도 부른 쪽에 그대로 간다.
    `export function later(work: Promise<string>) {\n  work.catch(() => {});\n  return work;\n}\n`,
    `export function read(text: string) {\n  try {\n    return JSON.parse(text) as unknown;\n  } catch (error) {\n    if (error instanceof SyntaxError) return undefined;\n    throw error;\n  }\n}\n`,
    `export const read = (work: Promise<string>) =>\n  work.catch((error: unknown) => {\n    console.warn("read failed", error);\n    return "";\n  });\n`,
    `export const read = (work: Promise<string>) =>\n  work.then(\n    (text) => text,\n    (error: unknown) => {\n      throw new Error("read failed", { cause: error });\n    }\n  );\n`,
    `export function read(text: string) {\n  try {\n    return JSON.parse(text) as unknown;\n  } catch (_error) {\n    throw new Error("unreadable", { cause: _error });\n  }\n}\n`,
    `import { orIfUnreadable, settled } from "@babojubot/contracts";\nexport const read = (text: string) => orIfUnreadable((): unknown => JSON.parse(text), undefined);\nexport const wait = (work: Promise<string>) => settled(work);\nexport const trim = (work: Promise<string>) => work.then((text) => text.trim());\n`,
  ];
  for (const place of [...productPlaces, ...testPlaces])
    for (const code of kept)
      assert.deepEqual(
        await lint(code, place, ignoredErrorRule),
        [],
        `${place}: ${code}`
      );
});

const chainedSettledRule = ["product/no-chained-settled"];
const settledImport = `import { settled } from "@babojubot/contracts";\n`;

test("product code does not chain follow-up work inside settled", async () => {
  const chained = {
    "a then": `${settledImport}export const save = (work: Promise<string>, done: () => void) => settled(work.then(done));\n`,
    "a finally": `${settledImport}export const save = (work: Promise<string>, done: () => void) => void settled(work.finally(done));\n`,
    "a catch": `${settledImport}export const save = (work: Promise<string>) => settled(work.catch((error: unknown) => console.warn(error)));\n`,
    "a bracketed then": `${settledImport}export const save = (work: Promise<string>, done: () => void) => settled(work["then"](done));\n`,
    "a chain after a call": `${settledImport}export const save = (send: () => Promise<string>, done: () => void) => settled(send().then(done));\n`,
    "a chain in parentheses": `${settledImport}export const save = (work: Promise<string>, done: () => void) => settled((work.then(done)));\n`,
    "a renamed import": `import { settled as waited } from "@babojubot/contracts";\nexport const save = (work: Promise<string>, done: () => void) => waited(work.then(done));\n`,
    "a namespace import": `import * as failure from "@babojubot/contracts";\nexport const save = (work: Promise<string>, done: () => void) => failure.settled(work.then(done));\n`,
    "a chain kept in a variable that only settled reads": `${settledImport}export const save = (work: Promise<string>, done: () => void) => {\n  const saving = work.then(done);\n  return settled(saving);\n};\n`,
    "a chain inside Promise.all": `${settledImport}export const save = (work: Promise<string>, done: () => void) => settled(Promise.all([work.then(done)]));\n`,
    "an async function called at once": `${settledImport}export const save = (work: Promise<string>, done: () => void) =>\n  settled(\n    (async () => {\n      await work;\n      done();\n    })()\n  );\n`,
    "a chain in one branch of a condition": `${settledImport}export const save = (work: Promise<string>, done: () => void, ready: boolean) => settled(ready ? work.then(done) : work);\n`,
    "a chain kept in a let that only settled reads": `${settledImport}export const save = (work: Promise<string>, done: () => void) => {\n  let saving = work.then(done);\n  return settled(saving);\n};\n`,
    "a chain passed through another call": `${settledImport}export const save = (work: Promise<string>, done: () => void) => settled(Promise.resolve(work.then(done)));\n`,
    "a chain in a function mapped over the works": `${settledImport}export const save = (works: Promise<string>[], done: () => void) => settled(Promise.all(works.map((work) => work.then(done))));\n`,
    "an async function mapped over the works": `${settledImport}export const save = (works: Promise<string>[], done: () => void) =>\n  settled(\n    Promise.all(\n      works.map(async (work) => {\n        await work;\n        done();\n      })\n    )\n  );\n`,
  };
  for (const place of [...productPlaces, "apps/web/src/chat.tsx"])
    for (const [shape, code] of Object.entries(chained))
      await reportedAs(
        code,
        place,
        chainedSettledRule,
        [diagnostic("product/no-chained-settled", "chained")],
        `${place}: ${shape}`
      );
  const kept = [
    `${settledImport}export const wait = (work: Promise<string>) => settled(work);\n`,
    // settled 뒤에 이은 일의 실패는 버려지지 않고 돌려준 promise로 간다.
    `${settledImport}export const after = (work: Promise<string>, next: () => Promise<void>) => settled(work).then(next);\n`,
    `${settledImport}export const all = (works: Promise<string>[]) => settled(Promise.all(works));\n`,
    // 담은 변수를 다른 곳이 기다려 실패를 받으면 settled는 순서만 지킨다(apps/server/src/readiness.ts의 모양).
    `${settledImport}export async function save(work: Promise<string>, done: () => void, report: (error: unknown) => void) {\n  const saving = work.then(done);\n  void settled(saving);\n  try {\n    await saving;\n  } catch (error) {\n    report(error);\n  }\n}\n`,
    // `await`로 이미 끝난 값을 담은 변수: 그 안의 잇기 실패는 바깥 함수로 간다.
    `${settledImport}export async function save(load: () => Promise<string>, store: (value: string | void) => Promise<void>, report: (error: unknown) => void) {\n  const value = await load().catch(report);\n  await settled(store(value));\n}\n`,
    `${settledImport}export async function save(list: string[], load: (name: string) => Promise<string>, store: (items: string[]) => Promise<void>) {\n  const items = await Promise.all(list.map(async (name) => (await load(name)).trim()));\n  await settled(store(items));\n}\n`,
    `const settled = (work: Promise<unknown>) => work;\nexport const save = (work: Promise<string>, done: () => void) => settled(work.then(done));\n`,
    `${settledImport}void settled;\nexport const save = (settled: (work: Promise<unknown>) => void, work: Promise<string>, done: () => void) => settled(work.then(done));\n`,
  ];
  for (const place of productPlaces)
    for (const code of kept)
      assert.deepEqual(
        await lint(code, place, chainedSettledRule),
        [],
        `${place}: ${code}`
      );
});

// 한계: 이름으로 부른 async 함수 안은 모양으로 볼 수 없다. docs/agents/CODING_STANDARDS.md의 지침과 리뷰가 본다.
test("the settled rule does not see a chain inside a function called by name", async () => {
  for (const place of productPlaces)
    assert.deepEqual(
      await lint(
        `${settledImport}const run = async (work: Promise<string>) => (await work).trim();\nexport const save = (work: Promise<string>) => settled(run(work));\n`,
        place,
        chainedSettledRule
      ),
      [],
      place
    );
});

const unreadableRule = ["product/no-io-in-unreadable"];
const unreadableImport = `import { orIfUnreadable } from "@babojubot/contracts";\n`;

const unreadableIo = {
  "a file read": `import { readFileSync } from "node:fs";\n${unreadableImport}export const read = (file) => orIfUnreadable(() => JSON.parse(readFileSync(file, "utf8")), undefined);\n`,
  "a file read on the module": `import fs from "node:fs";\n${unreadableImport}export const read = (file) => orIfUnreadable(() => fs.readFileSync(file, "utf8").split(" ")[19], undefined);\n`,
  "a nested sync call": `import fs from "node:fs";\n${unreadableImport}export const same = (a, b) => orIfUnreadable(() => fs.realpathSync.native(a) === b, false);\n`,
  "a file status": `import { statSync } from "node:fs";\n${unreadableImport}export const big = (file) => orIfUnreadable(() => statSync(file).size > 10, false);\n`,
  "a command": `import { execFileSync } from "node:child_process";\n${unreadableImport}export const start = (pid) => orIfUnreadable(() => execFileSync("ps", ["-p", String(pid)], { timeout: 1000 }), undefined);\n`,
  "a spawned command": `import { spawnSync } from "node:child_process";\n${unreadableImport}export const start = () => orIfUnreadable(() => spawnSync("ps", [], { timeout: 1000 }).stdout, undefined);\n`,
  "a child_process exec": `import { exec } from "node:child_process";\n${unreadableImport}export const run = () => orIfUnreadable(() => exec("ps"), undefined);\n`,
  "a database opened": `import { DatabaseSync } from "node:sqlite";\n${unreadableImport}export const open = (file) => orIfUnreadable(() => new DatabaseSync(file), undefined);\n`,
  "a connection": `${unreadableImport}export const check = (client) => orIfUnreadable(() => client.connect(), false);\n`,
  "a request": `${unreadableImport}export const check = (connection) => orIfUnreadable(() => connection.request("thread/read", {}), false);\n`,
  "a fetch": `${unreadableImport}export const check = (url) => orIfUnreadable(() => fetch(url), undefined);\n`,
  "a name lookup": `import { lookup } from "node:dns/promises";\n${unreadableImport}export const check = (host) => orIfUnreadable(() => lookup(host), undefined);\n`,
  "a response body": `${unreadableImport}export const body = (res) => orIfUnreadable(() => res.json(), undefined);\n`,
  "a file write": `import { writeFileSync } from "node:fs";\n${unreadableImport}export const save = (file) => orIfUnreadable(() => writeFileSync(file, "x"), undefined);\n`,
  "an async callback": `${unreadableImport}export const check = (work) => orIfUnreadable(async () => work, false);\n`,
  "an await": `import { readFile } from "node:fs/promises";\n${unreadableImport}export const read = async (file) => orIfUnreadable(async () => JSON.parse(await readFile(file, "utf8")), undefined);\n`,
  "a renamed import": `import { readFileSync } from "node:fs";\nimport { orIfUnreadable as parsed } from "@babojubot/contracts";\nexport const read = (file) => parsed(() => readFileSync(file, "utf8"), undefined);\n`,
  "a namespace import": `import { readFileSync } from "node:fs";\nimport * as failure from "@babojubot/contracts";\nexport const read = (file) => failure.orIfUnreadable(() => readFileSync(file, "utf8"), undefined);\n`,
  "a callback passed by name": `${unreadableImport}const parse = () => JSON.parse("1");\nexport const read = () => orIfUnreadable(parse, undefined);\n`,
  "a const alias": `import { readFileSync } from "node:fs";\n${unreadableImport}const parsed = orIfUnreadable;\nexport const read = (file) => parsed(() => readFileSync(file, "utf8"), undefined);\n`,
  "a name taken from a dynamic import": `import { readFileSync } from "node:fs";\nconst { orIfUnreadable: parsed } = await import("@babojubot/contracts");\nexport const read = (file) => parsed(() => readFileSync(file, "utf8"), undefined);\n`,
};

const io = diagnostic("product/no-io-in-unreadable", "io");
const asyncRead = diagnostic("product/no-io-in-unreadable", "async");
const unreadableReports = {
  "a file read": [io],
  "a file read on the module": [io],
  "a nested sync call": [io],
  "a file status": [io],
  "a command": [io],
  "a spawned command": [io],
  "a child_process exec": [io],
  "a database opened": [io],
  "a connection": [io],
  "a request": [io],
  "a fetch": [io],
  "a name lookup": [io],
  "a response body": [io],
  "a file write": [io],
  "an async callback": [asyncRead],
  "an await": [asyncRead, asyncRead, io],
  "a renamed import": [io],
  "a namespace import": [io],
  "a callback passed by name": [
    diagnostic("product/no-io-in-unreadable", "named"),
  ],
  "a const alias": [io],
  "a name taken from a dynamic import": [io],
};

/** 이미 손에 든 값의 동기 해석·확인 한 단계. 정규식의 exec는 명령이 아니다. */
const unreadableKept = [
  `import { readFileSync } from "node:fs";\n${unreadableImport}void orIfUnreadable;\nexport const read = (orIfUnreadable, file) => orIfUnreadable(() => readFileSync(file, "utf8"), undefined);\n`,
  `import { readFileSync } from "node:fs";\nconst tools = { orIfUnreadable: (read) => read() };\nexport const read = (file) => tools.orIfUnreadable(() => readFileSync(file, "utf8"));\n`,
  `${unreadableImport}export const read = (text) => orIfUnreadable(() => JSON.parse(text), undefined);\n`,
  `${unreadableImport}export const host = (origin) => orIfUnreadable(() => new URL(origin).host, false);\n`,
  `${unreadableImport}export const decode = (bytes) => orIfUnreadable(() => new TextDecoder("utf-8", { fatal: true }).decode(bytes), undefined);\n`,
  `${unreadableImport}export const claims = (token) => orIfUnreadable(() => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")), undefined);\n`,
  `${unreadableImport}export const uid = (status) => orIfUnreadable(() => Number(/^Uid:\\s+(\\d+)/m.exec(status)[1]), undefined);\n`,
  `${unreadableImport}export const valid = (schema, text) => orIfUnreadable(() => schema.safeParse(JSON.parse(text)), undefined);\n`,
  `import { readFileSync } from "node:fs";\nimport { hasErrorCode, orIfMissing, orIfProbeFailed, orIfUnreadable } from "@babojubot/contracts";\nexport const read = (file, report) => {\n  const text = orIfMissing(() => readFileSync(file, "utf8"), hasErrorCode("ENOENT"), undefined);\n  const start = orIfProbeFailed(() => readFileSync("/proc/1/stat", "utf8"), undefined, report);\n  return [text === undefined ? undefined : orIfUnreadable(() => JSON.parse(text), undefined), start];\n};\n`,
];

test("orIfUnreadable callbacks do no I/O in product code", async () => {
  for (const place of productPlaces)
    for (const [shape, code] of Object.entries(unreadableIo))
      assert.deepEqual(
        await idsOf(code, place, unreadableRule),
        unreadableReports[shape],
        `${place}: ${shape}`
      );
  for (const place of productPlaces)
    for (const code of unreadableKept)
      assert.deepEqual(
        await lint(code, place, unreadableRule),
        [],
        `${place}: ${code}`
      );
});

test("orIfUnreadable is told by the file it comes from, not by how the path is spelled", async () => {
  const body = `export const read = (file) => orIfUnreadable(() => readFileSync(file, "utf8"), undefined);\n`;
  const read = `import { readFileSync } from "node:fs";\n`;
  const reported = [
    ["apps/server/src/app.ts", "../../../packages/contracts/src/failure.ts"],
    ["packages/core/src/harness.ts", "../../contracts/src/failure.ts"],
    ["packages/contracts/src/index.ts", "./failure.ts"],
    ["packages/contracts/src/index.ts", "./failure"],
    ["packages/core/src/harness.ts", "@babojubot/contracts/failure"],
  ];
  for (const [place, source] of reported)
    assert.deepEqual(
      await idsOf(
        `${read}import { orIfUnreadable } from "${source}";\n${body}`,
        place,
        unreadableRule
      ),
      [io],
      `${place}: ${source}`
    );
  const kept = [
    ["apps/server/src/app.ts", "./failure.ts"],
    ["packages/core/src/harness.ts", "./failure"],
    ["packages/runtime/src/providers/claude.ts", "../failure.ts"],
  ];
  for (const [place, source] of kept)
    assert.deepEqual(
      await lint(
        `${read}import { orIfUnreadable } from "${source}";\n${body}`,
        place,
        unreadableRule
      ),
      [],
      `${place}: ${source}`
    );
});

test("product and test code do not drop the error an error listener or an error-first callback receives", async () => {
  const dropped = {
    "an error listener without a parameter": `export const watch = (socket) => socket.on("error", () => socket.destroy());\n`,
    "an empty once error listener": `export const watch = (socket) => socket.once("error", () => {});\n`,
    "an error listener that names the error and does not use it": `export const watch = (socket) => socket.on("error", (error) => {\n  socket.destroy();\n});\n`,
    "an underscored error listener": `export const watch = (socket) => socket.addListener("error", (_error) => socket.destroy());\n`,
    "a prepended error listener": `export const watch = (socket) => socket.prependListener("error", function () {\n  socket.destroy();\n});\n`,
    "an execFile callback without a parameter": `import { execFile } from "node:child_process";\nexport const stop = (pid) => execFile("taskkill", ["/PID", String(pid)], { timeout: 1000 }, () => {});\n`,
    "an execFile callback that ignores the error": `import { execFile } from "node:child_process";\nexport const ask = (resolve) => execFile("ps", [], { timeout: 1000 }, (error, stdout) => resolve(stdout));\n`,
    "a server close callback without a parameter": `export const stop = (server) => new Promise((resolve) => server.close(() => resolve()));\n`,
    "a pipeline callback without a parameter": `import { pipeline } from "node:stream";\nexport const copy = (from, to, done) => pipeline(from, to, () => done());\n`,
    "an error listener that throws another error without the cause": `export const watch = (socket) => socket.on("error", () => {\n  throw new Error("socket failed");\n});\n`,
    "a stream end callback without a parameter": `export const finish = (log, code) => log.end(() => process.exit(code));\n`,
  };
  const droppedAs = {
    "an error listener without a parameter": "unnamed",
    "an empty once error listener": "unnamed",
    "an error listener that names the error and does not use it": "unused",
    "an underscored error listener": "underscore",
    "a prepended error listener": "unnamed",
    "an execFile callback without a parameter": "unnamed",
    "an execFile callback that ignores the error": "unused",
    "a server close callback without a parameter": "unnamed",
    "a pipeline callback without a parameter": "unnamed",
    "an error listener that throws another error without the cause": "unnamed",
    "a stream end callback without a parameter": "unnamed",
  };
  for (const place of [...productPlaces, ...testPlaces])
    for (const [shape, code] of Object.entries(dropped))
      assert.deepEqual(
        await idsOf(code, place, ignoredErrorRule),
        [diagnostic("product/no-ignored-error", droppedAs[shape])],
        `${place}: ${shape}`
      );
  const kept = [
    `import { failureCode, isDisconnect } from "@babojubot/contracts";\nexport const watch = (socket) =>\n  socket.on("error", (error) => {\n    if (!isDisconnect(error)) console.warn(\`socket failed (\${failureCode(error)})\`);\n    socket.destroy();\n  });\n`,
    `export const listen = (server, reject) => server.once("error", reject);\n`,
    `export const stop = (server) => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));\n`,
    `import { execFile } from "node:child_process";\nexport const ask = (resolve, reject) => execFile("ps", [], { timeout: 1000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));\n`,
    // 오류가 아닌 이벤트, 오류를 넘기지 않는 콜백은 보지 않는다.
    `export const watch = (socket, done) => socket.on("close", () => done());\n`,
    `export const start = (server, ready) => server.listen(0, "127.0.0.1", () => ready());\n`,
    `export const close = (db) => db.close();\n`,
  ];
  for (const place of [...productPlaces, ...testPlaces])
    for (const code of kept)
      assert.deepEqual(
        await lint(code, place, ignoredErrorRule),
        [],
        `${place}: ${code}`
      );
});

const exitRule = ["product/no-silent-exit-status"];

test("product code does not fold a non-zero exit of an outside command into an empty result", async () => {
  const folded = {
    "an empty string on failure": `import { spawnSync } from "node:child_process";\nexport const start = (pid) => {\n  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { timeout: 1000, encoding: "utf8" });\n  return result.status === 0 ? result.stdout.trim() : "";\n};\n`,
    "undefined on failure": `export const text = (result) => (result.status !== 0 ? undefined : result.stdout);\n`,
    "an early return on failure": `export const list = (listed) => {\n  if (listed.code !== 0) return;\n  return listed.stdout.split("\\n");\n};\n`,
    "an empty list on failure": `export const list = (listed) => {\n  if (listed.code !== 0) {\n    return [];\n  }\n  return listed.stdout.split("\\n");\n};\n`,
    "false in the else branch": `export const running = (result) => {\n  if (result.status === 0) return true;\n  else return false;\n};\n`,
  };
  for (const place of productPlaces)
    for (const [shape, code] of Object.entries(folded))
      await reportedAs(
        code,
        place,
        exitRule,
        [diagnostic("product/no-silent-exit-status", "folded")],
        `${place}: ${shape}`
      );
  const kept = [
    `export const pids = (result) => {\n  if (result.status === 1) return [];\n  if (result.status !== 0) throw new Error(\`pgrep failed (exit \${result.status}): \${result.stderr}\`);\n  return result.stdout.split("\\n");\n};\n`,
    `const gone = (result) => result.status === 1 && !result.stdout && !result.stderr;\nexport const field = (result) => {\n  if (gone(result)) return undefined;\n  if (result.status !== 0) throw new Error(\`ps failed (exit \${result.status})\`);\n  return result.stdout.trim();\n};\n`,
    `export const problem = (code, output) => (code === 0 ? undefined : \`compiler ended with code \${code}: \${output}\`);\n`,
    `export const text = (result) => (result.status === 0 ? result.stdout : \`unknown (\${result.stderr})\`);\n`,
    // HTTP 상태처럼 0과 견주지 않는 비교는 보지 않는다.
    `export const body = (res) => {\n  if (res.status !== 200) throw new Error(\`the request failed (HTTP \${res.status})\`);\n  return res.body;\n};\n`,
  ];
  for (const place of productPlaces)
    for (const code of kept)
      assert.deepEqual(
        await lint(code, place, exitRule),
        [],
        `${place}: ${code}`
      );
});

const importRule = ["product/no-undeclared-import"];

test("product code imports only the packages its package.json declares, as runtime dependencies", async () => {
  // packages/runtime: zod는 dependencies, vitest는 devDependencies, left-pad는 선언되지 않았다.
  const place = "packages/runtime/src/providers/claude.ts";
  /** @type {Record<string, [code: string, messageId: string]>} */
  const reported = {
    "a dev-only package": [
      `import { expect } from "vitest";\nexport const check = () => expect(1).toBe(1);\n`,
      "devOnly",
    ],
    "a dev-only package re-exported": [
      `export { expect } from "vitest";\n`,
      "devOnly",
    ],
    "an undeclared package": [
      `import pad from "left-pad";\nexport const padded = pad("1", 3);\n`,
      "undeclared",
    ],
    "an undeclared package by a deep path": [
      `import { pad } from "left-pad/lib/pad.js";\nexport const padded = pad("1", 3);\n`,
      "undeclared",
    ],
    "an undeclared scoped package": [
      `export * from "@scope/missing";\n`,
      "undeclared",
    ],
    "an undeclared dynamic import": [
      `export const load = () => import("left-pad");\n`,
      "undeclared",
    ],
    "an undeclared package taken by require": [
      `export const pad = require("left-pad");\n`,
      "undeclared",
    ],
    "a dev-only package resolved": [
      `export const where = require.resolve("vitest");\n`,
      "devOnly",
    ],
  };
  for (const [shape, [code, messageId]] of Object.entries(reported))
    await reportedAs(
      code,
      place,
      importRule,
      [diagnostic("product/no-undeclared-import", messageId)],
      shape
    );
  const kept = [
    `import { z } from "zod";\nexport const schema = z.string();\n`,
    // 타입만 가져오면 실행에 남지 않는다.
    `import type { Mock } from "vitest";\nexport type M = Mock;\n`,
    `import { type Mock } from "vitest";\nexport type M = Mock;\n`,
    `import { readFileSync } from "node:fs";\nimport path from "path";\nimport { record } from "./record.ts";\nexport const read = (p: string) => record(readFileSync(path.join(p), "utf8"));\n`,
    `export { removeFolder } from "@babojubot/process/remove-folder";\n`,
    `import { failureCode } from "@babojubot/contracts";\nexport const code = failureCode;\n`,
  ];
  for (const code of kept)
    assert.deepEqual(await lint(code, place, importRule), [], code);
  for (const testPlace of testPlaces) {
    assert.deepEqual(
      await lint(
        `import { expect } from "vitest";\nexport const check = () => expect(1).toBe(1);\n`,
        testPlace,
        importRule
      ),
      [],
      testPlace
    );
    await reportedAs(
      `import pad from "left-pad";\nexport const padded = pad("1", 3);\n`,
      testPlace,
      importRule,
      [diagnostic("product/no-undeclared-import", "undeclared")],
      testPlace
    );
  }
});
const reopenRule = ["product/no-check-then-reopen"];

// 확인·사용 목록은 선례 CodeQL js/file-system-race와 같은 모양이다.
test("product code does not reopen by name a path it has just checked by name", async () => {
  const reopened = {
    "lstat then readFile": `import { lstat, readFile } from "node:fs/promises";\nexport async function read(file: string) {\n  const info = await lstat(file);\n  if (!info.isFile()) return undefined;\n  return readFile(file, "utf8");\n}\n`,
    "statSync then writeFileSync in a branch": `import { statSync, writeFileSync } from "node:fs";\nexport function write(file: string) {\n  if (statSync(file).isFile()) writeFileSync(file, "x");\n}\n`,
    "existsSync then writeFileSync": `import { existsSync, writeFileSync } from "node:fs";\nexport function create(file: string) {\n  if (!existsSync(file)) writeFileSync(file, "x");\n}\n`,
    "open inside the access callback": `import { access, open } from "node:fs";\nexport function append(file: string) {\n  access(file, () => {\n    open(file, "a", () => {});\n  });\n}\n`,
    "fs.promises from the default import": `import fs from "node:fs";\nexport async function read(file: string) {\n  await fs.promises.stat(file);\n  return fs.promises.open(file, "r");\n}\n`,
    "the same joined path": `import path from "node:path";\nimport { lstatSync, readFileSync } from "node:fs";\nexport function read(dir: string) {\n  if (!lstatSync(path.join(dir, "mark.json")).isFile()) return undefined;\n  return readFileSync(path.join(dir, "mark.json"), "utf8");\n}\n`,
    "a stream after a check": `import { createWriteStream, statSync } from "node:fs";\nexport function log(file: string) {\n  if (statSync(file).size > 1000) return undefined;\n  return createWriteStream(file, { flags: "a" });\n}\n`,
  };
  for (const place of productPlaces)
    for (const [shape, code] of Object.entries(reopened))
      await reportedAs(
        code,
        place,
        reopenRule,
        [diagnostic("product/no-check-then-reopen", "reopen")],
        `${place}: ${shape}`
      );
  const kept = {
    "one opened handle": `import { constants } from "node:fs";\nimport { open } from "node:fs/promises";\nexport async function read(file: string) {\n  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));\n  try {\n    if (!(await handle.stat()).isFile()) return undefined;\n    return await handle.readFile("utf8");\n  } finally {\n    await handle.close();\n  }\n}\n`,
    // 연 뒤에 경로가 연 파일을 가리키는지 보는 것은 확인한 뒤 다시 여는 것이 아니다.
    "a check after the open": `import { lstat, open } from "node:fs/promises";\nexport async function read(file: string) {\n  const handle = await open(file, "r");\n  const entry = await lstat(file);\n  return { handle, entry };\n}\n`,
    // 있는지 본 뒤 읽기는 그 사이 사라지면 읽기가 실패할 뿐이다(CodeQL과 같다).
    "a read after an existence check": `import { existsSync, readFileSync } from "node:fs";\nexport const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);\n`,
    "another path": `import { lstat, readFile } from "node:fs/promises";\nexport async function read(file: string, other: string) {\n  await lstat(file);\n  return readFile(other, "utf8");\n}\n`,
    // 다시 대입한 변수는 같은 경로인지 모른다.
    "a reassigned name": `import { lstat, readFile } from "node:fs/promises";\nexport async function read(file: string, other: string) {\n  await lstat(file);\n  file = other;\n  return readFile(file, "utf8");\n}\n`,
    "a check in another function": `import { lstat, readFile } from "node:fs/promises";\nexport const look = (file: string) => lstat(file);\nexport const read = (file: string) => readFile(file, "utf8");\n`,
    // 지우기·이름 바꾸기는 이름 자체에 하는 일이라 링크를 따라가 다른 대상의 내용을 쓰지 않는다(CodeQL도 보지 않는다).
    "a removal after a check": `import { lstat, rm } from "node:fs/promises";\nexport async function clear(file: string) {\n  if ((await lstat(file)).isDirectory()) await rm(file, { recursive: true });\n}\n`,
    "same-named local functions": `const lstat = async (file: string) => file;\nconst readFile = async (file: string) => file;\nexport async function read(file: string) {\n  await lstat(file);\n  return readFile(file);\n}\n`,
  };
  for (const place of productPlaces)
    for (const [shape, code] of Object.entries(kept))
      assert.deepEqual(
        await lint(code, place, reopenRule),
        [],
        `${place}: ${shape}`
      );
  for (const place of testPlaces)
    assert.deepEqual(
      await lint(reopened["lstat then readFile"], place, reopenRule),
      [],
      place
    );
});
const notRunningRule = ["product/no-server-not-running"];

// ERR_SERVER_NOT_RUNNING을 "닫을 것 없음"으로 받으면, 듣기 시도가 끝나기 전에 부른 닫기가 취소한 듣기를 닫힘으로 접는다.
test("product code does not take ERR_SERVER_NOT_RUNNING as a closed server", async () => {
  const folded = {
    "a code comparison": `export const nothing = (error: { code?: string }) => error.code === "ERR_SERVER_NOT_RUNNING";\n`,
    "a template": "export const code = `ERR_SERVER_NOT_RUNNING`;\n",
    "a code check helper": `import { hasErrorCode } from "@babojubot/contracts";\nexport const nothing = hasErrorCode("ERR_SERVER_NOT_RUNNING");\n`,
  };
  for (const place of productPlaces)
    for (const [shape, code] of Object.entries(folded))
      await reportedAs(
        code,
        place,
        notRunningRule,
        [diagnostic("product/no-server-not-running", "folded")],
        `${place}: ${shape}`
      );
  const kept = {
    "another code": `export const busy = (error: { code?: string }) => error.code === "EADDRINUSE";\n`,
    "the shared listen attempt": `import net from "node:net";\nimport { listenAttempt } from "@babojubot/process";\nexport const listen = (server: net.Server) => listenAttempt(server, () => server.listen(0, "127.0.0.1"));\n`,
  };
  for (const place of productPlaces)
    for (const [shape, code] of Object.entries(kept))
      assert.deepEqual(
        await lint(code, place, notRunningRule),
        [],
        `${place}: ${shape}`
      );
  for (const place of testPlaces)
    assert.deepEqual(
      await lint(folded["a code comparison"], place, notRunningRule),
      [],
      place
    );
});
const ownOpenRule = ["product/no-own-untrusted-open"];

test("product code outside @babojubot/files does not write its own open of a place others can change", async () => {
  const own = {
    "an O_NOFOLLOW open": [
      `import { constants } from "node:fs";\nimport { open } from "node:fs/promises";\nexport const read = (file: string) => open(file, constants.O_RDONLY | constants.O_NOFOLLOW);\n`,
      1,
    ],
    "an O_NONBLOCK open through fs.constants": [
      `import fs from "node:fs";\nexport const read = (file: string) => fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);\n`,
      1,
    ],
    "a destructured flag": [
      `import { constants } from "node:fs";\nconst { O_NOFOLLOW } = constants;\nexport const flags = O_NOFOLLOW;\n`,
      1,
    ],
    "a computed flag name": [
      `import { constants } from "node:fs";\nexport const flags = constants["O_NONBLOCK"];\n`,
      1,
    ],
    "a dev and ino comparison": [
      `import type { Stats } from "node:fs";\nexport const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;\n`,
      2,
    ],
    "a destructured ino": [
      `import type { Stats } from "node:fs";\nexport const id = ({ dev, ino }: Stats) => \`\${dev}:\${ino}\`;\n`,
      1,
    ],
    "a flag in script text": [
      `export const script = \`\nconst fs = require("node:fs");\nfs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);\n\`;\n`,
      1,
    ],
    "an ino comparison in script text": [
      `export const script = "const same = (a, b) => a.dev === b.dev && a.ino === b.ino;";\n`,
      1,
    ],
  };
  // 읽은 자리마다 짚는다(dev·ino 대조는 양쪽 `ino` 두 곳).
  for (const place of productPlaces)
    for (const [shape, [code, count]] of Object.entries(own))
      await reportedAs(
        code,
        place,
        ownOpenRule,
        times(count, diagnostic("product/no-own-untrusted-open", "own")),
        `${place}: ${shape}`
      );
  const kept = {
    "the shared open": `import { openRegularFile } from "@babojubot/files";\nexport const read = (file: string) => openRegularFile(file);\n`,
    "other open flags": `import { constants } from "node:fs";\nimport { open } from "node:fs/promises";\nexport const write = (file: string) => open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);\n`,
    "a device alone": `import type { Stats } from "node:fs";\nexport const sameDevice = (a: Stats, b: Stats) => a.dev === b.dev;\n`,
    "a name that only contains the letters": `const casino = "inode O_NOFOLLOWING";\nexport const label = casino;\n`,
  };
  for (const place of productPlaces)
    for (const [shape, code] of Object.entries(kept))
      assert.deepEqual(
        await lint(code, place, ownOpenRule),
        [],
        `${place}: ${shape}`
      );
  for (const place of [
    "packages/files/src/regular-file.ts",
    "packages/files/src/regular-file.test.ts",
    ...testPlaces,
  ])
    for (const [shape, [code]] of Object.entries(own))
      assert.deepEqual(
        await lint(code, place, ownOpenRule),
        [],
        `${place}: ${shape}`
      );
});

const absentCallRule = ["product/no-absent-call-as-empty"];

test("product code does not fold an optional call's absent result into an empty value", async () => {
  const folded = {
    "an optional call": `export const ports = (hooks?: { ports(): number[] }) => hooks?.ports() ?? [];\n`,
    "an optional method": `export const ports = (hooks: { ports?: () => Record<string, number> }) => hooks.ports?.() ?? {};\n`,
    "an awaited optional call": `export const read = async (hooks?: { read(): Promise<string[]> }) => (await hooks?.read()) ?? [];\n`,
    "a call after an optional link": `export const list = (data?: { items: string[] }) => data?.items.filter((item) => item !== "") ?? [];\n`,
    "an asserted empty value": `export const ports = (hooks?: { ports(): number[] }) => hooks?.ports() ?? ([] as number[]);\n`,
    "an asserted call": `export const ports = (hooks?: { ports(): number[] }) => (hooks?.ports() as number[]) ?? [];\n`,
    "a non-null call": `export const ports = (hooks?: { ports(): number[] | undefined }) => hooks?.ports()! ?? [];\n`,
  };
  for (const place of productPlaces)
    for (const [shape, code] of Object.entries(folded))
      await reportedAs(
        code,
        place,
        absentCallRule,
        [diagnostic("product/no-absent-call-as-empty", "folded")],
        `${place}: ${shape}`
      );
  const kept = {
    "a plain call": `export const ports = (read: () => number[] | undefined) => read() ?? [];\n`,
    "an optional read": `export const items = (data?: { items: string[] }) => data?.items ?? [];\n`,
    "a default on the read value": `export const list = (data?: string[]) => (data ?? []).filter((item) => item !== "");\n`,
    "a non-empty default": `export const ports = (hooks?: { ports(): number[] }) => hooks?.ports() ?? [1];\n`,
    "a named default": `const fallback: number[] = [];\nexport const ports = (hooks?: { ports(): number[] }) => hooks?.ports() ?? fallback;\n`,
  };
  for (const place of productPlaces)
    for (const [shape, code] of Object.entries(kept))
      assert.deepEqual(
        await lint(code, place, absentCallRule),
        [],
        `${place}: ${shape}`
      );
});

const unionRules = ["product/no-folded-union-branch"];
const unionPlaces = [
  ...testPlaces,
  "apps/server/test/support.ts",
  "apps/web/e2e/home.spec.ts",
  "packages/db/src/approvals.ts",
  ".agents/scripts/worker-run.ts",
];
const unionHead = `type State = "ready" | "busy" | "failed";\ntype Result = { kind: "ok"; value: number } | { kind: "error"; error: Error } | { kind: "timeout" };\nenum Mode {\n  A,\n  B,\n  C,\n}\n`;

test("typed code does not send two or more unnamed members of a union of three or more to a branch that does work", async () => {
  const folded = {
    "a !== guard": `export const label = (state: State) => {\n  if (state !== "ready") return "not ready";\n  return "ready";\n};\n`,
    "a === conditional": `export const label = (state: State) => (state === "failed" ? "failed" : "fine");\n`,
    "a discriminant": `export const value = (r: Result) => (r.kind === "ok" ? r.value : 0);\n`,
    "an enum member": `export const first = (mode: Mode) => {\n  if (mode === Mode.A) return 1;\n  return 0;\n};\n`,
    "an optional union": `export const ready = (state?: State) => {\n  if (state === "ready") return 1;\n  return 0;\n};\n`,
    "a chain leaving two members together": `type Four = "a" | "b" | "c" | "d";\nexport const pick = (x: Four) => {\n  if (x === "a") return 1;\n  else return 2;\n};\n`,
    "a condition with another check": `export const go = (state: State, ok: boolean) => {\n  if (ok && state === "ready") return 1;\n  return 0;\n};\n`,
    // 같은 값을 읽어도 판정이 아니라 일이면 나머지 갈래가 그 일로 간다.
    "a step for the others that reads the value": `export const note = (state: State, log: string[]) => {\n  state !== "ready" && log.push(state);\n};\n`,
    "a value for the others that reads the value": `export const label = (state: State, name: (s: State) => string) => state === "ready" || name(state);\n`,
    // 그 값을 가진 객체의 다른 속성은 다른 값이다.
    // 다시 묻는 판정은 나머지 갈래에서 실제로 돌고, 갈래를 가르는 것이어야 한다(같은 값의 갈래 비교·타입 술어·`in`·값을 통째로 받는 호출).
    "a question the others never reach": `export const go = (r: Result, isFresh: (r: Result) => boolean, refetch: (r: Result) => number) => {\n  if (r.kind === "ok" && isFresh(r)) return r.value;\n  return refetch(r);\n};\n`,
    "a question that does not tell members apart": `export const go = (s: State, work: (s: State) => number) => {\n  if (s !== "ready" && typeof s === "string") return work(s);\n  return 0;\n};\n`,
    "a step after a length check": `export const note = (s: State, log: string[]) => {\n  s !== "ready" && s.length > 0 && log.push(s);\n};\n`,
    // 실패로 끝나는 블록도 그 앞에서 빠져나가며 일을 하면 접기다.
    "a failing block that returns work first": `export const go = (s: State, retry: boolean, work: (s: State) => number) => {\n  if (s !== "ready") {\n    if (retry) return work(s);\n    throw new Error(s);\n  }\n  return 1;\n};\n`,
    "a failing default that returns work first": `export const go = (s: State, retry: boolean, work: (s: State) => number) => {\n  switch (s) {\n    case "ready":\n      return 1;\n    default:\n      if (retry) return work(s);\n      throw new Error(s);\n  }\n};\n`,
    // 이름 붙인 갈래를 `[]`로 빼고 나머지를 `[r]`로 남기는 flatMap은 부정 filter와 같다.
    "a flatMap that keeps only the others": `export const others = (results: Result[]) => results.flatMap((r) => (r.kind === "ok" ? [] : [r]));\n`,
    "a flatMap that wraps the others": `export const wrap = (results: Result[]) => results.flatMap((r) => (r.kind === "ok" ? [] : [{ r }]));\n`,
    // `void`를 붙인 호출도 일을 한다. 없음은 값 없는 return·null·undefined뿐이다.
    "a guard that returns a voided call": `export const go = (state: State, work: () => void) => {\n  if (state !== "ready") return void work();\n  return 1;\n};\n`,
    // 표준 배열이 아닌 값의 flatMap은 무엇을 하는지 모른다.
    "a flatMap of something that is not an array": `declare const stream: { flatMap(pick: (r: Result) => Result[]): void };\nexport const kept = () => stream.flatMap((r) => (r.kind === "ok" ? [r, r] : [r]));\n`,
    // 다른 쪽이 같은 값을 다른 이름(const 별칭)·글자 키·선택적 접근으로 읽으면 그 값을 읽지 않음도, 같은 값을 다시 묻는 판정임도 증명할
    // 수 없어 짚는다. 같은 글자로 다시 물으면(`isReady(e.type)`) 다시 묻는 판정이다.
    "a pick or the same field through a const": `type Event = { type: State; payload: unknown };\ndeclare function isReady(s: State | undefined): boolean;\nexport const go = (e: Event) => {\n  const t = e.type;\n  return e.type === "busy" || isReady(t);\n};\n`,
    "a pick or the same field by a string key": `type Event = { type: State; payload: unknown };\ndeclare function isReady(s: State | undefined): boolean;\nexport const go = (e: Event) => e.type === "busy" || isReady(e["type"]);\n`,
    "a pick or the same field read optionally": `type Event = { type: State; payload: unknown };\ndeclare function isReady(s: State | undefined): boolean;\nexport const go = (e: Event | undefined) => e!.type === "busy" || isReady(e?.type);\n`,
    // 나머지 갈래가 가는 쪽이 일을 하면 접은 것이다: 한 갈래를 먼저 내보낸 뒤의 일, 부정한 판별값·술어, 부정한 비교의 값.
    "a guard for one member before the work": `export const run = (state: State, work: () => number) => {\n  if (state === "failed") return 0;\n  return work();\n};\n`,
    "a negated value": `export const notReady = (state: State) => state !== "ready";\n`,
    "a negated pick": `export const others = (states: State[]) => states.filter((s) => s !== "ready");\n`,
    "a negated const": `export const go = (state: State) => {\n  const ready = state === "ready";\n  if (!ready) return 0;\n  return 1;\n};\n`,
    // 같은 판정을 다른 모양으로 쓴 것.
    "a literal list includes": `export const go = (state: State) => {\n  if (!["ready"].includes(state)) return 0;\n  return 1;\n};\n`,
    "a Set of members": `const fine = new Set(["ready"]);\nexport const go = (state: State) => (fine.has(state) ? 1 : 0);\n`,
    "Object.is": `export const go = (state: State) => (Object.is(state, "ready") ? 1 : 0);\n`,
    "a negated type predicate": `const isOk = (r: Result): r is Extract<Result, { kind: "ok" }> => r.kind === "ok";\nexport const go = (r: Result) => {\n  if (!isOk(r)) return "failed";\n  return "ok";\n};\n`,
    // 반복의 몸은 조건이 참인 갈래가 하는 일이다. 부정한 조건이면 이름 없는 갈래가 모두 몸을 돌아(실패한 갈래도 기다린다) 접힌다.
    "a loop that runs for the unnamed members": `export const settle = async (next: () => Promise<State>) => {\n  let state = await next();\n  while (state !== "ready") state = await next();\n  return state;\n};\n`,
    // 단언으로 감싼 리터럴 목록도 같은 판정이다.
    "a list cast before includes": `const fine = ["ready"] as const;\nexport const go = (state: State) => ((fine as readonly State[]).includes(state) ? 1 : 0);\n`,
    // default가 이름 없는 둘 이상의 갈래를 받아 일을 한다.
    "a switch default that does work": `export const go = (state: State) => {\n  switch (state) {\n    case "ready":\n      return 1;\n    default:\n      return 0;\n  }\n};\n`,
  };
  for (const place of unionPlaces)
    for (const [shape, code] of Object.entries(folded))
      assert.deepEqual(
        await idsOf(unionHead + code, place, unionRules),
        [diagnostic("product/no-folded-union-branch", "folded")],
        `${place}: ${shape}`
      );
  const kept = {
    "a switch": `export const label = (state: State) => {\n  switch (state) {\n    case "ready":\n      return 1;\n    case "busy":\n      return 2;\n    case "failed":\n      return 3;\n  }\n};\n`,
    "an if chain that leaves one member": `export const label = (state: State) => {\n  if (state === "ready") return 1;\n  if (state === "busy") return 2;\n  return 3;\n};\n`,
    "an else-if chain that leaves one member": `export const label = (state: State) => {\n  if (state === "ready") return 1;\n  else if (state === "busy") return 2;\n  else return 3;\n};\n`,
    "a typeof guard": `export const text = (value: unknown) => typeof value === "string";\n`,
    "a two-member union": `export const on = (flag: "on" | "off") => flag === "on";\n`,
    "a nullish check": `export const missing = (state: State | undefined) => state === undefined;\n`,
    "an array pick": `export const failed = (states: State[]) => states.filter((s) => s === "failed").length + Number(states.some((s) => s === "busy"));\n`,
    "a type predicate": `export const isOk = (r: Result): r is Extract<Result, { kind: "ok" }> => r.kind === "ok";\n`,
    "two union values": `export const same = (a: State, b: State) => a === b;\n`,
    "an operating system": `import os from "node:os";\nexport const windows = process.platform === "win32";\nexport const linux = os.platform() === "linux";\nexport const mac = (platform: NodeJS.Platform) => platform === "darwin";\n`,
    // 앞 if가 좁힌 뒤의 운영체제 비교도 Node 자신의 타입이다.
    "an operating system after a narrowing if": `export const name = () => {\n  if (process.platform === "win32") return "windows";\n  if (process.platform === "linux") return "linux";\n  return "other";\n};\n`,
    // 값 하나뿐인 갈래만 센다. 객체 갈래는 그 안의 판별자로 가른다.
    "a union with one unit member": `type Parsed = "denied" | { a: 1 } | { b: 2 } | { c: 3 };\nexport const denied = (p: Parsed) => (p === "denied" ? 0 : 1);\n`,
    // 나머지 갈래가 가는 쪽이 아무것도 하지 않거나 건너뛰거나 실패하면 고른 것이다.
    "a question about one member": `export const busy = (state: State) => state === "busy";\n`,
    "a step only for one member": `export const note = (state: State, log: string[]) => {\n  if (state === "failed") log.push("failed");\n  return log;\n};\n`,
    "a guard that skips the others": `export const note = (state: State, log: string[]) => {\n  if (state !== "ready") return;\n  log.push("ready");\n};\n`,
    "a guard that fails for the others": `export const ready = (state: State) => {\n  if (state !== "ready") throw new Error(state);\n  return 1;\n};\n`,
    // 이름 붙인 갈래에서 도는 반복은 그 갈래를 고른 것이다. 나머지 갈래는 반복 뒤 코드가 다룬다.
    "a loop for one member": `export const settle = async (next: () => Promise<State>) => {\n  let state = await next();\n  while (state === "busy") state = await next();\n  return state;\n};\n`,
    // 없음을 돌려주는 것은 문 자리에서도 없음이다.
    "a guard that returns nothing": `export const ready = (state: State) => {\n  if (state !== "ready") return null;\n  return 1;\n};\nexport const busy = (state: State) => {\n  if (state !== "busy") return undefined;\n  return 2;\n};\n`,
    "a switch default that returns nothing": `export const go = (state: State) => {\n  switch (state) {\n    case "ready":\n      return 1;\n    default:\n      return null;\n  }\n};\n`,
    // 좁힌 값(또는 그 값을 가진 객체)을 바꾸지 않고 돌려주면 그 갈래를 넘긴 것이다. 받는 쪽의 타입 검사가 그 갈래들을 본다.
    "a guard that hands the narrowed value on": `export const value = (r: Result) => {\n  if (r.kind !== "ok") return r;\n  return r.value;\n};\nexport const state = (s: State) => (s === "ready" ? 1 : s);\n`,
    // 끝나지 않는(never) 호출은 실패다.
    "a call that never returns": `declare function fail(message: string): never;\nexport const go = (state: State) => {\n  if (state !== "ready") fail(state);\n  return 1;\n};\n`,
    // const에 담은 typeof도 언어가 정한 집합이다.
    "a typeof kept in a const": `export const text = (value: unknown) => {\n  const kind = typeof value;\n  return kind === "string" ? 1 : 0;\n};\n`,
    // Node 실행 환경이 선언한 집합(신호 등)은 "이것 대 나머지"가 뜻이다.
    "a signal": `export const term = (signal: NodeJS.Signals) => (signal === "SIGTERM" ? 1 : 0);\n`,
    "a switch default that skips": `export const note = (state: State, log: string[]) => {\n  switch (state) {\n    case "failed":\n      log.push("failed");\n      break;\n    default:\n      break;\n  }\n};\n`,
    "a switch default that fails": `export const go = (state: State) => {\n  switch (state) {\n    case "ready":\n      return 1;\n    default:\n      throw new Error(state);\n  }\n};\n`,
    "nothing for the others": `export const reason = (state: State) => (state === "failed" ? "실패" : undefined);\n`,
    "an or of members in a pick": `export const fine = (states: State[]) => states.filter((s) => s === "ready" || s === "busy");\n`,
    "a flatMap pick": `export const values = (results: Result[]) => results.flatMap((r) => (r.kind === "ok" ? [r.value] : []));\n`,
    "a pick passed to any call": `export const until = (wait: (match: (s: State) => boolean) => void) => wait((s) => s === "ready");\n`,
    "a conditional chain that leaves one member": `export const label = (state: State) => (state === "ready" ? 1 : state === "busy" ? 2 : 3);\n`,
    // 실패로 끝나는 블록은 알린 뒤에 던져도 실패다.
    "a guard that reports, then fails": `declare function fail(message: string): never;\nexport const ready = (state: State) => {\n  if (state !== "ready") {\n    console.error(state);\n    throw new Error(state);\n  }\n  return 1;\n};\nexport const busy = (state: State) => {\n  if (state !== "busy") {\n    console.error(state);\n    fail(state);\n  }\n  return 2;\n};\n`,
    // `||`·`&&`의 다른 쪽이 같은 값(또는 그 값을 가진 객체)을 다시 보면 나머지 갈래는 그 판정이 가른다.
    "a pick that looks at the others again": `export const picked = (states: State[], ok: boolean) => states.filter((s) => s === "ready" || (s === "busy" && ok));\nexport const named = (states: State[]) => states.filter((s) => s.startsWith("re") || s === "busy");\nexport const owned = (results: Result[]) => results.filter((r) => r.kind === "ok" || "error" in r);\n`,
    // 조건식의 나머지 쪽이 같은 값을 다시 묻는 판정이거나, flatMap 술어가 그 값을 그대로 `[x]`로 남기면 그 갈래들을 가르거나 넘긴 것이다.
    "a conditional that asks the others again": `export const match = (state: State, ok: boolean) => (state === "ready" ? ok : state === "busy" && !ok);\n`,
    "a flatMap that keeps the others": `export const expand = (results: Result[]) => results.flatMap((r) => (r.kind === "ok" ? [r, r] : [r]));\n`,
    "a step joined with && for one member": `export const note = (state: State, log: string[]) => {\n  state === "failed" && log.push("failed");\n};\n`,
    // 가르는 값을 읽지 않는 조건(그 값을 가진 객체의 다른 속성 포함)과의 `||`는 고른 갈래와 그 조건으로 고른 것의 합이다. 그 조건만으로
    // 고르는 것은 갈래를 접지 않으므로, 합도 접지 않는다.
    "a pick or another field of the object": `export const go = (results: Array<Result & { retry: boolean }>) => results.filter((r) => r.kind === "ok" || r.retry);\n`,
    "a pick or another check": `export const go = (states: State[], ok: boolean) => states.filter((s) => s === "ready" || ok);\n`,
    "a pick or a look at another field": `type Event = { type: State; payload: unknown };\nexport const effects = (events: Event[]) => events.filter((e) => e.type === "busy" || JSON.stringify(e.payload).includes("record"));\n`,
  };
  for (const place of unionPlaces)
    for (const [shape, code] of Object.entries(kept))
      assert.deepEqual(
        await idsOf(unionHead + code, place, unionRules),
        [],
        `${place}: ${shape}`
      );
  // JS도 JSDoc 타입으로 갈래를 안다.
  assert.deepEqual(
    await idsOf(
      `/** @param {"a" | "b" | "c"} s */\nexport const first = (s) => (s === "a" ? 1 : 0);\n`,
      "scripts/ci-test-gate.test.mjs",
      unionRules
    ),
    [diagnostic("product/no-folded-union-branch", "folded")]
  );
});

test("a switch over a union in tests and scripts handles every member", async () => {
  const missing = `type State = "ready" | "busy" | "failed";\nexport const label = (state: State) => {\n  switch (state) {\n    case "ready":\n      return 1;\n    case "busy":\n      return 2;\n  }\n  return 0;\n};\n`;
  for (const place of [
    "apps/server/test/support.ts",
    "packages/db/src/client.test.ts",
    "scripts/javascript-files.ts",
  ])
    assert.deepEqual(
      await idsOf(missing, place, [
        "@typescript-eslint/switch-exhaustiveness-check",
      ]),
      [
        diagnostic(
          "@typescript-eslint/switch-exhaustiveness-check",
          "switchIsNotExhaustive"
        ),
      ],
      place
    );
});

const bareErrorRules = ["product/no-bare-error"];
const bareError = diagnostic("product/no-bare-error", "bare");

test("product code and tools make no built-in error themselves, whatever name they reach it by", async () => {
  const wrong = [];
  const check = async (code, place, expected, what) => {
    const found = await idsOf(code, place, bareErrorRules);
    if (!isDeepStrictEqual(found, expected))
      wrong.push(`${place}: ${what} (${JSON.stringify(found)})`);
  };
  for (const name of [
    "Error",
    "TypeError",
    "RangeError",
    "SyntaxError",
    "ReferenceError",
    "URIError",
    "EvalError",
    "DOMException",
  ])
    for (const use of [
      (made) => `throw new ${made}("x");\n`,
      (made) => `throw ${made}("x");\n`,
      (made) => `Object.assign(new ${made}("x"), { code: "X" });\n`,
    ])
      for (const { shape, code, same } of accessShapes({
        value: { global: name, path: [] },
        use,
      }))
        await check(
          code,
          "packages/db/src/approvals.ts",
          same ? [bareError] : [],
          `${name} ${shape}`
        );
  for (const place of [
    ...productPlaces,
    ...toolPlaces,
    "scripts/live/chaos-run.mjs",
  ])
    await check(`throw new Error("x");\n`, place, [bareError], "a bare error");
  for (const place of testPlaces)
    await check(`throw new Error("x");\n`, place, [], "a bare error in a test");
  assert.deepEqual(wrong, []);
});

const timerRules = ["product/no-global-timer"];
const globalTimer = diagnostic("product/no-global-timer", "timer");
const providerPlace = "packages/runtime/src/providers/claude.ts";

test("a provider times nothing on a global timer, however it takes the timer", async () => {
  const wrong = [];
  const check = async (code, expected, what) => {
    const found = await idsOf(code, providerPlace, timerRules);
    if (!isDeepStrictEqual(found, expected))
      wrong.push(`${what} (${JSON.stringify(found)})`);
  };
  for (const [value, use] of /** @type {const} */ ([
    [{ global: "setTimeout", path: [] }, (made) => `${made}(() => {}, 5);\n`],
    [{ global: "setInterval", path: [] }, (made) => `${made}(() => {}, 5);\n`],
    [{ global: "setImmediate", path: [] }, (made) => `${made}(() => {});\n`],
    [
      { global: "AbortSignal", path: ["timeout"] },
      (made) => `fetch("x", { signal: ${made}(5) });\n`,
    ],
  ]))
    for (const { shape, code, same } of accessShapes({
      value: { ...value, path: [...value.path] },
      use,
    }))
      await check(
        code,
        same ? [globalTimer] : [],
        `${[value.global, ...value.path].join(".")} ${shape}`
      );
  for (const [shape, code] of Object.entries({
    "a timer handed on": `later(setTimeout);\n`,
    "a timer put in an object": `export const timers = { setTimeout };\n`,
    "a nested pattern": `const { AbortSignal: { timeout } } = globalThis;\ntimeout(5);\n`,
    "a parameter's default": `export const wait = ({ setTimeout: later } = globalThis) => later(() => {}, 5);\n`,
    "an assigned pattern": `let later;\n({ setTimeout: later } = globalThis);\n`,
    "an import of node:timers": `import { setTimeout as later } from "node:timers";\nlater(() => {}, 5);\n`,
    "an import of node:timers/promises": `import { setTimeout as sleep } from "node:timers/promises";\nawait sleep(5);\n`,
    "an import without the node: prefix": `import { scheduler } from "timers/promises";\nawait scheduler.wait(5);\n`,
    "a dynamic import": `const later = await import("node:timers/promises");\n`,
    "a re-export": `export { setTimeout } from "node:timers";\n`,
  }))
    await check(code, [globalTimer], shape);
  for (const [shape, code] of Object.entries({
    "the clock handed in": `import type { Clock } from "@babojubot/process";\nexport const wait = (clock: Clock) => clock.setTimeout(() => {}, 5);\n`,
    "a socket's idle limit": `import net from "node:net";\nnet.connect(1).setTimeout(5);\n`,
    "the type of a timer": `export type Handle = ReturnType<typeof setTimeout>;\n`,
    "a type of node:timers": `import type { TimerOptions } from "node:timers";\nexport type Options = TimerOptions;\n`,
    "a timer let go": `declare const handle: NodeJS.Timeout;\nclearTimeout(handle);\n`,
    "signals joined": `export const either = (a: AbortSignal, b: AbortSignal) => AbortSignal.any([a, b]);\n`,
  }))
    await check(code, [], shape);
  assert.deepEqual(wrong, []);
});

const ownClockRules = ["product/no-own-clock"];
const clockRead = diagnostic("product/no-own-clock", "read");
const idleTimer = diagnostic("product/no-own-clock", "idle");
const chosenClock = diagnostic("product/no-own-clock", "chosen");
const clockPlaces = [
  "packages/db/src/embedded.ts",
  "packages/process/src/launch.ts",
  "packages/runtime/src/providers.ts",
  "packages/runtime/src/providers/relay.ts",
  "packages/contracts/src/dashboard.ts",
  "packages/core/src/worker.ts",
  "packages/files/src/publish-file.ts",
  "apps/server/src/dispatcher.ts",
  "apps/server/src/main.ts",
];
/** 시계를 만드는 자리와 시험 쪽 파일. */
const clocklessPlaces = [
  "packages/process/src/clock.ts",
  "packages/process/src/launch.test.ts",
  "packages/db/src/cluster-use-support.ts",
  "packages/runtime/src/providers/relay.test.ts",
  "packages/runtime/src/providers/test-folders.ts",
  "apps/server/src/readiness.test.ts",
  "apps/server/test/support.ts",
];
/** 어긋난 사례를 모아 한 번에 보인다. */
const ownClockCases = () => {
  /** @type {string[]} */
  const wrong = [];
  const check = async (code, place, expected, what) => {
    const found = await idsOf(code, place, ownClockRules);
    if (!isDeepStrictEqual(found, expected))
      wrong.push(`${place}: ${what} (${JSON.stringify(found)})`);
  };
  return { wrong, check };
};

test("product code reads the time that decides a result only from the clock it was given", async () => {
  const { wrong, check } = ownClockCases();
  const [place] = clockPlaces;
  for (const value of [
    { global: "Date", path: ["now"] },
    { global: "performance", path: ["now"] },
    { module: "node:perf_hooks", path: ["performance", "now"] },
    { global: "process", path: ["hrtime"] },
    { global: "process", path: ["uptime"] },
    { module: "node:process", path: ["hrtime"] },
  ])
    for (const { shape, code, same } of accessShapes({
      value,
      use: (made) => `export const started = ${made}();\n`,
    }))
      await check(
        code,
        place,
        same ? [clockRead] : [],
        `${[value.global ?? value.module, ...value.path].join(".")} ${shape}`
      );
  for (const [shape, code] of Object.entries({
    "a clock made of the real one": `export const clock = { now: performance.now.bind(performance) };\n`,
    "a read handed on": `export const wait = (now = Date.now) => now();\n`,
    "the big number form": `export const started = process.hrtime.bigint();\n`,
    "a re-export": `export { performance } from "node:perf_hooks";\n`,
  }))
    await check(code, place, [clockRead], shape);
  for (const [shape, code] of Object.entries({
    "the clock handed in": `import type { Clock } from "@babojubot/process";\nexport const started = (clock: Clock) => clock.now();\n`,
    "a time stored": `export const row = { updatedAt: new Date() };\n`,
    "a stored time read": `export const age = (row: { at: Date }) => row.at.getTime();\n`,
    "a type of node:perf_hooks": `import type { PerformanceEntry } from "node:perf_hooks";\nexport type Entry = PerformanceEntry;\n`,
  }))
    await check(code, place, [], shape);
  assert.deepEqual(wrong, []);
});

test("product code takes the real clock from its caller and never chooses it", async () => {
  const { wrong, check } = ownClockCases();
  const [db, own] = clockPlaces;
  for (const [shape, place, code] of /** @type {const} */ ([
    [
      "a default",
      db,
      `import { realClock } from "@babojubot/process";\nexport const wait = (clock = realClock) => clock.now();\n`,
    ],
    [
      "a default inside the clock's own package",
      own,
      `import { realClock } from "./clock.ts";\nexport const wait = (clock = realClock) => clock.now();\n`,
    ],
    [
      "another name",
      db,
      `import { realClock as clock } from "@babojubot/process";\nclock.now();\n`,
    ],
    [
      "a namespace import",
      db,
      `import * as parts from "@babojubot/process";\nparts.realClock.now();\n`,
    ],
    [
      "a dynamic import",
      db,
      `const { realClock } = await import("@babojubot/process");\nrealClock.now();\n`,
    ],
  ]))
    await check(code, place, [chosenClock], shape);
  for (const [shape, code] of Object.entries({
    "the package's entry": `export { realClock, type Clock } from "./clock.ts";\n`,
    "the clock handed in under that name": `import type { Clock } from "./clock.ts";\nexport const wait = (realClock: Clock) => realClock.now();\n`,
    "the type of the real clock": `import type { realClock } from "./clock.ts";\nexport type Real = typeof realClock;\n`,
  }))
    await check(code, own, [], shape);
  assert.deepEqual(wrong, []);
});

test("product code sets no idle limit of Node's own on a connection", async () => {
  const { wrong, check } = ownClockCases();
  const [place] = clockPlaces;
  for (const [shape, code] of Object.entries({
    "a socket just made": `import net from "node:net";\nnet.connect(1).setTimeout(5);\n`,
    "a socket handed in": `import type { Socket } from "node:net";\nexport const limit = (socket: Socket) => socket.setTimeout(5);\n`,
    "an optional socket": `import type { Socket } from "node:net";\nexport const limit = (socket?: Socket) => socket?.setTimeout(5);\n`,
    "a narrowed socket": `import type { Socket } from "node:net";\nexport const limit = (socket: Pick<Socket, "setTimeout">) => socket.setTimeout(5);\n`,
    "a socket of a class of our own": `import { Socket } from "node:net";\nclass Own extends Socket {}\nnew Own().setTimeout(5);\n`,
    "a TLS socket": `import type { TLSSocket } from "node:tls";\nexport const limit = (socket: TLSSocket) => socket.setTimeout(5);\n`,
    "a written key": `import type { Socket } from "node:net";\nexport const limit = (socket: Socket) => socket["setTimeout"](5);\n`,
    "a method taken by destructuring": `import type { Socket } from "node:net";\nexport const limit = (socket: Socket) => {\n  const { setTimeout: idle } = socket;\n  idle.call(socket, 5);\n};\n`,
    "a method bound": `import type { Socket } from "node:net";\nexport const limit = (socket: Socket) => socket.setTimeout.bind(socket);\n`,
    "an HTTP request": `import http from "node:http";\nhttp.request("http://127.0.0.1").setTimeout(5);\n`,
    "an HTTP answer": `import type { ServerResponse } from "node:http";\nexport const limit = (answer: ServerResponse) => answer.setTimeout(5);\n`,
    "an HTTP server": `import type { Server } from "node:http";\nexport const limit = (server: Server) => server.setTimeout(5);\n`,
  }))
    await check(code, place, [idleTimer], shape);
  for (const [shape, code] of Object.entries({
    "the clock handed in": `import type { Clock } from "@babojubot/process";\nexport const wait = (clock: Clock) => clock.setTimeout(() => {}, 5);\n`,
    "a method of the same name": `export const wait = (own: { setTimeout(ms: number): void }) => own.setTimeout(5);\n`,
    "the type of a timer": `export type Handle = ReturnType<typeof setTimeout>;\n`,
    "a socket closed": `import type { Socket } from "node:net";\nexport const end = (socket: Socket) => socket.destroy();\n`,
  }))
    await check(code, place, [], shape);
  assert.deepEqual(wrong, []);
});

test("a program that nobody imports chooses the real clock only at its own top level", async () => {
  const { wrong, check } = ownClockCases();
  const place = "apps/server/src/main.ts";
  const taken = `import { createLateWork, realClock } from "@babojubot/process";\n`;
  for (const [shape, code] of Object.entries({
    "a clock kept for all its parts": `${taken}const clock = realClock;\ncreateLateWork({ clock });\n`,
    "a clock handed on at once": `${taken}createLateWork({ clock: realClock });\n`,
  }))
    await check(code, place, [], shape);
  for (const [shape, code] of Object.entries({
    "a file that exports": `${taken}export const work = createLateWork({ clock: realClock });\n`,
    "a file that exports what it has": `${taken}const work = createLateWork({ clock: realClock });\nexport { work };\n`,
    "a file that exports by default": `${taken}export default createLateWork({ clock: realClock });\n`,
    "a default of a function": `${taken}const make = (clock = realClock) => createLateWork({ clock });\nmake();\n`,
    "a clock chosen inside a function": `${taken}const make = () => createLateWork({ clock: realClock });\nmake();\n`,
    "a clock chosen for want of another": `${taken}declare const given: typeof realClock | undefined;\ncreateLateWork({ clock: given ?? realClock });\n`,
  }))
    await check(code, place, [chosenClock], shape);
  await check(
    `setTimeout(() => {}, 5);\n`,
    place,
    [],
    "a timer, which the other rule judges"
  );
  assert.deepEqual(wrong, []);
});

test("both clock rules judge every package, even one not made yet, and leave the clock itself alone", async () => {
  for (const [code, rules, found] of /** @type {const} */ ([
    [`setTimeout(() => {}, 5);\n`, timerRules, globalTimer],
    [`export const started = performance.now();\n`, ownClockRules, clockRead],
  ])) {
    for (const place of clockPlaces)
      await reportedAs(code, place, rules, [found], place);
    for (const place of clocklessPlaces)
      await reportedAs(code, place, rules, [], place);
  }
  // 없는 패키지의 파일은 타입 정보가 없어 검사하지 못하므로, 그 자리가 받는 설정을 본다.
  const configured = new ESLint({ cwd: repository });
  const later = await configured.calculateConfigForFile(
    "packages/not-made-yet/src/index.ts"
  );
  for (const rule of [...timerRules, ...ownClockRules])
    assert.equal(later.rules?.[rule]?.[0], 2, rule);
});

const failureNameRules = ["product/named-failure"];

test("product code and tools give every failure class its own name, however it inherits", async () => {
  const named = `class Gone extends Error {\n  override readonly name: string = "Gone";\n}\n`;
  const unnamed = {
    "no name": `export class Gone extends Error {}\n`,
    "a code and no name": `export class Gone extends Error {\n  readonly code = "GONE";\n}\n`,
    "another class's name": `export class Gone extends Error {\n  override readonly name = "AbortError";\n}\n`,
    "a name set in the constructor": `export class Gone extends Error {\n  constructor() {\n    super("gone");\n    this.name = "Gone";\n  }\n}\n`,
    "a computed name": `const own = "Gone";\nexport class Gone extends Error {\n  override readonly name = own;\n}\n`,
    "a declared name without a value": `export class Gone extends Error {\n  declare readonly name: "Gone";\n}\n`,
    "a static name": `export class Gone extends Error {\n  static override readonly name = "Gone";\n}\n`,
    "the parent's name": `${named}export class Left extends Gone {}\n`,
    "another built-in failure": `export class Gone extends TypeError {}\n`,
    "a generic parent": `class Base<T> extends Error {\n  override readonly name: string = "Base";\n  readonly value?: T;\n}\nexport class Gone extends Base<number> {}\n`,
    "a parent in another package": `import { InvariantBroken } from "@babojubot/contracts";\nexport class Gone extends InvariantBroken {}\n`,
    "a parent under another name": `const Base = Error;\nexport class Gone extends Base {}\n`,
    "a parent the types do not know": `declare const Base: any;\nexport class Gone extends Base {}\n`,
    "an anonymous class": `export const Gone = class extends Error {};\n`,
    "an anonymous class with a name": `export const Gone = class extends Error {\n  override readonly name = "Gone";\n};\n`,
    "an anonymous class thrown in place": `throw new (class extends Error {})("x");\n`,
    "a class expression": `export const Left = class Gone extends Error {};\n`,
  };
  const wrong = [];
  const check = async (code, place, expected, what) => {
    const found = await idsOf(code, place, failureNameRules);
    if (!isDeepStrictEqual(found, expected))
      wrong.push(`${place}: ${what} (${JSON.stringify(found)})`);
  };
  const report = [diagnostic("product/named-failure", "unnamed")];
  for (const place of [...productPlaces, ...toolPlaces])
    for (const [what, code] of Object.entries(unnamed))
      await check(code, place, report, what);
  const javaScript = "scripts/live/chaos-run.mjs";
  for (const what of ["no name", "a name set in the constructor"])
    await check(unnamed[what], javaScript, report, what);
  await check(
    `export class Gone extends Error {\n  name = "Gone";\n}\n`,
    javaScript,
    [],
    "its own name in JavaScript"
  );
  const kept = {
    "its own name": `export ${named}`,
    "its own name under a named parent": `${named}export class Left extends Gone {\n  override readonly name = "Left";\n}\n`,
    "a named class expression": `export const make = () => class Gone extends Error {\n  override readonly name = "Gone";\n};\n`,
    "a class that is not a failure": `class Base {}\nexport class Gone extends Base {}\nexport class Files extends Map<string, string> {}\nexport class Alone {}\n`,
  };
  for (const [what, code] of Object.entries(kept))
    await check(code, "packages/db/src/approvals.ts", [], what);
  assert.deepEqual(wrong, []);
});

test("product code may define failures of its own and gather them", async () => {
  const kept = {
    "a class of its own": `export class Gone extends Error {\n  override readonly name = "Gone";\n  readonly code = "GONE";\n  constructor() {\n    super("gone");\n  }\n}\nthrow new Gone();\n`,
    "gathering failures": `throw new AggregateError([], "x");\n`,
    "asking what a failure is": `export const known = (error: unknown) => error instanceof TypeError;\n`,
  };
  for (const [what, code] of Object.entries(kept))
    assert.deepEqual(
      await idsOf(code, "packages/db/src/approvals.ts", bareErrorRules),
      [],
      what
    );
});

// 폴더마다 따로 가진 import 제한이 console의 제한을 덮어쓰지 않고, 이 제한도 그 폴더의 것을 덮어쓰지 않는다.
test("product code does not import the console, and folders with their own import limits keep both", async () => {
  const importRules = ["no-restricted-imports"];
  const byPath = diagnostic("no-restricted-imports", "pathWithCustomMessage");
  const byPattern = diagnostic(
    "no-restricted-imports",
    "patternWithCustomMessage"
  );
  const wrong = [];
  const check = async (code, place, expected) => {
    const found = await idsOf(code, place, importRules);
    if (!isDeepStrictEqual(found, expected))
      wrong.push(`${place}: ${code} (${JSON.stringify(found)})`);
  };
  const limited = [
    ["packages/core/src/approval.ts", "@babojubot/db"],
    ["packages/contracts/src/approval.ts", "@babojubot/core"],
    ["packages/contracts/src/diagnostic.ts", "@babojubot/core"],
  ];
  const everywhere = [
    ...productPlaces,
    "packages/process/src/launch.ts",
    "packages/files/src/folder.ts",
    ...limited.map(([place]) => place),
  ];
  for (const place of everywhere)
    for (const code of [
      `import { warn } from "node:console";\nwarn("x");\n`,
      `import logger from "console";\nlogger.warn("x");\n`,
      `export { warn } from "node:console";\n`,
    ])
      await check(code, place, [byPath]);
  for (const [place, outside] of limited)
    for (const name of ["express", outside])
      await check(`import "${name}";\n`, place, [byPattern]);
  for (const place of testPlaces)
    await check(
      `import { warn } from "node:console";\nwarn("x");\n`,
      place,
      []
    );
  assert.deepEqual(wrong, []);
});
