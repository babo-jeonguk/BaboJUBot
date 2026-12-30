import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { ownedTest } from "@babojubot/process/owned-test";
import { ESLint } from "eslint";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  historyLikeTexts,
  historyTexts,
  longRuns,
  separatorLikeTexts,
  separatorTexts,
  separatorTradeoffs,
  shortRuns,
} from "./comment-cases.ts";
import { repositoryPath } from "./eslint-imports.mjs";
import { NeedsTypeInformation } from "./eslint-test-rules.mjs";
import config, { restrictedSyntax } from "../eslint.config.js";
import { accessShapes } from "./lint-access-shapes.mjs";
import {
  diagnostic,
  lintIdentifiers,
  LintParseFailure,
  refuseUnparsed,
  restricted,
  ruleLinter,
  times,
} from "./lint-rule-testing.mjs";

/** @import { TieredOwner } from "@babojubot/process/test-cleanup" */

const repository = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const lint = ruleLinter(repository);
const configured = new ESLint({ cwd: repository });
const { idsOf, reportedAs } = lintIdentifiers(lint);

/**
 * 저장소의 소스 파일 하나의 경로와 지금 내용. `new URL(…, import.meta.url)`로 받아야 `verify:changed`가 그 파일을 이 시험의 입력으로 안다.
 * @param {TieredOwner} owner
 * @param {URL} url
 */
const sourceOf = async (owner, url) => ({
  file: repositoryPath(fileURLToPath(url)),
  code: await owner.step("SCRIPT_SOURCE_READ", () => readFile(url, "utf8")),
});

const testPlaces = Object.freeze([
  "apps/server/test/lint-sample.test.ts",
  "apps/server/test/lint-sample-support.ts",
  // src 안과 E2E는 타입 정보로 검사하므로(TypeScript 프로젝트에 든 파일만) 있는 파일 자리를 빌린다.
  "apps/web/e2e/support/organization.ts",
  "packages/db/src/client.test.ts",
  "scripts/lint-sample.test.mjs",
]);

const folderRemovals = {
  "rm with recursive": `import { rm } from "node:fs/promises";\nawait rm("dir", { recursive: true, force: true });\n`,
  "rmSync with recursive": `import { rmSync } from "node:fs";\nrmSync("dir", { recursive: true });\n`,
  "rmdir with recursive": `import { rmdir } from "node:fs/promises";\nawait rmdir("dir", { recursive: true });\n`,
  "fs.rmSync": `import fs from "node:fs";\nfs.rmSync("dir", { force: true, recursive: true });\n`,
  "fsp.rm": `import fsp from "node:fs/promises";\nawait fsp.rm("dir", { recursive: true, force: true });\n`,
  "fs.promises.rm": `import fs from "node:fs";\nawait fs.promises.rm("dir", { recursive: true });\n`,
  // rmdir은 recursive 없이도 빈 폴더를 지운다.
  "rmdir without options": `import { rmdir } from "node:fs/promises";\nawait rmdir("dir");\n`,
  "rmdirSync without options": `import { rmdirSync } from "node:fs";\nrmdirSync("dir");\n`,
  "fs.rmdirSync": `import fs from "node:fs";\nfs.rmdirSync("dir");\n`,
  "fs.rmdir with a callback": `import fs from "node:fs";\nfs.rmdir("dir", () => {});\n`,
  "fsp.rmdir": `import fsp from "node:fs/promises";\nawait fsp.rmdir("dir");\n`,
};

/** 형 정보로 검사하는 제품 파일. 패키지마다, 화면은 TSX로 하나씩이다. */
const productPlaces = Object.freeze([
  "apps/server/src/web-files.ts",
  "apps/web/src/agents.tsx",
  "packages/db/src/embedded.ts",
  "packages/process/src/supervisor.ts",
  "packages/runtime/src/providers/login.ts",
]);

const removalRules = ["product/folder-removal"];
const removalOf = (messageId) =>
  diagnostic("product/folder-removal", messageId);

for (const [shape, code] of Object.entries(folderRemovals))
  test(`test code may not remove a folder by ${shape}`, async () => {
    for (const place of testPlaces)
      await reportedAs(code, place, removalRules, [removalOf("raw")], place);
  });

const removerUses = [
  { module: "node:fs", name: "rmSync", options: ", { recursive: true }" },
  { module: "node:fs", name: "rm", options: ", { recursive: true }, done" },
  {
    module: "node:fs/promises",
    name: "rm",
    options: ", { force: true, recursive: true }",
  },
  { module: "node:fs", name: "rmdirSync", options: "" },
  { module: "node:fs/promises", name: "rmdir", options: "" },
];

for (const { module, name, options } of removerUses)
  test(`no way of reaching ${module}'s ${name} hides a folder removal`, async () => {
    for (const { shape, code, same } of accessShapes({
      value: { module, path: [name] },
      use: (ref) => `${ref}("dir"${options});\n`,
    }))
      await reportedAs(
        code,
        "scripts/lint-sample.test.mjs",
        removalRules,
        same ? [removalOf("raw")] : [],
        shape
      );
    await reportedAs(
      `import * as fs from "${module}";\nfs["${name}"]("dir"${options});\n`,
      "scripts/lint-sample.test.mjs",
      removalRules,
      [removalOf("raw")],
      "a written key"
    );
  });

test("a removal whose target cannot be read where it is written is refused", async () => {
  for (const code of [
    `import { rm } from "node:fs/promises";\nconst options = { recursive: true };\nawait rm("dir", options);\n`,
    `import { rm } from "node:fs/promises";\nawait rm("dir", { ...options });\n`,
    `import { rm } from "node:fs/promises";\nawait rm("dir", { [key]: true });\n`,
    `import { rm } from "node:fs/promises";\nawait rm(...args);\n`,
    `import { rmSync } from "node:fs";\nretry(rmSync);\n`,
    `import { rmSync } from "node:fs";\nexport const tools = { rmSync };\n`,
    `import fs from "node:fs";\nexport const tools = { remove: fs.rmSync };\n`,
    `import fs from "node:fs";\nfs.rmSync.call(fs, "dir", { recursive: true });\n`,
  ])
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        removalRules,
        [removalOf("unreadable")],
        `${place}: ${code}`
      );
});

const releaseRemovals = {
  "removeFolder in an acquire release": `import { removeFolder } from "@babojubot/process/remove-folder";\nowner.acquire(\n  () => make(),\n  (folder, deadline) => deadline.within(removeFolder(folder), "FOLDER"),\n  "a folder"\n);\n`,
  "removeFolderWithin in an acquire release": `import { removeFolderWithin } from "@babojubot/process/test-cleanup";\nowner.acquire(\n  () => make(),\n  async (folder) => {\n    await removeFolderWithin(folder, { retries: 5 });\n  },\n  "a folder"\n);\n`,
  "removeFolder under another name in an own cleanup": `import { removeFolder as drop } from "@babojubot/process/remove-folder";\nowner["own"](() => drop(dir), "a folder");\n`,
  "removeFolder in an own cleanup": `import { removeFolder } from "@babojubot/process/remove-folder";\nowner.own(async () => {\n  await removeFolder(dir);\n}, "a folder");\n`,
};

for (const [shape, code] of Object.entries(releaseRemovals))
  test(`test code may not remove a folder by ${shape}`, async () => {
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        removalRules,
        [removalOf("inRelease")],
        place
      );
  });

test("test code may name folders for the owner's folder stage and remove a folder as a step of the scene", async () => {
  const allowed = [
    `owner.acquire(() => make(), "remove folder", "a folder");\n`,
    `owner.acquire(() => make(), { removeFolders: (made) => [made] }, "folders");\n`,
    `import { removeFolder } from "@babojubot/process/remove-folder";\nawait owner.step("SCENE", () => removeFolder(dir));\n`,
    `import { removeFolder } from "@babojubot/process/remove-folder";\nowner.acquire(async () => {\n  await removeFolder(dir);\n  return make();\n}, "remove folder", "a folder");\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(await lint(code, place, removalRules), [], code);
});

test("test code may remove files, use recursive elsewhere and call removeFolder", async () => {
  const allowed = [
    // 파일 하나 지우기는 폴더 잠김과 다른 일이다.
    `import { rm } from "node:fs/promises";\nawait rm("file");\nawait rm("file", { force: true });\n`,
    `import fs from "node:fs";\nfs.rmSync("file", { force: true });\n`,
    `import { cp, mkdir, readdir } from "node:fs/promises";\nawait mkdir("dir", { recursive: true });\nawait cp("a", "b", { recursive: true });\nawait readdir("dir", { recursive: true });\n`,
    `import { rm } from "node:fs/promises";\nimport { rm as other } from "./elsewhere.mjs";\nawait rm("file");\nawait other("x", { recursive: true });\n`,
    `import { rm as remove } from "node:fs/promises";\nawait remove("file", { force: true });\n`,
    `import fs from "node:fs";\nfs.rm("file", () => {});\n`,
    `import { removeFolder } from "@babojubot/process/remove-folder";\nawait removeFolder("dir");\nawait removeFolder("dir", { retries: 10, retryDelayMs: 200 });\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(await lint(code, place, removalRules), [], code);
});

const fakePlaces = [
  "packages/runtime/test-fixtures/lint-sample.mjs",
  "scripts/fixtures/test-exit-code/broken-setup.mjs",
];
const scriptPlaces = [
  "scripts/lint-sample.mjs",
  "scripts/live/lint-sample.mjs",
  ".agents/scripts/lint-sample.mjs",
  ...fakePlaces,
];

const entriesOfSetting = (setting) => (setting ?? []).slice(1);
/** @type {(entries: object[]) => (place: string) => [string, object[]]} */
const placeWith = (entries) => (place) => [place, entries];
const byValue = (entries) =>
  [...entries].sort((a, b) =>
    JSON.stringify(a).localeCompare(JSON.stringify(b))
  );
const isError = (setting) =>
  setting !== undefined && [2, "error"].includes(setting[0] ?? setting);

test("every restricted syntax entry has its own message and is what the config applies", async () => {
  const bundles = Object.values(restrictedSyntax).flatMap(Object.values);
  const configuredEntries = config.flatMap((block) =>
    entriesOfSetting(block.rules?.["no-restricted-syntax"])
  );
  assert.deepEqual(byValue(configuredEntries), byValue(bundles));
  const messages = configuredEntries.map((entry) => entry.message);
  assert.deepEqual(
    messages.filter((message, index) => messages.indexOf(message) !== index),
    []
  );
  const testEntries = Object.values(restrictedSyntax.fixtures);
  const runtimeEntries = Object.values(restrictedSyntax.runtimeLaunch);
  const processEntries = Object.values(restrictedSyntax.processPackageLaunch);
  /** @type {Array<[string, object[]]>} */
  const places = [
    ...[
      ...testPlaces,
      "packages/runtime/src/providers/process.test.ts",
      "packages/runtime/src/providers/test-support.ts",
      "packages/process/src/lint-sample.test.ts",
      "packages/process/src/test-cleanup.ts",
      "apps/server/src/lint-sample.test.ts",
      ".agents/scripts/lint-sample.test.ts",
    ].map(placeWith(testEntries)),
    ...[
      ...scriptPlaces,
      ".agents/skills/reference-first/scripts/lint-sample.mjs",
      "apps/server/src/lint-sample.ts",
      "apps/server/src/after-commit.ts",
      "apps/server/src/dispatcher.ts",
      "apps/server/src/readiness.ts",
    ].map(placeWith([])),
    ...[
      "packages/runtime/src/providers/claude.ts",
      "packages/runtime/src/providers/codex-connection.ts",
      "packages/runtime/src/index.ts",
      "packages/runtime/src/providers/container.ts",
      "packages/runtime/src/providers/recovery.ts",
      "packages/runtime/src/providers/login.ts",
    ].map(placeWith(runtimeEntries)),
    ...[
      "packages/process/src/launch.ts",
      "packages/process/src/supervisor.ts",
      "packages/process/src/lease.ts",
      "packages/process/src/clock.ts",
      "packages/process/src/remove-folder.ts",
    ].map(placeWith(processEntries)),
    ...[
      "packages/process/src/supervised.ts",
      "packages/process/src/bounded-command.ts",
    ].map(placeWith([])),
    ...[
      "packages/db/src/embedded.ts",
      "packages/db/src/approvals.ts",
      "packages/core/src/lint-sample.ts",
      "apps/web/src/api.ts",
      "docker/runner/sample.mjs",
      "eslint.config.js",
    ].map(placeWith([])),
  ];
  for (const [place, expected] of places) {
    const setting = (await configured.calculateConfigForFile(place))?.rules?.[
      "no-restricted-syntax"
    ];
    assert.deepEqual(entriesOfSetting(setting), expected, place);
    if (expected.length > 0)
      assert.ok(
        isError(setting?.[0]),
        `${place}: no-restricted-syntax is not an error`
      );
  }
});

for (const [shape, code] of Object.entries(folderRemovals))
  test(`a script may not remove a folder by ${shape}`, async () => {
    for (const place of [
      ...scriptPlaces,
      ".agents/skills/reference-first/scripts/lint-sample.mjs",
    ])
      await reportedAs(code, place, removalRules, [removalOf("raw")], place);
  });

test("a script may not remove a folder inside an owner's release", async () => {
  for (const place of scriptPlaces)
    await reportedAs(
      releaseRemovals["removeFolderWithin in an acquire release"],
      place,
      removalRules,
      [removalOf("inRelease")],
      place
    );
});

test("a script may remove files and call removeFolderWithin", async () => {
  for (const place of scriptPlaces)
    assert.deepEqual(
      await lint(
        `import { rm } from "node:fs/promises";\nimport { removeFolderWithin } from "@babojubot/process/test-cleanup";\nawait rm("file", { force: true });\nawait removeFolderWithin("dir", { retries: 5 });\n`,
        place,
        removalRules
      ),
      [],
      place
    );
});

const inDoubleRules = ["tests/no-assertion-in-double"];
const doubleHead = `import assert from "node:assert/strict";\nimport { expect, it, vi } from "vitest";\nimport { work } from "./work.ts";\n`;

test("test code may not assert inside a double it hands to the code under test", async () => {
  const hidden = {
    "a method": `await work({ send(x) { expect(x).toBe(1); } });\n`,
    "an arrow": `await work({ send: async (x) => { assert.equal(x, 1); } });\n`,
    "a helper named like a test": `import { serveTest } from "./support.ts";\nawait serveTest({ send: (x) => expect(x).toBe(1) });\n`,
    "a nested object": `await work(1, { tools: [{ send: (x) => expect(x).toBe(1) }] });\n`,
    "a constructor": `new work.Server({ send: (x) => expect(x).toBe(1) });\n`,
    "a wrapped function": `await work({ send: vi.fn((x) => { expect(x).toBe(1); }) });\n`,
    "a function inside the double's": `await work({ send: (x) => x.map((y) => expect(y).toBe(1)) });\n`,
    "a branch of the value": `await work({ ...(on ? { send: (x) => expect(x).toBe(1) } : {}) });\n`,
    "a double kept in a variable": `const fake = { send: (x) => expect(x).toBe(1) };\nawait work({ tools: fake });\n`,
    "a variable put in another": `const fake = { send: (x) => expect(x).toBe(1) };\nconst deps = { fake };\nawait work(deps);\n`,
    "a helper that asserts": `function check(x) { expect(x).toBe(1); }\nawait work({ send: (x) => { check(x); } });\n`,
    "a helper behind a helper": `const check = (x) => assert.equal(x, 1);\nconst both = (x) => { check(x); };\nawait work({ send: (x) => both(x) });\n`,
    "a helper as the method": `const check = (x) => { assert.equal(x, 1); };\nawait work({ send: check });\n`,
  };
  for (const [shape, code] of Object.entries(hidden))
    for (const place of testPlaces)
      await reportedAs(
        doubleHead + code,
        place,
        inDoubleRules,
        [diagnostic(inDoubleRules[0], "inDouble")],
        `${place}: ${shape}`
      );
});

test("test code may assert where the failure reaches the test", async () => {
  const reaching = {
    "what a double recorded": `const sent = [];\nawait work({ send: (x) => { sent.push(x); } });\nexpect(sent).toEqual([1]);\n`,
    "a matcher a double returns": `await work({ send: () => expect.any(String), list: () => expect.not.arrayContaining([1]) });\n`,
    "a table of cases": `it.each([{ check: (x) => expect(x).toBe(1) }])("t", ({ check }) => check(1));\n`,
    "a table of a group run in parallel": `it.concurrent.each([{ check: (x) => expect(x).toBe(1) }])("t", ({ check }) => check(1));\n`,
    "a fixture": `it.extend({ one: async ({}, use) => { await use(1); expect(1).toBe(1); } });\n`,
    "a table in a variable": `const cases = [{ check: (x) => expect(x).toBe(1) }];\nit.each(cases)("t", ({ check }) => check(1));\nfor (const { check } of cases) check(1);\n`,
    "a table by name": `const cases = { one: (x) => expect(x).toBe(1) };\nfor (const [, check] of Object.entries(cases)) check(1);\n`,
    "tools handed to the test's callback": `const withTools = async (use) => { await use({ steer: () => { assert.ok(1); } }); };\n`,
    "a callback that is not an object": `await work((x) => { expect(x).toBe(1); });\n`,
    "an object the test calls itself": `await work({ send: () => 1 });\nconst later = { check: (x) => expect(x).toBe(1) };\nlater.check(1);\n`,
    "another expect": `const mine = { expect: (x) => x };\nawait work({ send: (x) => mine.expect(x) });\n`,
  };
  for (const [shape, code] of Object.entries(reaching))
    for (const place of testPlaces)
      assert.deepEqual(
        await lint(doubleHead + code, place, inDoubleRules),
        [],
        `${place}: ${shape}`
      );
});

const sleep = "await new Promise((resolve) => setTimeout(resolve, 50));\n";
const commentedAreas = [
  {
    places: testPlaces,
    rule: "tests/no-fixed-time-wait",
    messageId: "fixed",
    violation: sleep,
  },
  {
    places: [
      "scripts/lint-sample.mjs",
      "packages/core/src/lint-sample.ts",
      "apps/web/src/lint-sample.tsx",
    ],
    rule: "no-empty-pattern",
    messageId: "unexpected",
    violation: "const {} = {};\n",
  },
];
const directive = "@eslint-community/eslint-comments/no-use";
const liftingComments = {
  "lowers a rule to a warning": (rule, code) =>
    `/* eslint ${rule}: "warn" -- 이유 */\n${code}`,
  "turns a rule off": (rule, code) =>
    `/* eslint ${rule}: "off" -- 이유 */\n${code}`,
  "turns off the rule that bans such comments first": (rule, code) =>
    `/* eslint ${directive}: "off", ${rule}: "off" -- 이유 */\n${code}`,
  "disables a rule to the end of the file": (rule, code) =>
    `/* eslint-disable ${rule} -- 이유 */\n${code}`,
  "disables every rule to the end of the file": (rule, code) =>
    `/* eslint-disable */\n${code}`,
  "disables a rule over a range": (rule, code) =>
    `/* eslint-disable ${rule} -- 이유 */\n${code}/* eslint-enable ${rule} -- 이유 */\n`,
  "disables a rule on the next line": (rule, code) =>
    `// eslint-disable-next-line ${rule} -- 이유\n${code}`,
  "disables a rule on its line": (rule, code) =>
    `${code.trimEnd()} // eslint-disable-line ${rule} -- 이유\n`,
};

for (const [shape, comment] of Object.entries(liftingComments))
  test(`a comment that ${shape} does not lift the rule`, async () => {
    for (const { places, rule, messageId, violation } of commentedAreas)
      for (const place of places) {
        const code = comment(rule, violation);
        const messages = await lint(code, place, [rule, directive]);
        const expected = [
          diagnostic(directive, "disallowEslint"),
          diagnostic(rule, messageId),
          ...(shape === "disables a rule over a range"
            ? [diagnostic(directive, "disallowEslint")]
            : []),
        ];
        assert.deepEqual(
          messages.map((message) => ({
            ruleId: message.ruleId,
            messageId: message.messageId,
          })),
          expected,
          `${place}: ${code}`
        );
      }
  });

// no-use가 알아보는 지시 주석 종류 전부(@eslint-community/eslint-plugin-eslint-comments `lib/internal/utils.js`의 DIRECTIVE_PATTERN).
// 블록 주석이면 모두, 줄 주석이면 두 `-line` 종류만 지시 주석이다(같은 파일의 LINE_COMMENT_PATTERN).
// ESLint는 주석 설정을 읽지 않을 때 자기가 지시 주석으로 읽은 것마다 "has no effect"로 알린다.
const directiveKinds = {
  eslint: 'eslint no-empty-pattern: "off"',
  "eslint-env": "eslint-env browser",
  "eslint-enable": "eslint-enable no-empty-pattern",
  "eslint-disable": "eslint-disable no-empty-pattern",
  "eslint-disable-line": "eslint-disable-line no-empty-pattern",
  "eslint-disable-next-line": "eslint-disable-next-line no-empty-pattern",
  exported: "exported answer",
  global: "global answer",
  globals: "globals answer",
};

test("every directive comment ESLint reads is reported in every code area, and only those", async () => {
  const eslint = new ESLint({
    cwd: repository,
    ruleFilter: ({ ruleId }) => ruleId === directive,
    overrideConfig: [
      {
        languageOptions: {
          parserOptions: { projectService: false, project: null },
        },
      },
    ],
  });
  const places = [
    ...testPlaces,
    "scripts/lint-sample.mjs",
    "packages/core/src/lint-sample.ts",
    "apps/web/src/lint-sample.tsx",
  ];
  const wrong = [];
  let read = 0;
  for (const place of places)
    for (const [kind, text] of Object.entries(directiveKinds))
      for (const comment of [`/* ${text} -- 이유 */`, `// ${text} -- 이유`]) {
        const [result] = await eslint.lintText(
          `${comment}\nexport const a = 1;\n`,
          { filePath: place }
        );
        assert.ok(result, `${place}: no lint result`);
        refuseUnparsed(place, result.messages);
        const messages = result.messages.map(({ ruleId, messageId }) => ({
          ruleId,
          messageId,
        }));
        const eslintReads = comment.startsWith("/*") || kind.endsWith("-line");
        const expected = eslintReads
          ? [
              { ruleId: directive, messageId: "disallowEslint" },
              { ruleId: null, messageId: undefined },
            ]
          : [];
        if (messages.length > 0) read += 1;
        if (!isDeepStrictEqual(messages, expected))
          wrong.push(
            `${place} ${kind} ${comment}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(messages)}`
          );
      }
  assert.deepEqual(wrong, []);
  // 아홉 종류의 블록 주석과 두 `-line` 종류의 줄 주석: 자리마다 11개.
  assert.equal(read, places.length * 11);
});

test("a comment does not declare a global", async () => {
  const code = "/* global answer -- 이유 */\nexport const a = answer;\n";
  await reportedAs(
    code,
    "scripts/lint-sample.mjs",
    ["no-undef", directive],
    [diagnostic(directive, "disallowEslint"), diagnostic("no-undef", "undef")],
    code
  );
});

const commentRules = [
  "product/no-history-comment",
  "product/no-separator-comment",
  "product/max-comment-lines",
];
const commentPlaces = [
  "packages/contracts/src/lint-sample.ts",
  "packages/contracts/src/lint-sample.test.ts",
  "packages/files/src/lint-sample.ts",
  "packages/core/src/lint-sample.ts",
  "packages/core/src/lint-sample.test.ts",
  "packages/db/src/lint-sample.ts",
  "packages/db/src/lint-sample.test.ts",
  "packages/process/src/lint-sample.ts",
  "packages/process/src/lint-sample.test.ts",
  "packages/runtime/src/lint-sample.ts",
  "packages/runtime/src/lint-sample.test.ts",
  "apps/server/src/lint-sample.ts",
  "apps/server/test/lint-sample.test.ts",
  "apps/web/src/lint-sample.ts",
  "apps/web/src/lint-sample.tsx",
  "apps/web/e2e/lint-sample.spec.ts",
  "scripts/lint-sample.mjs",
  "scripts/lint-sample.test.mjs",
  "scripts/live/lint-sample.mjs",
  "scripts/test-fixtures/lint-sample.mjs",
  ".agents/scripts/lint-sample.ts",
  ".agents/scripts/lint-sample.test.ts",
  ".agents/skills/reference-first/scripts/lint-sample.ts",
  "lint-sample.config.js",
  "docker/runner/lint-sample.mjs",
  "a-folder-added-later/src/lint-sample.ts",
];

// 공용 판정 표(comment-cases.ts)를 줄 주석으로 적고, JS에만 있는 모양(문서·블록 주석, 문자열)을 더한다.
// 표시 뒤에 띄운 모양과 표시에 붙여 쓴 모양을 둘 다 적는다.
const asLineComments = (texts) =>
  Object.fromEntries(
    Object.entries(texts).flatMap(([shape, text]) => [
      [shape, `// ${text}\n`],
      [`${shape} written against //`, `//${text}\n`],
    ])
  );
const asCommentRun = (lines, marker) =>
  `${lines.map((line) => (typeof line === "string" ? `${marker}${line}` : "code" in line ? "const b = 1;" : "")).join("\n")}\n`;
const asCommentRuns = (runs) =>
  Object.fromEntries(
    Object.entries(runs).flatMap(([shape, lines]) => [
      [shape, asCommentRun(lines, "// ")],
      [`${shape} written against //`, asCommentRun(lines, "//")],
    ])
  );

const historyComments = {
  ...asLineComments(historyTexts),
  "an issue number in a doc comment": "/** 인증 중계(#148). */\n",
};
const historyLikeComments = {
  ...asLineComments(historyLikeTexts),
  "an issue number in a string": 'export const label = "#270";\n',
};

for (const [shape, code] of Object.entries(historyComments))
  test(`a comment may not carry ${shape}`, async () => {
    for (const place of commentPlaces)
      await reportedAs(
        `${code}export const a = 1;\n`,
        place,
        commentRules,
        [diagnostic("product/no-history-comment", "history")],
        place
      );
  });

test("a comment may name a color, another repository's issue, a URL fragment or a word starting with PR", async () => {
  for (const place of commentPlaces)
    for (const [shape, code] of Object.entries(historyLikeComments))
      assert.deepEqual(
        await idsOf(`${code}export const a = 1;\n`, place, commentRules),
        [],
        `${place}: ${shape}`
      );
});

const separatorComments = {
  ...asLineComments(separatorTexts),
  "a block": "/* ********** */\n",
  "a slash line": "////////////\n",
  "slashes glued to a title": "////제목\n",
  "dashes glued to the marker": "//--제목\n",
  "equals glued to the marker": "//==제목\n",
  "a block whose markers are glued to stars": "/*** 제목 ***/\n",
  "a table rule in a doc comment":
    "/**\n * | 이름 | 값 |\n * | --- | --- |\n */\n",
};
const separatorLikeComments = {
  ...asLineComments(separatorLikeTexts),
  "a doc comment": "/**\n * 문서.\n * - 항목\n */\n",
  "a license header": "/*!\n * License MIT\n */\n",
  "an empty block": "/**/\n",
  "an empty doc block": "/***/\n",
  "a one-line license header": "/*! normalize.css v8.0.1 | MIT License */\n",
  "a one-line doc comment": "/** @type {string} */\n",
};
// `//` 표시로 적은 포기한 모양은 ESLint 규칙에서도 표에 적힌 대로 잡히거나 지나간다.
const separatorTradeoffComments = Object.entries(separatorTradeoffs).filter(
  ([, { file }]) => file === "tsconfig.json"
);

for (const [shape, code] of Object.entries(separatorComments))
  test(`a comment may not be ${shape} of symbols`, async () => {
    for (const place of commentPlaces)
      await reportedAs(
        `${code}export const a = 1;\n`,
        place,
        commentRules,
        [diagnostic("product/no-separator-comment", "separator")],
        place
      );
  });

test("a comment may hold an arrow, a negative value or a doc comment", async () => {
  for (const place of commentPlaces)
    for (const [shape, code] of Object.entries(separatorLikeComments))
      assert.deepEqual(
        await idsOf(`${code}export const a = 1;\n`, place, commentRules),
        [],
        `${place}: ${shape}`
      );
});

test("the shapes the separator share cannot tell apart are caught or passed as the table says", async () => {
  for (const place of commentPlaces)
    for (const [shape, { comment, caught }] of separatorTradeoffComments)
      assert.deepEqual(
        await idsOf(`${comment}\nexport const a = 1;\n`, place, commentRules),
        caught ? [diagnostic("product/no-separator-comment", "separator")] : [],
        `${place}: ${shape}`
      );
});

const dotDotRule = ["product/no-dot-dot-prefix"];
const dotDotPrefixes = {
  "a string": `export const outside = (relative) => relative.startsWith("..");\n`,
  "a template":
    "export const outside = (relative) => relative.startsWith(`..`);\n",
};
const otherPrefixes = {
  "a climb with its separator":
    'import path from "node:path";\nexport const outside = (relative) => relative === ".." || relative.startsWith(`..${path.sep}`);\n',
  "a local mark": `export const local = (name) => name.startsWith("./");\n`,
};

for (const [shape, code] of Object.entries(dotDotPrefixes))
  test(`a place outside a folder is not told by a \`..\` prefix in ${shape}`, async () => {
    for (const place of commentPlaces)
      await reportedAs(
        code,
        place,
        dotDotRule,
        [diagnostic("product/no-dot-dot-prefix", "prefix")],
        place
      );
  });

test("a climb with its separator and other prefixes pass", async () => {
  for (const place of commentPlaces)
    for (const [shape, code] of Object.entries(otherPrefixes))
      assert.deepEqual(
        await idsOf(code, place, dotDotRule),
        [],
        `${place}: ${shape}`
      );
});

const linesOf = (count, line) =>
  Array.from({ length: count }, (_, index) => line(index + 1)).join("\n");
const longComments = {
  ...asCommentRuns(
    Object.fromEntries(
      Object.entries(longRuns).map(([shape, run]) => [shape, run.lines])
    )
  ),
  "a doc comment of four lines": `/**\n${linesOf(4, (n) => ` * 줄 ${n}`)}\n */\n`,
  "a block comment of four lines": `/* 줄 1\n${linesOf(3, (n) => `   줄 ${n + 1}`)} */\n`,
  "a line comment after code and three more": `const b = 1; // 줄 1\n${linesOf(3, (n) => `// 줄 ${n + 1}`)}\n`,
  "a doc comment of two lines, one of them 250 characters": `/**\n * 짧은 줄\n * ${"가".repeat(250)}\n */\n`,
};
const shortComments = {
  ...asCommentRuns(shortRuns),
  "a doc comment of three lines": `/**\n${linesOf(3, (n) => ` * 줄 ${n}`)}\n */\n`,
  "a doc comment of three lines and a blank one": `/**\n * 줄 1\n *\n * 줄 2\n * 줄 3\n */\n`,
};

const fromPosition = (text, line, column) => {
  const rows = text.split("\n");
  return [rows[line - 1].slice(column - 1), ...rows.slice(line)].join("\n");
};

for (const [shape, code] of Object.entries(longComments))
  test(`a comment may not run longer than three lines: ${shape}`, async () => {
    for (const place of commentPlaces) {
      const sample = `${code}export const a = 1;\n`;
      const [message] = await reportedAs(
        sample,
        place,
        commentRules,
        [diagnostic("product/max-comment-lines", "tooLong")],
        place
      );
      const start = code.search(/\/\/|\/\*/);
      assert.deepEqual(
        fromPosition(sample, message.line, message.column),
        sample.slice(start),
        `${place}: ${shape}`
      );
    }
  });

test("a comment may run up to three lines, and comments apart are counted apart", async () => {
  for (const place of commentPlaces)
    for (const [shape, code] of Object.entries(shortComments))
      assert.deepEqual(
        await idsOf(`${code}export const a = 1;\n`, place, commentRules),
        [],
        `${place}: ${shape}`
      );
});

test("only a Playwright fixture may take an empty pattern", async () => {
  const fixture = `export const fixtures = { baseURL: async ({}, use) => {\n  await use("http://127.0.0.1");\n} };\n`;
  const e2e = "apps/web/e2e/support/organization.ts";
  assert.deepEqual(await lint(fixture, e2e, ["no-empty-pattern"]), []);
  for (const [sample, places] of /** @type {const} */ ([
    [fixture, testPlaces.filter((place) => place !== e2e)],
    ["const {} = {};\n", testPlaces],
  ]))
    for (const place of places)
      await reportedAs(
        sample,
        place,
        ["no-empty-pattern"],
        times(1, diagnostic("no-empty-pattern", "unexpected")),
        `${place}: ${sample}`
      );
});

test("no file may hold a control character in a regex", async () => {
  for (const place of [
    "packages/contracts/src/nul-free.ts",
    "packages/contracts/src/task.ts",
    "scripts/lint-sample.mjs",
    ...testPlaces,
  ])
    await reportedAs(
      "export const nulFree = /^[^\\x00]*$/;\n",
      place,
      ["no-control-regex"],
      times(1, diagnostic("no-control-regex", "unexpected")),
      place
    );
});

const elapsedRules = ["tests/no-elapsed-time-assertion"];

test("test code may not assert real elapsed time", async () => {
  const asserted = {
    "expect on the difference": `expect(Date.now() - started).toBeLessThan(5000);\n`,
    "performance.now": `expect(performance.now() - started).toBeLessThan(5000);\n`,
    "assert.ok on a comparison": `assert.ok(Date.now() - started < 5000);\n`,
    "assert on a comparison": `assert(Date.now() - started < 5000);\n`,
    "the expected side": `expect(5000).toBeGreaterThan(Date.now() - started);\n`,
    "a rounded value": `expect(Math.round((Date.now() - started) / 1000)).toBe(0);\n`,
    "a variable": `const elapsed = Date.now() - started;\nexpect(elapsed).toBeLessThan(5000);\n`,
    "a reassigned variable": `let elapsed = 0;\nelapsed = Date.now() - started;\nassert.ok(elapsed < 5000);\n`,
    "a value computed from a variable": `const ms = Date.now() - started;\nconst seconds = ms / 1000;\nexpect(seconds).toBeLessThan(5);\n`,
    "two stored times": `const started = Date.now();\nconst finished = Date.now();\nexpect(finished - started).toBeLessThan(500);\n`,
    "a reassigned stored time": `let started = 0;\nlet finished = 0;\nstarted = performance.now();\nfinished = performance.now();\nassert.ok(finished - started < 500);\n`,
    "performance from perf_hooks under another name": `import { performance as perf } from "node:perf_hooks";\nconst started = perf.now();\nexpect(perf.now() - started).toBeLessThan(500);\n`,
  };
  for (const [shape, code] of Object.entries(asserted))
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        elapsedRules,
        [diagnostic("tests/no-elapsed-time-assertion", "elapsed")],
        `${place}: ${shape}`
      );
});

test("test code may make past times, log or record durations, wait to a deadline and assert a fake clock", async () => {
  const allowed = [
    `expect(isExpired({ expiry: new Date(Date.now() - 60_000).toISOString() })).toBe(true);\n`,
    `expect(judge({ deadlineAt: Date.now() - 1 })).toBe("expired");\n`,
    `const serverNow = () => new Date(Date.now() - 5 * 60_000);\nexpect(serverNow()).toBeDefined();\n`,
    "console.log(`prepared in ${Date.now() - started} ms`);\n",
    `const openMs = Date.now() - opened;\nconsole.log(JSON.stringify({ openMs }));\n`,
    `const fps = () => Math.round((frames * 1000) / (Date.now() - t0));\nconsole.log(fps());\n`,
    "const finished = Date.now();\nconsole.log(`took ${finished - started} ms`);\nexpect(new Date(finished)).toBeDefined();\n",
    `const finished = Date.now();\nexpect(isExpired({ expiry: finished - 60_000 })).toBe(true);\nexpect(finished - 60_000).toBeLessThan(finished);\n`,
    `const deadline = Date.now() + 5000;\nwhile (Date.now() < deadline) await tick();\nawait wait(deadline - Date.now());\nexpect(done).toBe(true);\n`,
    `expect(clock.now() - begin).toBe(1000);\n`,
    `const performance = fakeClock;\nconst started = performance.now();\nexpect(performance.now() - started).toBe(1000);\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(await lint(code, place, elapsedRules), [], code);
});

test("code outside tests may assert elapsed time", async () => {
  for (const place of [
    "scripts/lint-sample.mjs",
    "scripts/live/lint-sample.mjs",
  ])
    assert.deepEqual(
      await lint(
        `assert.ok(Date.now() - started < 5000);\n`,
        place,
        elapsedRules
      ),
      [],
      place
    );
});

const hoistedRules = ["tests/hoisted-state-at-call"];
const hoistedHead = `import { vi } from "vitest";\nconst state = vi.hoisted(() => ({ seen: [], fails: undefined, release: undefined }));\n`;
const mocked = (double) =>
  `${hoistedHead}vi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n  ${double}\n  return { ...real, open: double };\n});\n`;

test("a module double may not look up state the tests swap after an await or in a callback that runs later", async () => {
  // 모양마다 걸리는 칸 참조의 수(다른 경로로 통과하지 않게 정확히 센다).
  const late = {
    "a read after an await": [
      `const double = async (file) => {\n  const handle = await real.open(file);\n  if (state.fails) throw state.fails;\n  return handle;\n};`,
      2,
    ],
    "a write after an await": [
      `const double = async (file) => {\n  const handle = await real.open(file);\n  state.seen.push(file);\n  return handle;\n};`,
      1,
    ],
    "a string property after an await": [
      `const double = async (file) => {\n  const handle = await real.open(file);\n  state["seen"].push(file);\n  return handle;\n};`,
      1,
    ],
    // 실행 순서로는 그 분기가 던지고 끝나도 글의 차례로 본다: 맞는 모양은 첫 await 전에 모두 잡기 하나다.
    "a read after an await in a branch that throws": [
      `const double = async (file) => {\n  if (file === "x") {\n    await real.open(file);\n    throw new Error("x");\n  }\n  state.seen.push(file);\n  return real.open(file);\n};`,
      1,
    ],
    "a read in a loop that awaits": [
      `const double = async (files) => {\n  for (const file of files) {\n    state.seen.push(file);\n    await real.open(file);\n  }\n};`,
      1,
    ],
    "a read after for await": [
      `const double = async (files) => {\n  for await (const file of files) void file;\n  return state.fails;\n};`,
      1,
    ],
    "a close callback": [
      `const double = (server, done) => server.close((error) => done(state.fails ?? error));`,
      1,
    ],
    "a then callback": [
      `const double = (file) => real.open(file).then((handle) => {\n  state.seen.push(file);\n  return handle;\n});`,
      1,
    ],
    "a Promise executor": [
      `const double = (file) => new Promise((resolve) => {\n  state.release = resolve;\n});`,
      1,
    ],
    "an array callback": [
      `const double = (files) => files.filter((file) => state.seen.includes(file));`,
      1,
    ],
    "an alias of the state": [
      `const kept = state;\n  const double = async (file) => {\n  const handle = await real.open(file);\n  kept.seen.push(file);\n  return handle;\n};`,
      1,
    ],
    "an alias assigned later": [
      `let kept;\n  kept = state;\n  const double = async (file) => {\n  const handle = await real.open(file);\n  kept.seen.push(file);\n  return handle;\n};`,
      1,
    ],
    "an alias taken inside the double": [
      `const double = async (file) => {\n  let kept;\n  kept = state;\n  const handle = await real.open(file);\n  kept.seen.push(file);\n  return handle;\n};`,
      1,
    ],
    "a helper called after an await": [
      `const fault = () => state.fails;\n  const double = async (file) => {\n  const handle = await real.open(file);\n  if (fault()) throw new Error("x");\n  return handle;\n};`,
      1,
    ],
    "a helper defined and called after an await": [
      `const double = async (file) => {\n  const handle = await real.open(file);\n  const later = () => state.seen.push(file);\n  later();\n  return handle;\n};`,
      1,
    ],
    "a helper passed by name as a callback": [
      `const record = (handle) => {\n    state.seen.push(handle);\n    return handle;\n  };\n  const double = (file) => real.open(file).then(record);`,
      1,
    ],
    "a callback wrapped in vi.fn": [
      `const double = (file) => real.open(file).then(vi.fn((handle) => {\n  state.seen.push(handle);\n  return handle;\n}));`,
      1,
    ],
    "a named vi.fn passed as a callback": [
      `const record = vi.fn((handle) => state.seen.push(handle));\n  const double = (file) => real.open(file).then(record);`,
      1,
    ],
    // 아는 모양만 통과한다: 아래는 모두 짚는다.
    "a read inside the awaited call": [
      `const double = async (file) => {\n  const handle = await real.open(state.seen.at(-1) ?? file);\n  return handle;\n};`,
      1,
    ],
    "a double returned by a double": [
      `const double = (file) => {\n  const handle = { read: async () => {\n    state.seen.push(file);\n    return real.readFile(file);\n  } };\n  return handle;\n};`,
      1,
    ],
    "a double wrapped in vi.fn": [
      `const double = vi.fn(async (file) => {\n  const { seen } = state;\n  const handle = await real.open(file);\n  seen.push(file);\n  return handle;\n});`,
      1,
    ],
    "a double given to mockImplementation": [
      `const double = vi.fn().mockImplementation(async (file) => {\n  const { fails } = state;\n  await real.open(file);\n  if (fails) throw fails;\n});`,
      1,
    ],
    "an inner function a maker returns, reading after its await": [
      `const wrap = (call) => async (...args) => {\n  const result = await call(...args);\n  if (state.fails) throw state.fails;\n  return result;\n};\n  const double = wrap(real.open);`,
      2,
    ],
    // 만드는 함수를 대역 안에서 부르면(결과를 건네지 않음) 그 안쪽 함수는 대역이 아니다.
    "an inner function a maker returns inside a double": [
      `const wrap = (call) => async (...args) => {\n  const { fails } = state;\n  const result = await call(...args);\n  if (fails) throw fails;\n  return result;\n};\n  const double = async (file) => wrap(real.open)(file);`,
      1,
    ],
    "a method of an object passed as an argument": [
      `const double = () => new Proxy({}, { get() {\n  const { fails } = state;\n  return fails;\n} });`,
      1,
    ],
    "a method of a named object passed as an argument": [
      `const sink = { write(chunk) {\n  state.seen.push(chunk);\n} };\n  const double = () => new Proxy({}, sink);`,
      1,
    ],
    "a helper called before the first await": [
      `const fault = () => state.fails;\n  const double = async (file) => {\n  const failure = fault();\n  const handle = await real.open(file);\n  if (failure) throw failure;\n  return handle;\n};`,
      1,
    ],
    "an alias of a helper": [
      `const fault = () => state.fails;\n  const later = fault;\n  const double = async (file) => {\n  await real.open(file);\n  return later();\n};`,
      1,
    ],
    "a helper in an object property": [
      `const helpers = { fault: () => state.fails };\n  const double = async (file) => {\n  await real.open(file);\n  return helpers.fault();\n};`,
      1,
    ],
    "a class method another method calls": [
      `class Server {\n  async close() {\n    await work();\n    return this.check();\n  }\n  check() {\n    return state.fails;\n  }\n}\n  const double = () => new Server();`,
      1,
    ],
    "a helper wrapped in vi.fn": [
      `const fault = vi.fn(() => state.fails);\n  const double = async (file) => {\n  await real.open(file);\n  return fault();\n};`,
      1,
    ],
    "the state handed on as a value": [
      `const pick = (source) => () => source.fails;\n  const double = async (file) => {\n  const fail = pick(state);\n  await real.open(file);\n  return fail();\n};`,
      1,
    ],
    "a generator double": [
      `const double = async function* (folder) {\n  const { seen } = state;\n  seen.push(folder);\n  yield folder;\n};`,
      1,
    ],
  };
  for (const [shape, [double, count]] of Object.entries(late))
    for (const place of testPlaces)
      await reportedAs(
        mocked(double),
        place,
        hoistedRules,
        times(count, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: ${shape}`
      );
  const fs = `vi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n`;
  const otherState = {
    "a destructured hoisted declaration": [
      `import { vi } from "vitest";\nconst { faults } = vi.hoisted(() => ({ faults: { open: undefined } }));\n${fs}  const open = async (file) => {\n    const handle = await real.open(file);\n    if (faults.open) throw faults.open;\n    return handle;\n  };\n  return { ...real, open };\n});\n`,
      2,
    ],
    "a module let binding": [
      `import { vi } from "vitest";\nlet race;\n${fs}  const rename = async (from, to) => {\n    await real.rename(from, to);\n    await race?.afterRename?.(from, to);\n  };\n  return { ...real, rename };\n});\n`,
      1,
    ],
    "a module let container": [
      `import { vi } from "vitest";\nlet faults = { open: undefined };\n${fs}  const open = async (file) => {\n    const handle = await real.open(file);\n    if (faults.open) throw faults.open;\n    return handle;\n  };\n  return { ...real, open };\n});\n`,
      2,
    ],
    "a module const container": [
      `import { vi } from "vitest";\nconst faults = { open: undefined };\n${fs}  const open = async (file) => {\n    const handle = await real.open(file);\n    if (faults.open) throw faults.open;\n    return handle;\n  };\n  return { ...real, open };\n});\n`,
      2,
    ],
    "a module mock function": [
      `import { vi } from "vitest";\nconst hook = vi.fn();\n${fs}  const open = async (file) => {\n    const handle = await real.open(file);\n    hook(file);\n    return handle;\n  };\n  return { ...real, open };\n});\n`,
      1,
    ],
    "a helper at module scope": [
      `import { vi } from "vitest";\nconst state = vi.hoisted(() => ({ fails: undefined }));\nfunction fault() {\n  return state.fails;\n}\n${fs}  const open = async (file) => {\n    const handle = await real.open(file);\n    if (fault()) throw new Error("x");\n    return handle;\n  };\n  return { ...real, open };\n});\n`,
      1,
    ],
    // 모듈 범위 도움이 자기 안에서 await 뒤나 콜백에서 칸을 읽으면, 대역이 첫 await 전에 불러도 늦다.
    "a module helper reading after its own await": [
      `import { vi } from "vitest";\nconst state = vi.hoisted(() => ({ seen: [] }));\nasync function record(file) {\n  await work();\n  state.seen.push(file);\n}\n${fs}  const open = async (file) => {\n    await record(file);\n    return real.open(file);\n  };\n  return { ...real, open };\n});\n`,
      1,
    ],
    "a module helper reading in its own callback": [
      `import { vi } from "vitest";\nconst state = vi.hoisted(() => ({ fails: undefined }));\nfunction closeWith(server, done) {\n  server.close((error) => done(state.fails ?? error));\n}\n${fs}  const createServer = (...args) => {\n    const server = real.createServer(...args);\n    return { close: (done) => closeWith(server, done) };\n  };\n  return { ...real, createServer };\n});\n`,
      1,
    ],
    "a named callback inside a module helper": [
      `import { vi } from "vitest";\nconst state = vi.hoisted(() => ({ fails: undefined }));\nfunction closeWith(server, done) {\n  const onClose = (error) => done(state.fails ?? error);\n  server.close(onClose);\n}\n${fs}  const createServer = (...args) => {\n    const server = real.createServer(...args);\n    return { close: (done) => closeWith(server, done) };\n  };\n  return { ...real, createServer };\n});\n`,
      1,
    ],
    "a local function called after a module helper's await": [
      `import { vi } from "vitest";\nconst state = vi.hoisted(() => ({ seen: [] }));\nasync function record(file) {\n  const push = () => state.seen.push(file);\n  await work();\n  push();\n}\n${fs}  const open = async (file) => {\n    await record(file);\n    return real.open(file);\n  };\n  return { ...real, open };\n});\n`,
      1,
    ],
    "a module function the factory returns": [
      `${hoistedHead}async function open(file) {\n  await work();\n  state.seen.push(file);\n}\nvi.mock("node:fs/promises", () => open);\n`,
      1,
    ],
    "a module function in the returned object": [
      `${hoistedHead}async function open(file) {\n  await work();\n  state.seen.push(file);\n}\nvi.mock("node:fs/promises", async (importOriginal) => ({ ...(await importOriginal()), open }));\n`,
      1,
    ],
    "a module function returned through another variable": [
      `${hoistedHead}async function open(file) {\n  await work();\n  state.seen.push(file);\n}\nvi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n  const doubled = open;\n  return { ...real, open: doubled };\n});\n`,
      1,
    ],
    "a factory declared outside the call": [
      `${hoistedHead}const factory = async (importOriginal) => {\n  const real = await importOriginal();\n  return { ...real, open: async (file) => {\n    await real.open(file);\n    state.seen.push(file);\n  } };\n};\nvi.mock("node:fs/promises", factory);\n`,
      1,
      "factory",
    ],
    "a module helper reached through a module function": [
      `${hoistedHead}async function helper(file) {\n  await work();\n  state.seen.push(file);\n}\nasync function open(file) {\n  return helper(file);\n}\nvi.mock("node:fs/promises", () => ({ open }));\n`,
      1,
    ],
    "a module alias of a module function": [
      `${hoistedHead}async function open(file) {\n  await work();\n  state.seen.push(file);\n}\nconst impl = open;\nvi.mock("node:fs/promises", () => ({ open: impl }));\n`,
      1,
    ],
    "vi.doMock": [
      `${hoistedHead}vi.doMock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n  const open = async (file) => {\n    const handle = await real.open(file);\n    state.seen.push(file);\n    return handle;\n  };\n  return { ...real, open };\n});\n`,
      1,
    ],
  };
  for (const [shape, [code, count, kind = "late"]] of Object.entries(
    otherState
  ))
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        hoistedRules,
        times(count, diagnostic("tests/hoisted-state-at-call", kind)),
        `${place}: ${shape}`
      );
  const supportHead = `export const faults = { fails: undefined };\n`;
  const supportCases = {
    "a double an exported maker hands over, reading after its await": [
      `${supportHead}export function lateDouble(real) {\n  return {\n    ...real,\n    open: async (file) => {\n      const handle = await real.open(file);\n      if (faults.fails) throw faults.fails;\n      return handle;\n    },\n  };\n}\n`,
      2,
    ],
    "a double an exported maker hands over, taking first": [
      `${supportHead}export function takingDouble(real) {\n  return {\n    ...real,\n    open: async (file) => {\n      const { fails } = faults;\n      const handle = await real.open(file);\n      if (fails) throw fails;\n      return handle;\n    },\n  };\n}\n`,
      0,
    ],
    "a callback an exported function registers": [
      `${supportHead}export function watching(emitter) {\n  emitter.on("close", () => {\n    if (faults.fails) throw faults.fails;\n  });\n}\n`,
      2,
    ],
    "an exported helper the tests call": [
      `${supportHead}export function failWith(error) {\n  faults.fails = error;\n}\n`,
      0,
    ],
    "a factory handing its work to an imported maker": [
      `import { vi } from "vitest";\nvi.mock("node:fs/promises", async (importOriginal) => (await import("./lint-sample-shared.ts")).lateDouble(await importOriginal()));\n`,
      0,
    ],
  };
  for (const place of testPlaces)
    for (const [shape, [code, count]] of Object.entries(supportCases))
      await reportedAs(
        code,
        place,
        hoistedRules,
        times(count, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: ${shape}`
      );
  for (const place of testPlaces) {
    const head = `import { vi } from "vitest";\n`;
    const kitHere = (body) =>
      `${head}const faults = vi.hoisted(() => ({ fails: undefined }));\nconst kit = { ${body} };\nvi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n  return {\n    ...real,\n    open: async (file) => {\n      const { current } = kit;\n      const handle = await real.open(file);\n      if (current()) throw new Error("failed");\n      return handle;\n    },\n  };\n});\n`;
    await reportedAs(
      kitHere("current: () => faults.fails"),
      place,
      hoistedRules,
      times(1, diagnostic("tests/hoisted-state-at-call", "late")),
      `${place}: a kit's function in the same file`
    );
    assert.deepEqual(
      await lint(kitHere("current: () => undefined"), place, hoistedRules),
      [],
      `${place}: a kit's function that reads no state`
    );
  }
  const hoistedLocal = `import { vi } from "vitest";\nconst queries = vi.hoisted(() => {\n  let held = false;\n  return {\n    hold: () => {\n      held = true;\n    },\n    query: async () => {\n      if (!held) return;\n      held = false;\n    },\n  };\n});\nvi.mock("m", async () => ({ run: async () => {\n  const { query } = queries;\n  await query();\n} }));\n`;
  for (const place of testPlaces)
    await reportedAs(
      hoistedLocal,
      place,
      hoistedRules,
      times(3, diagnostic("tests/hoisted-state-at-call", "late")),
      `${place}: hoisted locals read in its functions`
    );
  const wrapped = {
    "a container under as": `import { vi } from "vitest";\nconst made = [] as string[];\n${fs}  const mkdtemp = async (prefix: string) => {\n    const folder = await real.mkdtemp(prefix);\n    made.push(folder);\n    return folder;\n  };\n  return { ...real, mkdtemp };\n});\n`,
    "an awaited hoisted value": `import { vi } from "vitest";\nconst state = await vi.hoisted(async () => ({ made: [] as string[] }));\n${fs}  const mkdtemp = async (prefix: string) => {\n    const folder = await real.mkdtemp(prefix);\n    state.made.push(folder);\n    return folder;\n  };\n  return { ...real, mkdtemp };\n});\n`,
  };
  for (const [shape, code] of Object.entries(wrapped))
    for (const place of testPlaces.filter((each) => each.endsWith(".ts")))
      await reportedAs(
        code,
        place,
        hoistedRules,
        times(1, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: ${shape}`
      );
});

test("the look that beforeCall makes is judged as the body of the double it makes", async () => {
  const shared = `const { beforeCall } = await import("@babojubot/contracts/testing");\n  `;
  const other = `const { beforeCall } = await import("./own-doubles.ts");\n  `;
  const seen = `([file]) => {\n    state.seen.push(file);\n  }`;
  /** @satisfies {Record<string, [string, number]>} */
  const looks = {
    "state taken when it is called": [
      `${shared}const double = beforeCall(real.open, ${seen});`,
      0,
    ],
    "a look handed over in place": [
      `${shared}const double = { open: beforeCall(real.open, ${seen}) };`,
      0,
    ],
    "state read by work the look leaves behind": [
      `${shared}const double = beforeCall(real.open, ([file]) => {\n    queueMicrotask(() => {\n      state.seen.push(file);\n    });\n  });`,
      1,
    ],
    "state read after an await": [
      `${shared}const double = beforeCall(real.open, async ([file]) => {\n    await real.open(file);\n    state.seen.push(file);\n  });`,
      1,
    ],
    "state read by the function put in the real one's place": [
      `${shared}const double = beforeCall(async (file) => {\n    await real.open(file);\n    state.seen.push(file);\n  }, () => undefined);`,
      1,
    ],
    "a function of another file with the same name": [
      `${other}const double = beforeCall(real.open, ${seen});`,
      1,
    ],
  };
  for (const [shape, [double, count]] of Object.entries(looks))
    for (const place of testPlaces)
      await reportedAs(
        mocked(double),
        place,
        hoistedRules,
        times(count, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: ${shape}`
      );
});

test("what a Proxy does when it is called is judged as the body of the double, and its other traps are not", async () => {
  const taking = `async (target, receiver, args) => {\n    const { seen } = state;\n    const handle = await Reflect.apply(target, receiver, args);\n    seen.push(handle);\n    return handle;\n  }`;
  const late = `async (target, receiver, args) => {\n    const handle = await Reflect.apply(target, receiver, args);\n    state.seen.push(handle);\n    return handle;\n  }`;
  /** @satisfies {Record<string, [string, number]>} */
  const proxies = {
    "state taken before the first await": [
      `const double = new Proxy(real.open, { apply: ${taking} });`,
      0,
    ],
    "state read by a method": [
      `const double = new Proxy(real.open, { apply(target, receiver, args) {\n    state.seen.push(args[0]);\n    return Reflect.apply(target, receiver, args);\n  } });`,
      0,
    ],
    "a function given by name": [
      `const opening = ${taking};\n  const double = new Proxy(real.open, { apply: opening });`,
      0,
    ],
    "a maker's Proxy": [
      `const wrap = (call) => new Proxy(call, { apply: ${taking} });\n  const double = wrap(real.open);`,
      0,
    ],
    "state read after an await": [
      `const double = new Proxy(real.open, { apply: ${late} });`,
      1,
    ],
    "state read after an await by a function given by name": [
      `const opening = ${late};\n  const double = new Proxy(real.open, { apply: opening });`,
      1,
    ],
    "state read by work the call leaves behind": [
      `const double = new Proxy(real.open, { apply(target, receiver, args) {\n    queueMicrotask(() => {\n      state.seen.push(args[0]);\n    });\n    return Reflect.apply(target, receiver, args);\n  } });`,
      1,
    ],
    "state read by another trap beside it": [
      `const double = new Proxy(real.open, { apply: ${taking}, get() {\n    return state.fails;\n  } });`,
      1,
    ],
    "a function under another trap's name": [
      `const double = new Proxy(real.open, { apply: ${taking}, construct: { apply: ${taking} } });`,
      1,
    ],
    "a target that has an apply": [
      `const double = new Proxy({ apply: ${taking} }, {});`,
      1,
    ],
    "another Proxy than the global one": [
      `const { Proxy } = await import("./own-proxy.ts");\n  const double = new Proxy(real.open, { apply: ${taking} });`,
      1,
    ],
  };
  for (const [shape, [double, count]] of Object.entries(proxies))
    for (const place of testPlaces)
      await reportedAs(
        mocked(double),
        place,
        hoistedRules,
        times(count, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: ${shape}`
      );
});

test("a module double may take the state the tests swap before its first await and use only what it took", async () => {
  const allowed = {
    "taking before the first await": `const double = async (file) => {\n  const { seen, fails } = state;\n  const handle = await real.open(file);\n  seen.push(file);\n  if (fails) throw fails;\n  return handle;\n};`,
    "a synchronous double": `const double = (file) => {\n  state.seen.push(file);\n  if (state.fails) throw state.fails;\n  return real.open(file);\n};`,
    "a callback that uses what was taken": `const double = (server, done) => {\n  const failure = state.fails;\n  return server.close((error) => done(failure ?? error));\n};`,
    "Promise.withResolvers instead of an executor": `const double = (file) => {\n  const { promise, resolve } = Promise.withResolvers();\n  state.release = resolve;\n  return promise.then(() => real.open(file));\n};`,
    // 만드는 함수가 돌려준 안쪽 함수가 첫 await 전에 잡는 모양은 공용 `swapAfter`·`failingNet`과 같다.
    "an inner function a maker returns, taking first": `const wrap = (call) => async (...args) => {\n  const { fails } = state;\n  const result = await call(...args);\n  if (fails) throw fails;\n  return result;\n};\n  const double = wrap(real.open);`,
    "a method of a class the factory hands over": `class Server {\n  close(done) {\n    const failure = state.fails;\n    return done(failure);\n  }\n}\n  const double = () => new Server();`,
  };
  for (const [shape, double] of Object.entries(allowed))
    for (const place of testPlaces)
      assert.deepEqual(
        await lint(mocked(double), place, hoistedRules),
        [],
        `${place}: ${shape}`
      );
  // 시험 본문·hook은 대역이 아니다(본문의 늦은 일은 본문이 기다린다).
  const outside = `${hoistedHead}afterEach(async () => {\n  await settle();\n  state.seen = [];\n});\nit("reads", async () => {\n  await work();\n  expect(state.seen).toEqual([]);\n});\n`;
  // 건네는 const 객체의 속성에 담은 대역(`watched[name] = 대역`)과, 모듈 범위 함수를 factory가 돌려주는 객체에 넣은 대역.
  const handedOverShapes = [
    `${hoistedHead}vi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n  const watched = {};\n  for (const name of ["open", "stat"])\n    watched[name] = async (file) => {\n      const { seen } = state;\n      const result = await real[name](file);\n      seen.push(file);\n      return result;\n    };\n  return { ...real, ...watched };\n});\n`,
    `${hoistedHead}async function open(file) {\n  const { seen } = state;\n  await work();\n  seen.push(file);\n}\nvi.mock("node:fs/promises", async (importOriginal) => ({ ...(await importOriginal()), open }));\n`,
  ];
  for (const place of testPlaces)
    for (const code of handedOverShapes)
      assert.deepEqual(
        await lint(code, place, hoistedRules),
        [],
        `${place}: ${code}`
      );
  const hoistedForTests = `import { vi } from "vitest";\nconst counter = vi.hoisted(() => {\n  let count = 0;\n  count += 1;\n  return { next: () => ++count };\n});\nvi.mock("m", async () => ({ run: () => 1 }));\nit("counts", () => {\n  expect(counter.next()).toBe(2);\n});\n`;
  for (const place of testPlaces)
    assert.deepEqual(
      await lint(hoistedForTests, place, hoistedRules),
      [],
      `${place}: hoisted locals used only by tests`
    );
  // 바인딩을 바꿔 끼우는 let 칸은 쓸 멤버를 지역 값으로 잡으면 그것을 잡은 것이다. 바뀔 수 있는 값을 통째로 지역 별칭으로 담는 것은
  // 같은 값이라(제자리에서 바뀌면 늦은 읽기가 다음 시험 값을 본다) 걸린다.
  const takenLet = `import { vi } from "vitest";\nlet race;\nvi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n  const rename = async (from, to) => {\n    const afterRename = race?.afterRename;\n    await real.rename(from, to);\n    await afterRename?.(from, to);\n  };\n  return { ...real, rename };\n});\n`;
  const aliasedContainer = mocked(
    `const double = async (file) => {\n  const kept = state;\n  const handle = await real.open(file);\n  kept.seen.push(file);\n  return handle;\n};`
  );
  for (const place of testPlaces) {
    assert.deepEqual(
      await lint(takenLet, place, hoistedRules),
      [],
      `${place}: a let taken as a local value`
    );
    await reportedAs(
      aliasedContainer,
      place,
      hoistedRules,
      times(1, diagnostic("tests/hoisted-state-at-call", "late")),
      `${place}: a container aliased inside the double`
    );
  }
  const helperInBody = `import { vi } from "vitest";\nconst state = vi.hoisted(() => ({ seen: [] }));\nasync function record(file) {\n  await work();\n  state.seen.push(file);\n}\nvi.mock("node:fs/promises", async (importOriginal) => ({ ...(await importOriginal()) }));\nit("records", async () => {\n  await record("a");\n});\n`;
  for (const place of testPlaces)
    assert.deepEqual(
      await lint(helperInBody, place, hoistedRules),
      [],
      `${place}: a late helper called only from a test body`
    );
  // 모듈 범위의 const 값(그릇이 아닌 것: 글자·함수)은 시험이 바꿔 끼우지 않는다.
  const constants = `import { vi } from "vitest";\nconst prefix = "babojubot-";\nconst label = (file) => prefix + file;\nvi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n  const open = async (file) => {\n    const handle = await real.open(file);\n    return label(prefix + file) ? handle : handle;\n  };\n  return { ...real, open };\n});\n`;
  for (const place of testPlaces)
    assert.deepEqual(
      await lint(constants, place, hoistedRules),
      [],
      `${place}: constants`
    );
  const local = mocked(
    `const double = async (file) => {\n  const state = { seen: [] };\n  await real.open(file);\n  state.seen.push(file);\n};`
  );
  for (const place of testPlaces)
    for (const code of [outside, local])
      assert.deepEqual(
        await lint(code, place, hoistedRules),
        [],
        `${place}: ${code}`
      );
});

const waitRules = ["tests/no-fixed-time-wait"];

const fakePrograms = [
  "packages/runtime/test-fixtures/replay.mjs",
  "scripts/fixtures/lint-sample.mjs",
];
test("test code and the fake programs it starts may not wait a fixed time", async () => {
  const waits = {
    "an awaited sleep": `await new Promise((resolve) => setTimeout(resolve, 50));\n`,
    "a timer that only calls resolve": `await new Promise((r) => setTimeout(() => r(), 50));\n`,
    "a timer block that only calls resolve": `await new Promise((r) => {\n  setTimeout(() => {\n    r();\n  }, 50);\n});\n`,
    "a sleep chained with then": `const sent = new Promise((r) => setTimeout(r, 1000)).then(() => send());\nawait sent;\n`,
    "a sleep helper": `const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));\nawait sleep(50);\n`,
    "a sleep between checks": `while (!done()) await new Promise((r) => setTimeout(r, 10));\n`,
    "timers/promises": `import { setTimeout } from "node:timers/promises";\nawait setTimeout(50);\n`,
    "timers/promises under another name": `import { setTimeout as sleep } from "timers/promises";\nawait sleep(50);\n`,
    "the timers/promises scheduler": `import { scheduler } from "node:timers/promises";\nawait scheduler.wait(50);\n`,
    "timers/promises from a dynamic import": `const { setTimeout: sleep } = await import("node:timers/promises");\nawait sleep(50);\n`,
    "timers/promises from require": `const { setTimeout: sleep } = require("node:timers/promises");\nawait sleep(50);\n`,
    // timers/promises의 setInterval은 지연마다 값을 내므로 지연을 기다리는 함수다(Node 문서).
    "a const alias of timers/promises setTimeout": `import { setTimeout as original } from "node:timers/promises";\nconst wait = original;\nawait wait(50);\n`,
    "scheduler.wait taken apart": `import { scheduler } from "node:timers/promises";\nconst { wait } = scheduler;\nawait wait(50);\n`,
    "a timers/promises interval": `import { setInterval } from "node:timers/promises";\nfor await (const _ of setInterval(50)) break;\n`,
    "setTimeout from node:timers under another name": `import { setTimeout as later } from "node:timers";\nawait new Promise((resolve) => later(resolve, 50));\n`,
    waitForTimeout: `await page.waitForTimeout(300);\n`,
    // 시계가 이겨도 기다림이 성공으로 끝나, 기다리던 일이 없어도 시험이 이어진다.
    "a race a timer can win": `await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2000))]);\n`,
    "a race a timer wins with a marker": `const timedOut = new Promise((resolve) => setTimeout(() => resolve(undefined), 1000));\nawait Promise.race([exit, timedOut]);\n`,
    // 경주에서는 차례 하나로도 이긴다.
    "a race a zero timer can win": `await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 0))]);\n`,
    "a race a timer without a delay can win": `await Promise.any([ready, new Promise((resolve) => setTimeout(resolve))]);\n`,
    "a race setImmediate wins with a marker": `const late = new Promise((resolve) => setImmediate(() => resolve("late")));\nawait Promise.race([ready, late]);\n`,
    "a race nextTick wins with a marker": `await Promise.race([ready, new Promise((resolve) => process.nextTick(resolve, "late"))]);\n`,
    "a race a microtask wins with a marker": `await Promise.race([ready, new Promise((resolve) => queueMicrotask(resolve)).then(() => "late")]);\n`,
    "a race a timers/promises turn can win": `import { setImmediate } from "node:timers/promises";\nawait Promise.race([ready, setImmediate("late")]);\n`,
    "a race a turn can win among contenders kept in a const": `import { setImmediate } from "node:timers/promises";\nconst contenders = [ready, setImmediate("late")];\nawait Promise.race(contenders);\n`,
    "a race over a second name of the kept contenders": `const contenders = [ready, new Promise((resolve) => setTimeout(resolve, 0))];\nconst all = contenders;\nawait Promise.any(all);\n`,
    "a timer that stops listening and then resolves": `await new Promise((resolve) => {\n  source.once("ready", resolve);\n  setTimeout(() => {\n    source.off("ready", resolve);\n    resolve();\n  }, 1000);\n});\n`,
    "a late answer made by a timer": `const check = () => new Promise((resolve) => setTimeout(() => resolve(unavailable), 100));\nawait check();\n`,
    "a late answer given on through a timer": `await new Promise((resolve, reject) => setTimeout(() => route.fulfill({ response }).then(resolve, reject), 50));\n`,
    "a timer that checks again until it resolves": `await new Promise((resolve) => {\n  const poll = () => (done() ? resolve() : setTimeout(poll, 50));\n  poll();\n});\n`,
    "an interval that checks again until it resolves": `await new Promise((resolve) => {\n  const timer = setInterval(() => {\n    if (!done()) return;\n    clearInterval(timer);\n    resolve();\n  }, 50);\n});\n`,
  };
  for (const [shape, code] of Object.entries(waits))
    for (const place of [...testPlaces, ...fakePrograms])
      await reportedAs(
        code,
        place,
        waitRules,
        [diagnostic("tests/no-fixed-time-wait", "fixed")],
        `${place}: ${shape}`
      );
});

test("test code may use timers that announce a failure, do the work of a fake or come from a clock", async () => {
  const allowed = [
    `await new Promise((resolve) => clock.setTimeout(resolve, 1000));\n`,
    `const { setTimeout } = clock;\nawait new Promise((resolve) => setTimeout(resolve, 1000));\n`,
    // 실패를 알리는 상한은 기다림을 성공으로 끝내지 않는다.
    `await Promise.race([work, new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 5000))]);\n`,
    `const deadline = setTimeout(() => child.kill(), 20_000);\nclearTimeout(deadline);\n`,
    `await new Promise((resolve, reject) => {\n  const settle = (end) => {\n    clearTimeout(timer);\n    end();\n  };\n  const fail = (error) => settle(() => reject(error));\n  const timer = setTimeout(() => fail(new Error("no line")), 1000);\n  lines.once("line", (text) => settle(() => resolve(text)));\n});\n`,
    // 실패를 알리는 상한이 듣기를 떼는 것은 성공으로 끝내는 것이 아니다.
    ...["off", "removeListener", "removeEventListener"].map(
      (detach) =>
        `await new Promise((resolve, reject) => {\n  source.once("ready", resolve);\n  setTimeout(() => {\n    source.${detach}("ready", resolve);\n    reject(new Error("not ready"));\n  }, 1000);\n});\n`
    ),
    // 시험이 아니라 가짜 프로그램·서버가 하는 일: 되풀이해 쓰기, 끝의 상한, 살아 있기, 늦은 끝.
    `const write = () => {\n  append(file, "x");\n  setTimeout(write, 1);\n};\nsetTimeout(write, 1);\n`,
    `setTimeout(() => {\n  console.error("shutdown did not finish");\n  process.exit(1);\n}, 2000);\n`,
    `setTimeout(() => process.exit(stop.exitCode), stop.lingerMs);\n`,
    `setInterval(() => {}, 1000);\n`,
    // 쓰는 중인 글: 콜백이 아직 없는 타이머에서도 끝까지 판정한다.
    `await new Promise((resolve) => {\n  setInterval();\n  ready.then(resolve);\n});\n`,
    `setTimeout(() => res.end("late"), 50);\n`,
    // 화면이 그린 프레임을 받는다.
    `await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(() => requestAnimationFrame(() => resolve()), 0))));\n`,
    // 모두 기다리는 조합에서는 차례가 이기지 않고, 경주에서도 실패만 알리면 상한이다.
    `await Promise.all([ready, new Promise((resolve) => setImmediate(resolve))]);\n`,
    `await Promise.race([ready, new Promise((_, reject) => setImmediate(() => reject(new Error("late"))))]);\n`,
    // 배열을 이름에 담아도 같다.
    `const both = [ready, new Promise((resolve) => setImmediate(resolve))];\nawait Promise.all(both);\n`,
    // 서로를 가리키는 이름에서도 끝까지 판정한다.
    `const one = new Promise((resolve) => setImmediate(resolve)).then(() => two);\nconst two = one;\n`,
    `const list = [new Promise((resolve) => setImmediate(resolve)).then(() => list)];\n`,
    `import { setTimeout as later } from "./elsewhere.mjs";\nawait later(50);\nawait page.waitForURL("/");\n`,
    `import { setTimeout } from "node:timers/promises";\nexport async function run(setTimeout) {\n  await setTimeout(50);\n}\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(await lint(code, place, waitRules), [], code);
});

test("code outside tests may wait a fixed time", async () => {
  for (const place of [
    "scripts/lint-sample.mjs",
    "scripts/live/lint-sample.mjs",
  ])
    assert.deepEqual(
      await lint(
        `await new Promise((resolve) => setTimeout(resolve, 50));\n`,
        place,
        waitRules
      ),
      [],
      place
    );
});

test("test code may not abort after a fixed time or count event loop turns as the end of the work", async () => {
  /** @type {Record<string, [string, string, number?]>} */
  const ordered = {
    "an abort timer": [`setTimeout(() => cancel.abort(), 50);\n`, "abortAfter"],
    "an abort timer block with a reason": [
      `setTimeout(() => {\n  stop.abort(new Error("stop"));\n}, 100);\n`,
      "abortAfter",
    ],
    "an abort timer with a variable delay": [
      `setTimeout(() => controller.abort(), delay);\n`,
      "abortAfter",
    ],
    "a counted zero timer": [
      `for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));\n`,
      "turns",
    ],
    "a counted timer without a delay": [
      `for (let i = 0; i < 2; i++) await new Promise((r) => setTimeout(() => r()));\n`,
      "turns",
    ],
    "a counted setImmediate block": [
      `for (let i = 0; i < 3; i++) {\n  await new Promise((resolve) => setImmediate(resolve));\n}\n`,
      "turns",
    ],
    "counted microtasks": [
      `for (const _ of [1, 2]) await Promise.resolve();\nfor (let i = 0; i < 2; i++) await new Promise((r) => queueMicrotask(r));\nfor (let i = 0; i < 2; i++) await new Promise((r) => process.nextTick(r));\n`,
      "turns",
      3,
    ],
    "a counted setImmediate under another name": [
      `import { setImmediate as soon } from "node:timers";\nfor (let i = 0; i < 3; i++) await new Promise((resolve) => soon(resolve));\n`,
      "turns",
    ],
    "counted timers/promises turns": [
      `import { setImmediate as soon, scheduler } from "node:timers/promises";\nfor (let i = 0; i < 3; i++) await soon();\nawait scheduler.yield();\nawait scheduler.yield();\n`,
      "turns",
      2,
    ],
  };
  for (const [shape, [code, kind, count = 1]] of Object.entries(ordered))
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        waitRules,
        times(count, diagnostic("tests/no-fixed-time-wait", kind)),
        `${place}: ${shape}`
      );
  // 한 반복은 한 번만 알린다.
  const microtasks = ordered["counted microtasks"];
  assert.ok(microtasks, "no counted microtasks case");
  await reportedAs(
    microtasks[0],
    testPlaces[0],
    waitRules,
    times(3, diagnostic("tests/no-fixed-time-wait", "turns")),
    "counted microtasks"
  );
});

test("test code may abort on a signal, keep an abort timer as a bound and repeat work that is not a turn", async () => {
  const allowed = [
    `await waiting;\ncancel.abort();\nentered.then(() => stop.abort());\n`,
    `const deadline = setTimeout(() => cancel.abort(), 5000);\nclearTimeout(deadline);\n`,
    // 차례가 아닌 일을 기다리는 반복.
    `for (const item of items) await handle(item);\nfor (let i = 0; i < 3; i++) await server.release();\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(await lint(code, place, waitRules), [], code);
});

test("test code may not reach a fixed wait or counted turns through a computed name, a counting while or a kept options object", async () => {
  /** @type {Record<string, [string, string]>} */
  const found = {
    "a computed waitForTimeout": [
      `await page["waitForTimeout"](300);\n`,
      "fixed",
    ],
    "a counting while": [
      `let turn = 0;\nwhile (turn < 3) {\n  await Promise.resolve();\n  turn++;\n}\n`,
      "turns",
    ],
    "a counting while in its condition": [
      `let left = 3;\nwhile (left-- > 0) await new Promise((r) => setImmediate(r));\n`,
      "turns",
    ],
    "a counting do-while": [
      `let turn = 0;\ndo {\n  await new Promise((r) => setTimeout(r, 0));\n  turn += 1;\n} while (turn < 2);\n`,
      "turns",
    ],
    "an options object kept in a const": [
      `const options = { signal: AbortSignal.timeout(200) };\nawait expect(start(options)).rejects.toMatchObject({ name: "TimeoutError" });\n`,
      "abortAfter",
    ],
    "a counter that breaks an endless loop": [
      `let turn = 0;\nwhile (true) {\n  await Promise.resolve();\n  if (++turn > 3) break;\n}\n`,
      "turns",
    ],
    // 조건을 보아도 기다리는 사건이 아니라 차례를 돈다.
    "turns until a condition holds": [
      `while (!closed) await new Promise((r) => setImmediate(r));\n`,
      "turns",
    ],
    "turns in a do-while until a condition holds": [
      `do await new Promise((r) => setTimeout(r, 0));\nwhile (scheduled > 0);\n`,
      "turns",
    ],
    "turns in an endless loop until a condition holds": [
      `for (;;) {\n  await new Promise((r) => setImmediate(r));\n  if (done()) break;\n}\n`,
      "turns",
    ],
    "nothing awaited in a row": [`await null;\nawait undefined;\n`, "turns"],
    "turns counted with for…in": [
      `for (const _ in { a: 1, b: 2 }) await Promise.resolve();\n`,
      "turns",
    ],
  };
  for (const [shape, [code, kind]] of Object.entries(found))
    for (const place of testPlaces)
      assert.deepEqual(
        await idsOf(code, place, waitRules),
        [diagnostic("tests/no-fixed-time-wait", kind)],
        `${place}: ${shape}`
      );
});

const locatorRules = ["tests/no-page-wide-locator"];

// E2E는 타입 정보로 페이지를 가리므로 있는 E2E 파일 자리를 빌린다.
const e2ePlaces = [
  "apps/web/e2e/home.spec.ts",
  "apps/web/e2e/support/organization.ts",
];
const e2eHead = `import type { BrowserContext, Locator, Page } from "@playwright/test";\ndeclare const page: Page;\ndeclare const context: BrowserContext;\ndeclare const area: Locator;\nconst other = await context.newPage();\nexport {};\n`;

test("an E2E may not search the whole page by text or pick by position among page-wide or same-name matches", async () => {
  /** @type {Record<string, [string, string]>} */
  const found = {
    "page text": [`await page.getByText("대기").click();\n`, "pageText"],
    "page text through a computed name": [
      `await page["getByText"]("대기").click();\n`,
      "pageText",
    ],
    "another tab's text": [
      `await other.getByText("조직이 일시정지 중입니다").isVisible();\n`,
      "pageText",
    ],
    "page text in an or": [
      `await area.or(page.getByText("실패")).waitFor();\n`,
      "pageText",
    ],
    "page role first": [
      `await page.getByRole("link", { name: "설정" }).first().click();\n`,
      "pagePosition",
    ],
    "page filter last": [
      `await page.getByRole("status").filter({ hasText: "불러오는 중" }).last().waitFor();\n`,
      "pagePosition",
    ],
    "page locator nth": [
      `await page.locator("[data-author]").nth(1).click();\n`,
      "pagePosition",
    ],
    "a page locator kept in a const": [
      `const links = page.getByRole("link");\nawait links.first().click();\n`,
      "pagePosition",
    ],
    "a page locator given a second name": [
      `const rows = page.getByRole("row");\nconst visible = rows;\nawait visible.first().click();\n`,
      "pagePosition",
    ],
    "a named match given a second name": [
      `const done = area.getByRole("row").filter({ hasText: "완료" });\nconst visible = done;\nawait visible.first().click();\n`,
      "namePosition",
    ],
    "a page locator kept and narrowed through consts": [
      `const links = page.getByTestId("run");\nconst done = links.filter({ has: page.locator("time") });\nawait done.nth(1).click();\n`,
      "pagePosition",
    ],
    // 자기 이름이나 서로를 다시 쓰는 초기값도 끝까지 판정한다.
    "a const made from its own name": [
      `const rows = page.getByRole("row");\n{\n  const rows = rows.filter({ hasText: "a" });\n  await rows.nth(1).click();\n}\n`,
      "namePosition",
    ],
    "two consts made from each other": [
      `const some = rest.filter({ hasText: "a" });\nconst rest = some.and(page.locator("a"));\nawait rest.first().click();\n`,
      "namePosition",
    ],
    "area text kept in a const": [
      `const done = area.getByText("실행 시도 완료");\nawait done.first().waitFor();\n`,
      "namePosition",
    ],
    "area text first": [
      `await area.getByText("실행 시도 완료").first().waitFor();\n`,
      "namePosition",
    ],
    "area named role nth": [
      `await area.getByRole("button", { name: "취소" }).nth(1).click();\n`,
      "namePosition",
    ],
    "area label last": [
      `await area.getByLabel("제목").last().fill("x");\n`,
      "namePosition",
    ],
    "a text filter then first": [
      `await area.getByRole("listitem").filter({ hasText: "완료" }).first().click();\n`,
      "namePosition",
    ],
    "an and after a named match": [
      `await area.getByRole("link", { name: /^실행 시도/ }).and(area.locator("a")).first().click();\n`,
      "namePosition",
    ],
  };
  for (const [shape, [code, kind]] of Object.entries(found))
    for (const place of e2ePlaces)
      await reportedAs(
        e2eHead + code,
        place,
        locatorRules,
        [diagnostic("tests/no-page-wide-locator", kind)],
        `${place}: ${shape}`
      );
});

/** 이름이 `owner`인 Playwright 형의 값을 `held`로 받아 쓰는 표기들. 형 이름만 보면 놓친다. */
const heldAs = (owner, member, use) => {
  const declared = (type) => `declare const held: ${type};\n${use}`;
  return Object.entries({
    "a value that may be absent": declared(`${owner} | undefined`),
    "a narrowed type": declared(`Pick<${owner}, "${member}">`),
    "a widened type": declared(`${owner} & { label: string }`),
    "one of two types": declared(`${owner} | { ${member}: () => Locator }`),
    "a type parameter": `export const run = async <T extends ${owner}>(held: T) => {\n  ${use}};\n`,
    "a value of unknown shape": declared("any"),
  });
};

test("an E2E search of the page is found by what declares the method, not by the name of its type", async () => {
  const text = `await held?.getByText("대기").click();\n`;
  const position = `await held?.getByRole("link").first().click();\n`;
  for (const place of e2ePlaces) {
    for (const [shape, code] of heldAs("Page", "getByText", text))
      await reportedAs(
        e2eHead + code,
        place,
        locatorRules,
        [diagnostic("tests/no-page-wide-locator", "pageText")],
        `${place}: ${shape}`
      );
    for (const [shape, code] of heldAs("Page", "getByRole", position))
      await reportedAs(
        e2eHead + code,
        place,
        locatorRules,
        [diagnostic("tests/no-page-wide-locator", "pagePosition")],
        `${place}: ${shape}`
      );
    assert.deepEqual(
      await idsOf(
        `import type { Locator } from "@playwright/test";\ntype Page = { getByText: (text: string) => Locator };\ndeclare const held: Page;\nexport {};\n${text}`,
        place,
        locatorRules
      ),
      [],
      `${place}: another type named Page`
    );
  }
});

test("an E2E may find areas on the page, search inside them, pick list items by order and wait for either of two", async () => {
  const allowed = [
    `const map = page.getByRole("region", { name: "연구 지도" });\nawait map.getByText("연구 문제").click();\nawait page.getByRole("dialog", { name: "새 연구 조직" }).getByLabel("조직 이름").fill("x");\n`,
    `await page.getByRole("button", { name: "저장" }).click();\nawait page.getByLabel("Lead에게 보낼 메시지").fill("x");\nawait page.getByTestId("run-stop-reason").waitFor();\n`,
    `await other.getByRole("main").getByText("찾을 수 없는 승인 요청").waitFor();\n`,
    // 이름 없는 목록 항목을 순서로 고르는 것은 순서 확인이다.
    `const rows = area.getByRole("row");\nawait rows.nth(1).click();\nawait area.getByRole("listitem").first().waitFor();\nawait area.locator("[data-date]").last().hover();\n`,
    `await page.getByRole("region", { name: "최근 실행 시도" }).getByRole("link").first().click();\n`,
    // 둘 중 먼저 뜨는 것을 기다린다(Playwright 문서의 관용 표현).
    `await area.or(page.getByRole("alert")).first().waitFor();\n`,
    `const links = area.getByRole("link");\nconst recent = links.filter({ has: page.locator("time") });\nawait recent.first().click();\n`,
    // 서로를 가리키기만 하는 이름은 무엇을 찾았는지 알 수 없다. 끝까지 판정하는지만 본다.
    `const some = rest;\nconst rest = some;\nawait rest.first().click();\n`,
    // 나중에 바뀔 수 있는 이름은 처음 값으로 판정하지 않는다.
    `let links = page.getByRole("link");\nlinks = area.getByRole("link");\nawait links.first().click();\n`,
  ];
  for (const code of allowed)
    for (const place of e2ePlaces) {
      assert.deepEqual(
        await lint(e2eHead + code, place, locatorRules),
        [],
        code
      );
    }
});

test("code outside the E2E may search a whole page", async () => {
  for (const place of [
    "apps/server/test/lint-sample.test.ts",
    "scripts/lint-sample.test.mjs",
    "scripts/live/lint-sample.mjs",
  ])
    assert.deepEqual(
      await lint(
        `await page.getByText("대기").first().click();\n`,
        place,
        locatorRules
      ),
      [],
      place
    );
});

const finallyRules = ["tests/no-cleanup-in-finally"];

test("test code may not wait or call a failing cleanup in finally", async () => {
  const awaited = {
    "one awaited close": `try {\n  check();\n} finally {\n  await server.close();\n}\n`,
    "cleanups one after another": `try {\n  check();\n} finally {\n  await stopMain(child);\n  await removeFolder(home);\n}\n`,
    "a guarded close": `try {\n  check();\n} finally {\n  if (child) await killHard(child);\n}\n`,
    "a close in a loop": `try {\n  check();\n} finally {\n  for (const child of children) await killHard(child);\n}\n`,
    // 끝나기만 하는 기다림과 실패를 삼키는 기다림도 같은 모양이라, 실패할 수 있는 새 정리가 이 모양을 따라 한다.
    "a wait that only ends": `try {\n  check();\n} finally {\n  await new Promise((resolve) => server.close(resolve));\n}\n`,
    "a swallowed close": `try {\n  check();\n} finally {\n  await client.end().catch(() => {});\n}\n`,
    "a close inside a nested try": `try {\n  check();\n} finally {\n  try {\n    await server.close();\n  } catch (error) {\n    failures.push(error);\n  }\n}\n`,
    "for await": `try {\n  check();\n} finally {\n  for await (const line of lines) handle(line);\n}\n`,
    "a fixture's cleanup": `const fixture = async ({}, use) => {\n  const server = await start();\n  try {\n    await use(server.url);\n  } finally {\n    await server.stop();\n  }\n};\nexport { fixture };\n`,
  };
  const thrown = {
    "process.kill": `try {\n  check();\n} finally {\n  process.kill(pid, "SIGKILL");\n}\n`,
    // 살아 있는지 확인해도 그 사이에 끝날 수 있다.
    "a checked process.kill": `try {\n  check();\n} finally {\n  if (alive(pid)) process.kill(pid, "SIGKILL");\n}\n`,
    "fs.rmSync": `import fs from "node:fs";\ntry {\n  check();\n} finally {\n  fs.rmSync("link", { force: true });\n}\n`,
    chmodSync: `import { chmodSync } from "node:fs";\ntry {\n  check();\n} finally {\n  chmodSync("dir", 0o700);\n}\n`,
  };
  /** @type {Array<[string, Record<string, string>]>} */
  const kinds = [
    ["awaited", awaited],
    ["thrown", thrown],
  ];
  for (const [kind, shapes] of kinds)
    for (const [shape, code] of Object.entries(shapes))
      for (const place of testPlaces)
        await reportedAs(
          code,
          place,
          finallyRules,
          [diagnostic("tests/no-cleanup-in-finally", kind)],
          `${place}: ${shape}`
        );
});

test("test code may release without waiting in finally and register cleanups where it takes a resource", async () => {
  const allowed = [
    `try {\n  await check();\n} finally {\n  clearTimeout(timer);\n  warn.mockRestore();\n  gate.open();\n  vi.useRealTimers();\n}\n`,
    `try {\n  await check();\n} catch (error) {\n  await report(error);\n}\n`,
    `try {\n  check();\n} finally {\n  try {\n    process.kill(pid, "SIGKILL");\n  } catch (error) {\n    if (error.code !== "ESRCH") failures.push(error);\n  }\n}\n`,
    `const server = await owner.within(owner.acquire(start, (each) => each.close(), "the server"), "SERVER");\nawait check(server);\n`,
    `import { ownedTest } from "@babojubot/process/owned-test";\nownedTest("a", "quick", async (owner) => {\n  const child = owner.ownChild(() => spawn());\n  await check(child);\n});\n`,
    `process.kill(pid, "SIGKILL");\nfs.rmSync("file", { force: true });\nawait work().finally(() => clearTimeout(timer));\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(await lint(code, place, finallyRules), [], code);
});

test("code outside tests may wait in finally", async () => {
  for (const place of [
    "scripts/lint-sample.mjs",
    "scripts/live/lint-sample.mjs",
    "packages/runtime/test-fixtures/lint-sample.mjs",
  ])
    assert.deepEqual(
      await lint(
        `try {\n  check();\n} finally {\n  await server.close();\n  process.kill(pid, "SIGKILL");\n}\n`,
        place,
        finallyRules
      ),
      [],
      place
    );
});

const skippedCleanupRules = ["tests/no-skipped-cleanup"];

/** 형으로 판정하는 규칙은 디스크에 있는 시험 파일 자리에서만 돈다. */
const onDiskPlaces = Object.freeze([
  "apps/server/test/main.test.ts",
  "apps/web/e2e/support/organization.ts",
  "packages/db/src/client.test.ts",
  "scripts/ci-job-failures.test.mjs",
]);
const onDiskTypeScript = onDiskPlaces.filter((place) => place.endsWith(".ts"));
const registration = diagnostic("tests/no-skipped-cleanup", "registration");

test("test code may not register a runner's cleanup hook", async () => {
  /** @type {Record<string, [code: string, places?: readonly string[]]>} */
  const shapes = {
    "one close in a hook": [`afterEach(() => server.close());\n`],
    "a Vitest hook under another name": [
      `import { afterAll as done } from "vitest";\ndone(clean);\n`,
    ],
    "a hook kept in a constant": [
      `import * as runner from "vitest";\nconst done = runner.afterAll;\ndone(clean);\n`,
    ],
    "a test's own finish hook": [
      `import { onTestFinished } from "vitest";\nonTestFinished(() => server.close());\n`,
    ],
    "a node:test hook under another name": [
      `import { after as atEnd } from "node:test";\natEnd(clean);\n`,
    ],
    "node:test's default export": [
      `import nodeTest from "node:test";\nnodeTest.after(clean);\n`,
    ],
    "a Playwright test a support file re-exports": [
      `import { test } from "./fixture.ts";\ntest.afterAll(clean);\n`,
    ],
    "a test extended in the same file": [
      `import { test as base } from "@playwright/test";\nconst settingsTest = base.extend({});\nsettingsTest.afterEach(clean);\n`,
    ],
    // Vitest는 준비 hook이 돌려준 함수를 정리로 부른다.
    "a cleanup a setup hook returns": [
      `import { beforeEach } from "vitest";\nbeforeEach(() => () => server.close());\n`,
    ],
    "a cleanup an async setup hook returns after its work": [
      `import { beforeAll } from "vitest";\nbeforeAll(async () => {\n  await server.listen();\n  return async () => {\n    await server.close();\n  };\n});\n`,
    ],
    "a cleanup a named setup returns on one path": [
      `import { beforeEach } from "vitest";\nconst arm = () => {\n  if (ready) return undefined;\n  return () => server.close();\n};\nbeforeEach(arm);\n`,
    ],
    "the suite's own close returned before each test": [
      `import { beforeEach } from "vitest";\nimport { runSuiteSetup } from "@babojubot/process/testing";\nbeforeEach(() => runSuiteSetup(async () => {}));\n`,
      onDiskTypeScript,
    ],
    // 등록을 도움 함수에 두어도, 그 함수가 받은 러너 문맥의 형으로 알아본다.
    "the context a node:test body receives": [
      `import { test } from "node:test";\ntest("closes", (t) => {\n  t.after(() => server.close());\n});\n`,
    ],
    "a context taken apart": [
      `import { test } from "node:test";\ntest("closes", ({ after: atEnd }) => {\n  atEnd(() => server.close());\n});\n`,
    ],
    "a helper given the runner's context": [
      `import type { TestContext } from "node:test";\nexport const closing = (t: TestContext) => t.after(clean);\n`,
      onDiskTypeScript,
    ],
    "the finish hook of a Vitest context": [
      `import { it } from "vitest";\nit("closes", ({ onTestFinished }) => {\n  onTestFinished(() => {});\n});\n`,
      ["packages/db/src/client.test.ts"],
    ],
  };
  for (const [shape, [code, places = onDiskPlaces]] of Object.entries(shapes))
    for (const place of places)
      await reportedAs(
        code,
        place,
        skippedCleanupRules,
        [registration],
        `${place}: ${shape}`
      );
});

ownedTest(
  "only the adapter that closes the owner's round registers a cleanup hook",
  "quick",
  async (owner) => {
    // 형 정보는 마지막으로 검사한 글을 그 파일의 내용으로 삼으므로, 다른 시험이 가져오는 이 파일에는 실제 내용을 준다.
    const { file: adapter, code } = await sourceOf(
      owner,
      new URL("../packages/process/src/test-folders.ts", import.meta.url)
    );
    await reportedAs(code, adapter, skippedCleanupRules, []);
    await reportedAs(
      code,
      "packages/db/src/client.test.ts",
      skippedCleanupRules,
      [registration]
    );
  }
);

const fixtureOf = (body) =>
  `import { test as base } from "@playwright/test";\nexport const test = base.extend({\n  servers: async ({ page }, use) => {\n    await use(page);\n${body}  },\n});\n`;

test("a fixture may not stop at the first failing cleanup", async () => {
  /** @type {Record<string, [string, "skipped" | "caught"]>} */
  const shapes = {
    "two closes one after another": [
      fixtureOf(`    await server?.close();\n    await model?.close();\n`),
      "skipped",
    ],
    "a list of cleanups in a loop": [
      fixtureOf(
        `    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();\n`
      ),
      "skipped",
    ],
    "Promises that each close a server, in a loop": [
      fixtureOf(
        `    for (const server of servers)\n      await new Promise((resolve, reject) =>\n        server.close((error) => (error ? reject(error) : resolve()))\n      );\n`
      ),
      "skipped",
    ],
    "a folder removal before another removal": [
      fixtureOf(
        `    await removeFolder(root);\n    await Promise.all(attempts.map((dir) => removeFolder(dir)));\n`
      ),
      "skipped",
    ],
    "a close before a later wait": [
      fixtureOf(`    await gate?.close();\n    await settle();\n`),
      "skipped",
    ],
    "two closes in one try": [
      fixtureOf(
        `    try {\n      await server.close();\n      await model.close();\n    } catch (error) {\n      failures.push(error);\n    }\n`
      ),
      "caught",
    ],
    "a try around the whole loop": [
      fixtureOf(
        `    try {\n      for (const server of servers) await server.close();\n    } catch (error) {\n      failures.push(error);\n    }\n`
      ),
      "caught",
    ],
    "a later close nested in the same try": [
      fixtureOf(
        `    try {\n      await server.close();\n      if (model) {\n        await model.close();\n      }\n    } catch (error) {\n      failures.push(error);\n    }\n`
      ),
      "caught",
    ],
    "a fixture given with options": [
      `import { test as base } from "@playwright/test";\nexport const test = base.extend({\n  servers: [\n    async ({ page }, provide) => {\n      await provide(page);\n      await server.close();\n      await model.close();\n    },\n    { auto: true },\n  ],\n});\n`,
      "skipped",
    ],
  };
  for (const [shape, [code, kind]] of Object.entries(shapes))
    for (const place of onDiskPlaces)
      await reportedAs(
        code,
        place,
        skippedCleanupRules,
        [diagnostic("tests/no-skipped-cleanup", kind)],
        `${place}: ${shape}`
      );
});

test("cleanup goes through the owner, and a fixture may try every step or chain the steps that depend on each other", async () => {
  const allowed = [
    `owner.own(() => server.close(), "the server");\n`,
    `import { beforeEach } from "vitest";\nbeforeEach(() => owner.restore(() => double.reset(), "the double reset"));\n`,
    // 파일 전체의 자원: 준비가 돌려준 닫기를 러너가 끝에 부른다.
    `import { beforeAll } from "vitest";\nimport { runSuiteSetup } from "@babojubot/process/testing";\nbeforeAll(() => runSuiteSetup((owner) => share.prepare(owner)));\n`,
    // 함수가 아닌 값을 돌려주는 준비는 정리를 등록하지 않는다.
    `import { beforeEach } from "vitest";\nbeforeEach(() => [1, 2].length);\n`,
    // 이름이 같은 다른 함수는 러너의 등록이 아니다.
    `const after = (run) => run();\nafter(() => server.close());\n`,
    `import { afterAll } from "./schedule.ts";\nafterAll(() => server.close());\n`,
    `const flow = { after: (run) => run() };\nflow.after(() => server.close());\n`,
    fixtureOf(
      `    await attemptAll([() => server.close(), () => model.close()]);\n`
    ),
    // 그 폴더를 쓰는 서버를 끈 뒤에 지운다. 끄기가 실패하면 폴더를 남긴다. 폴더 지우기는 출처(공용 removeFolder)로 알아본다.
    `import { removeFolder } from "@babojubot/process/remove-folder";\n${fixtureOf(`    await server.close();\n    if (root) await removeFolder(root);\n`)}`,
    `import { removeFolder } from "@babojubot/process/remove-folder";\n${fixtureOf(`    try {\n      await server.stop();\n      await removeFolder(root);\n    } catch (error) {\n      failures.push(error);\n    }\n`)}`,
    fixtureOf(
      `    for (const server of servers)\n      try {\n        await server.close();\n      } catch (error) {\n        failures.push(error);\n      }\n    report(failures);\n`
    ),
    // 정리가 아닌 기다림과 정리 하나.
    fixtureOf(
      `    await Promise.all(preparations.splice(0));\n    await server?.close();\n`
    ),
    // 서로 다른 갈래의 정리는 한 번에 하나만 돈다.
    fixtureOf(
      `    if (remote) await remote.close();\n    else await local.close();\n`
    ),
    // return 뒤의 정리는 앞 정리와 이어지지 않는다.
    fixtureOf(
      `    if (shared) {\n      await shared.close();\n      return;\n    }\n    await own.close();\n`
    ),
    // `use` 앞의 정리는 준비의 일부다. 뒤에서는 실패를 모아 차례로 시도한다(apps/web/e2e/support/shared-settings.ts).
    `import { test as base } from "@playwright/test";\nexport const test = base.extend({\n  settings: async ({ page }, use) => {\n    await server.close();\n    await use(page);\n    for (const gate of gates) await attempt(gate.settle);\n    await attempt(() => restore(page));\n  },\n});\n`,
    // Playwright가 아닌 extend의 함수는 fixture가 아니다.
    `const schema = base.extend({\n  parse: async (value, use) => {\n    await use(value);\n    await a.close();\n    await b.close();\n  },\n});\n`,
  ];
  for (const code of allowed)
    for (const place of onDiskPlaces)
      assert.deepEqual(
        await idsOf(code, place, skippedCleanupRules),
        [],
        `${place}: ${code}`
      );
});

const closeErrorRules = ["tests/no-ignored-close-error"];

test("test code may not fulfil a Promise with the error of a Node server's close", async () => {
  const dropped = diagnostic("tests/no-ignored-close-error", "dropped");
  /** @type {Record<string, [code: string, places?: readonly string[], count?: number]>} */
  const shapes = {
    // 열리지 않았거나 이미 닫힌 서버면 오류 객체로 이행한다.
    "resolve given to close": [
      `import { createServer } from "node:net";\nconst server = createServer();\nawait new Promise((resolve) => server.close(resolve));\n`,
    ],
    "a callback that drops the error": [
      `import http from "node:http";\nconst server = http.createServer();\nawait new Promise((r) => server.close(() => r()));\n`,
    ],
    "a server a function returns": [
      `import http from "node:http";\nasync function occupy() {\n  const server = http.createServer();\n  return { server };\n}\nconst listener = await occupy();\nawait new Promise((resolve) => listener.server.close(resolve));\n`,
    ],
    // net.Server를 이어받는 다른 서버 모듈(tls·http2)도 같은 close 계약이다.
    "a tls server": [
      `import tls from "node:tls";\nconst server = tls.createServer({});\nawait new Promise((resolve) => server.close(resolve));\n`,
    ],
    "a renamed http2 server": [
      `import { createSecureServer as secure } from "node:http2";\nconst server = secure({});\nawait new Promise((resolve) => server.close(resolve));\n`,
    ],
    "a parameter typed as a server": [
      `import net from "node:net";\nexport const closing = (probe: net.Server) =>\n  new Promise<void>((resolve) => probe.close(() => resolve()));\n`,
      onDiskTypeScript,
    ],
    // 만든 곳이 이 파일에 없어도 같은 판정이다: 획득의 놓기가 받은 서버, 도움이 돌려준 서버.
    "a server the owner hands to its release": [
      `import http from "node:http";\nimport { testFolders } from "@babojubot/process/testing";\nconst owner = testFolders({ tier: "quick" });\nowner.acquire(\n  async () => http.createServer(),\n  (created) => new Promise<void>((resolve) => created.close(() => resolve()))\n);\n`,
      ["packages/db/src/client.test.ts"],
    ],
    "servers from typed lists": [
      `import http from "node:http";\nimport type { Server } from "node:net";\nconst servers: http.Server[] = [];\nconst wires: { server: Server }[] = [];\nfor (const wire of wires.splice(0)) await new Promise((resolve) => wire.server.close(resolve));\nvoid servers.map((server) => () => new Promise((resolve) => server.close(resolve)));\n`,
      onDiskTypeScript,
      2,
    ],
  };
  for (const [
    shape,
    [code, places = onDiskPlaces, count = 1],
  ] of Object.entries(shapes))
    for (const place of places)
      await reportedAs(
        code,
        place,
        closeErrorRules,
        times(count, dropped),
        `${place}: ${shape}`
      );
});

test("test code may reject with a close error and leave other close callbacks alone", async () => {
  const allowed = [
    `import http from "node:http";\nconst server = http.createServer();\nawait new Promise((resolve, reject) =>\n  server.close((error) => (error ? reject(error) : resolve()))\n);\n`,
    `import http from "node:http";\nconst server = http.createServer();\nawait new Promise((resolve) =>\n  server.close((error) => {\n    if (error) failures.push(error);\n    resolve();\n  })\n);\n`,
    // Node 서버의 close가 아닌 것: 성공만 알리는 close(dgram 소켓), 이름이 같은 다른 값.
    `import dgram from "node:dgram";\nconst socket = dgram.createSocket("udp4");\nawait new Promise((resolve) => socket.close(resolve));\n`,
    `const watcher = { close: (done) => done() };\nconst tls = { createServer: () => watcher };\nconst server = tls.createServer();\nawait new Promise((resolve) => server.close(resolve));\n`,
  ];
  for (const code of allowed)
    for (const place of onDiskPlaces)
      assert.deepEqual(
        await idsOf(code, place, closeErrorRules),
        [],
        `${place}: ${code}`
      );
});

test("product code may not fulfil a Promise with the error of a Node server's close", async () => {
  const shapes = [
    `import { createServer } from "node:net";\nconst server = createServer();\nawait new Promise((resolve) => server.close(resolve));\n`,
    `import http from "node:http";\nexport const stopping = (server: http.Server) =>\n  new Promise<void>((resolve) => server.close(() => resolve()));\n`,
  ];
  for (const code of shapes)
    for (const place of productPlaces)
      await reportedAs(
        code,
        place,
        closeErrorRules,
        [diagnostic("tests/no-ignored-close-error", "dropped")],
        `${place}: ${code}`
      );
  for (const place of productPlaces)
    assert.deepEqual(
      await idsOf(
        `import http from "node:http";\nexport const stopping = (server: http.Server) =>\n  new Promise<void>((resolve, reject) =>\n    server.close((error) => (error ? reject(error) : resolve()))\n  );\n`,
        place,
        closeErrorRules
      ),
      [],
      place
    );
});

test("scripts and fake programs may chain cleanups and ignore close errors", async () => {
  for (const place of [
    "scripts/lint-sample.mjs",
    "scripts/live/lint-sample.mjs",
    "packages/runtime/test-fixtures/lint-sample.mjs",
  ]) {
    const messages = await lint(
      `import http from "node:http";\nafterEach(async () => {\n  await a.close();\n  await b.close();\n});\nconst server = http.createServer();\nawait new Promise((resolve) => server.close(resolve));\n`,
      place,
      [...skippedCleanupRules, ...closeErrorRules]
    );
    assert.deepEqual(messages, [], place);
  }
});

const undeclaredSkipRules = ["tests/no-undeclared-skip"];

test("test code may skip a test only by declaring what it needs", async () => {
  const body = `async () => {\n  await save();\n}`;
  const shapes = {
    "Vitest it.skipIf": `import { it } from "vitest";\nit.skipIf(process.platform === "win32")("saves", ${body});\n`,
    "Vitest describe.runIf": `import { describe } from "vitest";\ndescribe.runIf(linux)("saving", () => {});\n`,
    "Vitest it.skipIf over cases": `import { it } from "vitest";\nit.skipIf(windows).each([1])("saves %i", ${body});\n`,
    "a skipping test kept under a name": `import { it } from "vitest";\nconst posix = windows ? it.skip : it;\nposix("saves", ${body});\n`,
    "a skip taken out of the test function": `import { it } from "vitest";\nconst { skip } = it;\nskip("saves", ${body});\n`,
    "a Vitest skip option": `import { it } from "vitest";\nit("saves", { skip: windows }, ${body});\n`,
    "a Vitest skip option kept in a const": `import { it } from "vitest";\nconst options = { skip: windows };\nit("saves", options, ${body});\n`,
    "the Vitest context's skip": `import { it } from "vitest";\nit("saves", async (context) => {\n  if (windows) context.skip("later");\n  await save();\n});\n`,
    "a node:test skip option": `import { test } from "node:test";\ntest("saves", { skip: "later" }, ${body});\n`,
    "node:test describe.skip": `import { describe } from "node:test";\ndescribe.skip("saving", () => {});\n`,
    "the node:test context's skip": `import { test } from "node:test";\ntest("saves", async (t) => {\n  t.skip("later");\n});\n`,
    "a node:test subtest's skip option": `import { test } from "node:test";\ntest("saves", async (t) => {\n  await t.test("first", { skip: true }, ${body});\n});\n`,
    "an owned test's skip option": `import { ownedTest } from "@babojubot/process/owned-test";\nownedTest("saves", "quick", ${body}, { skip: "later" });\n`,
    "Playwright test.skip in the body": `import { test } from "@playwright/test";\ntest("saves", async () => {\n  test.skip(windows, "later");\n  await save();\n});\n`,
    "Playwright test.describe.skip": `import { test } from "@playwright/test";\ntest.describe.skip("saving", () => {});\n`,
  };
  for (const [shape, code] of Object.entries(shapes))
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        undeclaredSkipRules,
        [diagnostic("tests/no-undeclared-skip", "undeclared")],
        `${place}: ${shape}`
      );
});

test("test code may declare what a test needs and use other values named skip", async () => {
  const allowed = [
    `import { it } from "vitest";\nimport { needs } from "@babojubot/process/testing";\nit("saves", needs("fifo"), async () => {\n  await save();\n});\n`,
    `const row = { skip: true };\nreader.skip(3);\nexpect(row.skip).toBe(true);\n`,
    `import { it } from "vitest";\nit.each([{ skip: true }])("saves $skip", async ({ skip }) => {\n  await save(skip);\n});\n`,
    `import { test } from "node:test";\ntest("saves", async () => {\n  await save({ skip: true });\n});\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(await lint(code, place, undeclaredSkipRules), [], code);
});

test("only the declaring entries of the runners may skip, and every Playwright support file is checked", async () => {
  const code = `import { test } from "@playwright/test";\nexport const later = () => test.skip(true, "later");\n`;
  const ids = [diagnostic("tests/no-undeclared-skip", "undeclared")];
  assert.deepEqual(
    await idsOf(
      code,
      "apps/web/e2e/support/lint-sample.ts",
      undeclaredSkipRules
    ),
    ids
  );
  for (const entry of [
    "apps/web/e2e/support/needs.ts",
    "packages/process/src/vitest-needs-support.ts",
    "packages/process/src/owned-test-support.ts",
  ])
    assert.deepEqual(await lint(code, entry, undeclaredSkipRules), [], entry);
});

const expectedFailureRules = ["tests/no-expected-failure"];

test("test code may not mark a test as expected to fail", async () => {
  const shapes = {
    "Playwright test.fail in the body": `test("saves", async () => {\n  test.fail(true, "on purpose");\n  await save();\n});\n`,
    "Playwright test.fail declaring a test": `test.fail("saves", async () => {\n  await save();\n});\n`,
    "test.fail.only": `test.fail.only("saves", async () => {\n  await save();\n});\n`,
    "a test made by extend": `settingsTest.fail("saves", async () => {\n  await save();\n});\n`,
    "Vitest it.fails": `it.fails("saves", async () => {\n  await save();\n});\n`,
    "a test a workspace package extends": `import { settingsTest } from "@babojubot/process/testing";\nsettingsTest.fail("saves", async () => {\n  await save();\n});\n`,
    "Vitest it imported under another name": `import { it as check } from "vitest";\ncheck.fails("saves", async () => {\n  await save();\n});\n`,
  };
  for (const [shape, code] of Object.entries(shapes))
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        expectedFailureRules,
        [diagnostic("tests/no-expected-failure", "expected")],
        `${place}: ${shape}`
      );
});

test("test code may fail on purpose through other values and check a failure by its message", async () => {
  const allowed = [
    `import assert from "node:assert/strict";\nassert.fail("unexpectedly succeeded");\n`,
    `gate.fail();\nrun.fails = 1;\n`,
    `await expect(save()).rejects.toThrow("저장 실패");\n`,
    `test.skip(process.platform === "win32", "Windows에서는 막을 수 없다");\n`,
    `export function count(it) {\n  return it.fails;\n}\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(await lint(code, place, expectedFailureRules), [], code);
});

test("test code may not mark a test as unfinished", async () => {
  const shapes = {
    // node:test의 todo 시험은 실패해도 실행이 통과한다.
    "a node:test todo option": `import { test } from "node:test";\ntest("saves", { todo: true }, async () => {\n  await save();\n});\n`,
    "a node:test todo reason": `import { test } from "node:test";\ntest("saves", { todo: "later" }, async () => {\n  await save();\n});\n`,
    "a node:test describe todo": `import { describe } from "node:test";\ndescribe("saving", { todo: true }, () => {});\n`,
    "node:test test.todo": `import { test } from "node:test";\ntest.todo("saves", async () => {\n  await save();\n});\n`,
    "node:test it.todo under another name": `import { it as check } from "node:test";\ncheck.todo("saves", async () => {\n  await save();\n});\n`,
    "node:test t.todo()": `import { test } from "node:test";\ntest("saves", async (t) => {\n  t.todo("later");\n  await save();\n});\n`,
    "a node:test todo option kept in a const": `import { test } from "node:test";\nconst options = { todo: true };\ntest("saves", options, async () => {\n  await save();\n});\n`,
    "a node:test subtest todo option": `import { test } from "node:test";\ntest("saves", async (t) => {\n  await t.test("first", { todo: true }, async () => {\n    await save();\n  });\n});\n`,
    // Vitest·Playwright의 미완성 표시는 시험을 돌리지 않고 지나간다.
    "Vitest it.todo": `it.todo("saves");\n`,
    "Vitest test.todo imported": `import { test } from "vitest";\ntest.todo("saves");\n`,
    "Playwright test.fixme": `import { test } from "@playwright/test";\ntest.fixme("saves", async () => {\n  await save();\n});\n`,
    "Playwright test.fixme in the body": `import { test } from "@playwright/test";\ntest("saves", async () => {\n  test.fixme(true, "later");\n  await save();\n});\n`,
  };
  for (const [shape, code] of Object.entries(shapes))
    for (const place of testPlaces)
      assert.deepEqual(
        await idsOf(code, place, expectedFailureRules),
        [diagnostic("tests/no-expected-failure", "unfinished")],
        `${place}: ${shape}`
      );
  const allowed = [
    `import { test } from "node:test";\ntest("saves", { todo: false, timeout: 1000 }, async () => {\n  await save();\n});\n`,
    `const todo = [];\ntodo.push(1);\nexport function mark(t) {\n  return t.todo;\n}\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(
        await idsOf(code, place, expectedFailureRules),
        [],
        code
      );
});

const titleRules = ["tests/no-history-title"];

test("a test, group or step title may not carry work history", async () => {
  const shapes = {
    "an issue number in a test": `test("saves (#270)", async () => {\n  await save();\n});\n`,
    "a PR number in a group": `describe("saving (PR #132 SPEC-01)", () => {});\n`,
    "a review round": `it("saves after review round 2", async () => {\n  await save();\n});\n`,
    "this repository's own issue": `test("saves (babo-jeonguk/BaboJUBot#270)", async () => {\n  await save();\n});\n`,
    "this repository's issue URL": `test("saves as github.com/babo-jeonguk/BaboJUBot/issues/270 asks", async () => {\n  await save();\n});\n`,
    "a template title":
      "test(`saves ${name} (#270)`, async () => {\n  await save(name);\n});\n",
    "a test.each title": `it.each([1, 2])("stores %s (#159)", async (n) => {\n  await store(n);\n});\n`,
    "a describe.each title": `describe.each([1, 2])("store %s (#159)", () => {});\n`,
    "a skipIf title": `it.skipIf(process.platform === "win32")("saves (#209)", async () => {\n  await save();\n});\n`,
    "a Playwright serial group": `import { test } from "@playwright/test";\ntest.describe.serial("saving (#61)", () => {});\n`,
    "a Playwright step": `import { test } from "@playwright/test";\ntest("saves", async () => {\n  await test.step("open (#61)", async () => {\n    await open();\n  });\n});\n`,
    "a node:test title": `import { test } from "node:test";\ntest("saves (#270)", async () => {\n  await save();\n});\n`,
    "a test a workspace package extends": `import { settingsTest } from "@babojubot/process/testing";\nsettingsTest("saves (#270)", async () => {\n  await save();\n});\n`,
    "a tagged-template test.each":
      'it.each`\n  n\n  ${1}\n`("stores $n (#159)", async ({ n }) => {\n  await store(n);\n});\n',
    "a tagged-template describe.each":
      'describe.each`\n  n\n  ${1}\n`("store $n (#159)", () => {});\n',
    "a color of digits only": `test("paints #000", async () => {\n  await paint();\n});\n`,
    "an issue number after an interpolated repository":
      "test(`links ${owner}/${repo}#12`, async () => {\n  await link();\n});\n",
  };
  for (const [shape, code] of Object.entries(shapes))
    for (const place of testPlaces)
      assert.deepEqual(
        await idsOf(code, place, titleRules),
        [diagnostic("tests/no-history-title", "history")],
        `${place}: ${shape}`
      );
});

test("a test title may name a color, another repository's issue or a word starting with PR, and other calls may take numbers", async () => {
  const allowed = [
    `test("paints #fff over #1e1e1e", async () => {\n  await paint();\n});\n`,
    `test("works around nodejs/node#31110", async () => {\n  await open();\n});\n`,
    `describe("PRNG seeds", () => {});\n`,
    `test(name, async () => {\n  await save();\n});\n`,
    `await save("#270");\nexpect(label).toBe("PR #12");\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(await idsOf(code, place, titleRules), [], code);
});

test("the title rule does not see an issue number split by interpolation", async () => {
  const code = "test(`fixes #${n}`, async () => {\n  await fix(n);\n});\n";
  for (const place of testPlaces)
    assert.deepEqual(await idsOf(code, place, titleRules), [], place);
});

const stateRules = ["tests/no-state-between-tests"];

test("test code may not pass state from one test to another", async () => {
  const shared = {
    "a value one test sets and another reads": `let before;\ntest("changes", async () => {\n  before = await read();\n  await change();\n});\ntest("restores", async () => {\n  expect(await read()).toEqual(before);\n});\n`,
    "a value set inside a callback of a test": `let lateWrite;\ntest("sends", async ({ page }) => {\n  await page.route("**", (route) => {\n    lateWrite = send(route);\n  });\n});\ntest("waits", async () => {\n  await lateWrite;\n});\n`,
    "a describe-level value": `describe("outbox", () => {\n  let claim;\n  it("claims", async () => {\n    claim = await claimOne();\n  });\n  it("settles", async () => {\n    await settle(claim);\n  });\n});\n`,
    "a value that a beforeAll prepared and a test replaces": `let server;\nbeforeAll(async () => {\n  server = await start();\n});\nit("restarts", async () => {\n  server = await restart(server);\n});\nit("reads", async () => {\n  expect(await server.get()).toBe(1);\n});\n`,
    "test.each": `let last;\ntest.each([1, 2])("stores %s", async (n) => {\n  last = await store(n);\n});\ntest("reads", () => {\n  expect(last).toBe(2);\n});\n`,
    "a conditional test": `import { test } from "vitest";\nlet last;\ntest.skipIf(windows)("stores", async () => {\n  last = await store(1);\n});\ntest("reads", () => {\n  expect(last).toBe(1);\n});\n`,
    "a test with options after its body": `import { ownedTest } from "@babojubot/process/owned-test";\nlet last;\nownedTest("stores", "quick", async () => {\n  last = await store(1);\n}, { skip: false });\ntest("reads", () => {\n  expect(last).toBe(1);\n});\n`,
    "a tagged-template test.each":
      'let last;\ntest.each`\n  n\n  ${1}\n`("stores $n", async ({ n }) => {\n  last = await store(n);\n});\ntest("reads", () => {\n  expect(last).toBe(2);\n});\n',
    "test.for": `let last;\ntest.for([1, 2])("stores %s", async (n) => {\n  last = await store(n);\n});\ntest("reads", () => {\n  expect(last).toBe(2);\n});\n`,
    "an extended test's for": `import { holdsTest } from "./connect-failure-support.ts";\nlet last;\nholdsTest.for([1, 2])("stores %s", async (n, { holds }) => {\n  last = await store(n, holds);\n});\ntest("reads", () => {\n  expect(last).toBe(2);\n});\n`,
    "a made test's for": `import { holdingTest } from "./connect-failure-support.ts";\nconst holdsTest = holdingTest(owner);\nlet last;\nholdsTest.for([1, 2])("stores %s", async (n, { holds }) => {\n  last = await store(n, holds);\n});\ntest("reads", () => {\n  expect(last).toBe(2);\n});\n`,
  };
  const serial = {
    "serial mode": `test.describe.configure({ mode: "serial" });\ntest("a", () => {});\n`,
    "a serial group": `test.describe.serial("steps", () => {\n  test("a", () => {});\n});\n`,
  };
  /** @type {Array<[string, Record<string, string>]>} */
  const kinds = [
    ["shared", shared],
    ["serial", serial],
  ];
  for (const [kind, shapes] of kinds)
    for (const [shape, code] of Object.entries(shapes))
      for (const place of testPlaces)
        await reportedAs(
          code,
          place,
          stateRules,
          [diagnostic("tests/no-state-between-tests", kind)],
          `${place}: ${shape}`
        );
});

test("test code may not read an outer container whose contents another test changes", async () => {
  const changed = {
    "an array a test's callback adds to": `const released = [];\ntest("leaves", async () => {\n  await owner.acquire(async () => "held", async (value) => {\n    released.push(value);\n  });\n});\ntest("checks", () => {\n  expect(released).toEqual(["held"]);\n});\n`,
    "a describe-level array": `describe("owner", () => {\n  const released = [];\n  it("leaves", () => {\n    released.push("held");\n  });\n  it("checks", () => {\n    expect(released).toEqual(["held"]);\n  });\n});\n`,
    "a property a test sets": `const state = { last: undefined };\ntest("sets", () => {\n  state.last = 1;\n});\ntest("reads", () => {\n  expect(state.last).toBe(1);\n});\n`,
    "a property a test counts up": `const state = { calls: 0 };\ntest("counts", () => {\n  state.calls++;\n});\ntest("reads", () => {\n  expect(state.calls).toBe(1);\n});\n`,
    "a property a test deletes": `const state = { last: 1 };\ntest("deletes", () => {\n  delete state.last;\n});\ntest("reads", () => {\n  expect(state.last).toBeUndefined();\n});\n`,
    "a map a test fills": `const seen = new Map();\ntest("fills", () => {\n  seen.set("a", 1);\n});\ntest("reads", () => {\n  expect(seen.size).toBe(1);\n});\n`,
    // 얕게 얼린 그릇의 속성은 얼지 않았다.
    // 얼려도 Map·Set의 안 상태는 바뀐다: `new`로 만든 그릇은 얼려도 읽기 전용이 아니다.
    "a frozen map": `const seen = Object.freeze(new Map());\ntest("fills", () => {\n  seen.set("a", 1);\n});\ntest("reads", () => {\n  expect(seen.size).toBe(1);\n});\n`,
    "a property a destructuring sets": `const state = { last: 0 };\ntest("sets", () => {\n  [state.last] = [1];\n});\ntest("reads", () => {\n  expect(state.last).toBe(1);\n});\n`,
    "a property an object pattern sets": `const state = { last: 0 };\ntest("sets", () => {\n  ({ value: state.last } = { value: 1 });\n});\ntest("reads", () => {\n  expect(state.last).toBe(1);\n});\n`,
    "a property a loop sets": `const state = { last: 0 };\ntest("sets", () => {\n  for (state.last of [1, 2]) use(state.last);\n});\ntest("reads", () => {\n  expect(state.last).toBe(2);\n});\n`,
    "a map inside a frozen object": `const seen = Object.freeze({ all: new Map() });\ntest("fills", () => {\n  seen.all.set("a", 1);\n});\ntest("reads", () => {\n  expect(seen.all.size).toBe(1);\n});\n`,
  };
  for (const [shape, code] of Object.entries(changed))
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        stateRules,
        [diagnostic("tests/no-state-between-tests", "shared")],
        `${place}: ${shape}`
      );
  const allowed = [
    // 그릇을 바꾸고 읽는 시험이 하나뿐이다.
    `const seen = [];\ntest("a", () => {\n  seen.push(1);\n  expect(seen).toEqual([1]);\n});\ntest("b", () => {\n  expect(1).toBe(1);\n});\n`,
    // 얼린 표를 여러 시험이 읽는다(메서드도 읽기).
    `const places = Object.freeze(["a", "b"]);\ntest("a", () => {\n  for (const place of places.filter(Boolean)) use(place);\n});\ntest("b", () => {\n  use(places.map(String), places.length);\n});\n`,
    // 얼린 그릇을 값으로 넘기고 읽기만 한다.
    `const options = Object.freeze({ cwd: "." });\ntest("a", () => run(options));\ntest("b", () => {\n  for (const key of Object.keys(options)) use(key, options.cwd);\n  use([...Object.values(options)]);\n});\n`,
    `let calls = [];\nbeforeEach(() => {\n  calls = [];\n});\ntest("a", () => {\n  calls.push(1);\n});\ntest("b", () => {\n  expect(calls).toEqual([]);\n});\n`,
    `const folders = testFolders();\ntest("a", async () => {\n  await folders.make("a-");\n});\ntest("b", async () => {\n  await folders.make("b-");\n});\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(await lint(code, place, stateRules), [], code);
  const typed = `const seen: string[] = [];\ntest("adds", () => {\n  seen!.push("a");\n  (seen as string[]).push("b");\n});\ntest("reads", () => {\n  expect(seen.length).toBe(2);\n});\n`;
  for (const place of testPlaces.filter((p) => p.endsWith(".ts")))
    assert.deepEqual(
      await idsOf(typed, place, stateRules),
      [diagnostic("tests/no-state-between-tests", "shared")],
      place
    );
  const constTable = `const places = ["a", "b"] as const;\ntest("a", () => {\n  use(places.filter(Boolean));\n});\ntest("b", () => {\n  use(places.map(String));\n});\n`;
  for (const place of testPlaces.filter((p) => p.endsWith(".ts")))
    assert.deepEqual(await lint(constTable, place, stateRules), [], place);
});

test("test code may not share a value two tests set only when it is missing, or read a value before setting it", async () => {
  const shared = {
    "a lazy value set with ??=": `let server;\ntest("a", async () => {\n  server ??= await start();\n  await server.get();\n});\ntest("b", async () => {\n  server ??= await start();\n  await server.get();\n});\n`,
    "a lazy value set with ||=": `let server;\ntest("a", async () => {\n  server ||= await start();\n  await server.get();\n});\ntest("b", async () => {\n  server ||= await start();\n  await server.get();\n});\n`,
    "a lazy value set with = and ??": `let server;\ntest("a", async () => {\n  server = server ?? (await start());\n  await server.get();\n});\ntest("b", async () => {\n  server = server ?? (await start());\n  await server.get();\n});\n`,
    "a lazy value set with = and ||": `let server;\ntest("a", async () => {\n  server = server || (await start());\n  await server.get();\n});\ntest("b", async () => {\n  server = server || (await start());\n  await server.get();\n});\n`,
    "a lazy value set under if": `let server;\ntest("a", async () => {\n  if (!server) server = await start();\n  await server.get();\n});\ntest("b", async () => {\n  if (!server) server = await start();\n  await server.get();\n});\n`,
  };
  for (const [shape, code] of Object.entries(shared))
    for (const place of testPlaces)
      assert.deepEqual(
        await idsOf(code, place, stateRules),
        [
          diagnostic("tests/no-state-between-tests", "shared"),
          diagnostic("tests/no-state-between-tests", "shared"),
        ],
        `${place}: ${shape}`
      );
  const readFirst = `let last;\ntest("a", () => {\n  expect(last).toBeUndefined();\n  last = 1;\n});\ntest("b", () => {\n  last = 2;\n  expect(last).toBe(2);\n});\n`;
  for (const place of testPlaces)
    assert.deepEqual(
      await idsOf(readFirst, place, stateRules),
      [diagnostic("tests/no-state-between-tests", "shared")],
      place
    );
});

test("test code may prepare state in hooks and keep each test's own values", async () => {
  const allowed = [
    `let t;\nbeforeEach(async () => {\n  t = await createTestDatabase();\n});\nit("a", async () => {\n  await use(t);\n});\nit("b", async () => {\n  await use(t);\n});\n`,
    `let server;\nbeforeAll(async () => {\n  server = await start();\n});\nafterAll(() => server.close());\nit("a", async () => {\n  await server.get();\n});\nit("b", async () => {\n  await server.get();\n});\n`,
    `let t;\nafterEach(async () => {\n  await t?.close();\n  t = undefined;\n});\nasync function session() {\n  t = await startTestServer();\n  return t;\n}\nit("a", async () => {\n  t = await startTestServer();\n  await t.get();\n});\nit("b", async () => {\n  await session();\n  await t.get();\n});\n`,
    // 본문 안 콜백의 맨 위에서 먼저 그냥 대입하는 시험도 자기 값을 쓴다.
    `let t;\nafterEach(async () => {\n  await t?.close();\n  t = undefined;\n});\nit("a", async () => {\n  await step(async () => {\n    t = await start();\n    await t.get();\n  });\n});\nit("b", async () => {\n  t = await start();\n  await t.get();\n});\n`,
    // 시험이 남긴 것을 afterEach가 쓴다(본문이 끝난 뒤 보내기).
    `let sendLate;\ntest.afterEach(() => {\n  sendLate?.();\n  sendLate = undefined;\n});\ntest("a", async () => {\n  sendLate = () => send();\n});\n`,
    `let count = 0;\ntest("a", () => {\n  let local;\n  local = 1;\n  count += local;\n  expect(count).toBe(1);\n});\ntest("b", () => {\n  let local = 2;\n  expect(local).toBe(2);\n});\ntest.describe.configure({ mode: "parallel", timeout: 1000 });\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(await lint(code, place, stateRules), [], code);
});

test("code outside tests may share state between calls and mark failures", async () => {
  for (const place of [
    "scripts/lint-sample.mjs",
    "packages/runtime/test-fixtures/lint-sample.mjs",
  ]) {
    const messages = await lint(
      `let before;\ntest("a", () => {\n  before = 1;\n});\ntest("b", () => {\n  read(before);\n});\ntest.fail("c", () => {});\ntest.describe.configure({ mode: "serial" });\n`,
      place,
      [...stateRules, ...expectedFailureRules]
    );
    assert.deepEqual(messages, [], place);
  }
});

/** 시험 데이터 단언은 금지 구문 규칙의 한 갈래다. */
const fixtureRules = ["no-restricted-syntax"];
/** 타입 단언은 .mjs에 쓸 수 없다. */
const typedTestPlaces = testPlaces.filter((place) => place.endsWith(".ts"));

const fixtureAssertions = {
  "a partial object through unknown": [
    `type Item = { kind: "a"; id: string; at: string };\nexport const item = { kind: "a" } as unknown as Item;\n`,
    restrictedSyntax.fixtures.doubleAssertion,
  ],
  "a value through any": [
    `declare const value: string;\nexport const n = value as any as number;\n`,
    restrictedSyntax.fixtures.doubleAssertion,
  ],
  "angle-bracket assertions through unknown": [
    `declare const value: string;\nexport const n = <number>(<unknown>value);\n`,
    restrictedSyntax.fixtures.doubleAssertion,
  ],
  "a mixed as and angle-bracket pair": [
    `declare const value: string;\nexport const n = <number>(value as unknown);\n`,
    restrictedSyntax.fixtures.doubleAssertion,
  ],
  // 객체 리터럴에 바로 붙인 단언은 필드를 빠뜨려도 통과한다.
  "an object literal as its type": [
    `type Result = { stopReason: string; error: string | null };\nexport const result = { stopReason: "cancelled" } as Result;\n`,
    restrictedSyntax.fixtures.objectLiteralAssertion,
  ],
  "an object literal argument": [
    `type Options = { a: number };\ndeclare function f(options: Options): void;\nf({} as Options);\n`,
    restrictedSyntax.fixtures.objectLiteralAssertion,
  ],
  "an angle-bracket object literal": [
    `type Options = { a: number };\nexport const options = <Options>{};\n`,
    restrictedSyntax.fixtures.objectLiteralAssertion,
  ],
  // never는 어느 자리에도 들어가 그 자리의 타입 검사를 끈다.
  "a placeholder as never": [
    `declare class Workspaces {\n  constructor(root: string, db: { query(): void });\n}\nexport const w = new Workspaces("root", null as never);\n`,
    restrictedSyntax.fixtures.asNever,
  ],
  "an object literal as never": [
    `declare function set(value: { color: "sky" }): void;\nset({ color: "neon" } as never);\n`,
    restrictedSyntax.fixtures.asNever,
  ],
  "an angle-bracket never": [
    `declare const value: string;\nexport const n: number = <never>value;\n`,
    restrictedSyntax.fixtures.asNever,
  ],
};

for (const [shape, [code, bundle]] of Object.entries(fixtureAssertions))
  test(`test code may not build data with ${shape}`, async () => {
    for (const place of typedTestPlaces)
      await reportedAs(code, place, fixtureRules, [restricted(bundle)], place);
  });

test("test code may check data against its type, add properties with one assertion and narrow known values", async () => {
  const allowed = [
    `type Result = { stopReason: string; error: string | null };\nexport const a: Result = { stopReason: "cancelled", error: null };\nexport const b = { stopReason: "cancelled", error: null } satisfies Result;\n`,
    // as const, 읽은 값을 아직 모르는 값으로 받기(T라고 주장하지 않는다).
    `export const a = { kind: "a" } as const;\nexport const b = JSON.parse("{}") as unknown;\n`,
    // 이름 붙은 대역과 타입 밖 값(stand-ins.ts의 모양): 단언 하나가 그 함수 안에만 있다.
    `export function unused<T extends object>(name: string): T {\n  const target: object = Object.create(null);\n  return new Proxy(target, { get: () => { throw new Error(name); } }) as T;\n}\nexport const outsideContract = <T>(value: unknown): T => value as T;\n`,
    `export const fail = (message: string): never => {\n  throw new Error(message);\n};\nexport function assertNever(value: never): never {\n  throw new Error(String(value));\n}\n`,
    // 있는 객체에 속성을 덧붙여 읽기, 빈 배열의 원소 타입, non-null.
    `declare const window: { name: string };\nexport const marker = (window as typeof window & { marker: number }).marker;\nexport const list = [] as string[];\ndeclare const maybe: string | undefined;\nexport const sure = maybe!;\n`,
    // 모르는 값은 검사해 좁힌다.
    `const value = JSON.parse("1") as unknown;\nif (typeof value !== "number") throw new Error("not a number");\nexport const n: number = value;\n`,
  ];
  for (const code of allowed)
    for (const place of typedTestPlaces)
      assert.deepEqual(await lint(code, place, fixtureRules), [], code);
});

test("product code may assert types", async () => {
  // 타입 정보로 검사하므로 있는 파일 자리를 빌린다.
  assert.deepEqual(
    await lint(
      fixtureAssertions["a partial object through unknown"][0],
      "packages/runtime/src/providers/login.ts",
      fixtureRules
    ),
    []
  );
});

const envRules = ["tests/no-process-env-change"];

const envChanges = {
  "an assignment to an entry": `process.env.OPENCODE_CONFIG_CONTENT = "{}";\n`,
  "a computed entry": `const name = "SETTING";\nprocess.env[name] = "1";\n`,
  "a compound assignment": `process.env.PATH += ":/extra";\n`,
  "an update": `process.env.COUNT++;\n`,
  "a deleted entry": `delete process.env.OPENCODE_CONFIG_CONTENT;\n`,
  "a deleted computed entry": `const name = "SETTING";\ndelete process.env[name];\n`,
  "a replaced environment": `const saved = { ...process.env };\nprocess.env = { ...saved };\n`,
  "a computed env member": `process["env"].SETTING = "1";\n`,
  "Object.assign": `Object.assign(process.env, { SETTING: "1" });\n`,
  "Reflect.set": `Reflect.set(process.env, "SETTING", "1");\n`,
  "Reflect.deleteProperty": `Reflect.deleteProperty(process.env, "SETTING");\n`,
  'Object["assign"]': `Object["assign"](process.env, { SETTING: "1" });\n`,
  'Reflect["set"]': `Reflect["set"](process.env, "SETTING", "1");\n`,
  "globalThis.process": `globalThis.process.env.SETTING = "1";\n`,
  "a deleted entry through global": `delete global.process.env["SETTING"];\n`,
  "Object.assign through globalThis": `Object.assign(globalThis.process.env, { SETTING: "1" });\n`,
  "an imported env": `import { env } from "node:process";\nenv.SETTING = "1";\n`,
  "an imported env under another name": `import { env as variables } from "process";\ndelete variables.SETTING;\n`,
  "a default-imported process": `import proc from "node:process";\nproc.env.SETTING = "1";\n`,
  "a namespace-imported process": `import * as proc from "node:process";\nproc.env = {};\n`,
  "a destructured env": `const { env } = process;\nenv.SETTING = "1";\n`,
  "a renamed destructured env from globalThis": `const { env: variables } = globalThis.process;\nconst name = "SETTING";\ndelete variables[name];\n`,
  "a variable holding process.env": `const env = process.env;\nReflect.set(env, "SETTING", "1");\n`,
  "a variable holding process": `const proc = process;\nproc.env.SETTING = "1";\n`,
  "a for-of target": `for (process.env.SETTING of ["1"]) break;\n`,
  "a for-in target": `for (process.env.SETTING in { a: 1 }) break;\n`,
  "an array destructuring target": `[process.env.SETTING] = ["1"];\n`,
  "an object destructuring target": `({ value: process.env.SETTING } = { value: "1" });\n`,
  "Reflect.set on process": `Reflect.set(process, "env", {});\n`,
  "Reflect.deleteProperty on process": `Reflect.deleteProperty(process, "env");\n`,
  "Object.defineProperty on process": `Object.defineProperty(process, "env", { value: {} });\n`,
  "Object.defineProperties on process": `Object.defineProperties(process, { env: { value: {} } });\n`,
  "Object.assign on process": `Object.assign(process, { env: {} });\n`,
  "Object.defineProperties on env": `Object.defineProperties(process.env, { SETTING: { value: "1" } });\n`,
};

for (const [shape, code] of Object.entries(envChanges))
  test(`test code may not change process.env with ${shape}`, async () => {
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        envRules,
        [diagnostic("tests/no-process-env-change", "change")],
        place
      );
  });

test("test code may read process.env, stub it, build a child's environment from it and change values of the same names that are not it", async () => {
  const allowed = [
    `export const home = process.env.HOME;\nexport const has = "PATH" in process.env;\n`,
    `import { vi } from "vitest";\nowner.restore(() => {\n  vi.unstubAllEnvs();\n}, "the environment");\nvi.stubEnv("SETTING", "1");\n`,
    `const env = { ...process.env, SETTING: "1" };\nenv.OTHER = "2";\ndelete env.PATH;\nObject.assign(env, { MORE: "3" });\nexport { env };\n`,
    `const options = { env: {} };\noptions.env = { SETTING: "1" };\noptions.env.SETTING = "2";\n`,
    `const process = { env: {} };\nprocess.env.SETTING = "1";\ndelete process.env.SETTING;\n`,
    `export function set(process, env) {\n  process.env.SETTING = "1";\n  env.SETTING = "1";\n  Object.assign(env, {});\n}\n`,
    `const globalThis = { process: { env: {} } };\nglobalThis.process.env.SETTING = "1";\n`,
    `import { env } from "./config.js";\nenv.SETTING = "1";\n`,
    `const config = { env: {} };\nconst { env } = config;\nenv.SETTING = "1";\n`,
    `const { argv } = process;\nargv[0] = "node";\ndelete argv[1];\n`,
    `export const keys = Object["keys"](process.env);\nexport const has = Reflect["has"](process.env, "PATH");\n`,
    `Reflect.set(process, "exitCode", 1);\nObject.assign(process, { title: "x" });\nexport const env = Reflect.get(process, "env");\n`,
    `let env = process.env;\nenv = { ...env };\nenv.SETTING = "1";\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(
        await lint(code, place, envRules),
        [],
        `${place}: ${code}`
      );
});

test("product code may not change process.env", async () => {
  for (const shape of [
    "an assignment to an entry",
    "a deleted entry",
    "Object.assign",
    "a destructured env",
  ])
    for (const place of productPlaces)
      await reportedAs(
        envChanges[shape],
        place,
        envRules,
        [diagnostic("tests/no-process-env-change", "change")],
        `${place}: ${shape}`
      );
});

test("product code may read process.env and build a child's environment from it", async () => {
  for (const place of productPlaces)
    assert.deepEqual(
      await lint(
        `export const home = process.env.HOME;\nconst env = { ...process.env, SETTING: "1" };\ndelete env.PATH;\nexport { env };\n`,
        place,
        envRules
      ),
      [],
      place
    );
});

test("a script may set process.env", async () => {
  assert.deepEqual(
    await lint(
      envChanges["an assignment to an entry"],
      "scripts/lint-sample.mjs",
      envRules
    ),
    []
  );
});

const promiseRules = [
  "@typescript-eslint/no-floating-promises",
  "@typescript-eslint/no-misused-promises",
];

// 타입 정보는 TypeScript 프로젝트에 든 파일에만 생기므로 있는 시험 파일 자리를 빌린다.
const promisePlaces = Object.freeze([
  "apps/server/test/main.test.ts",
  "apps/web/src/live-refresh.test.ts",
  "packages/runtime/src/providers/process.test.ts",
  "packages/db/src/client.test.ts",
  "apps/web/e2e/home.spec.ts",
  "apps/web/e2e/support/organization.ts",
]);
const isE2E = (place) => place.startsWith("apps/web/e2e/");
const promiseHead = (place) =>
  `import { expect } from "${isE2E(place) ? "@playwright/test" : "vitest"}";\nimport http from "node:http";\ndeclare const reply: Promise<number>;\ndeclare function work(): Promise<void>;\nexport {};\n`;
const e2eOnly = `import type { Locator } from "@playwright/test";\ndeclare const status: Locator;\n`;

test("tests may not leave a promise unawaited, drop it with void, or hand an async function to a callback that ignores its result", async () => {
  const found = {
    "an unawaited resolves assertion": [
      `expect(reply).resolves.toBe(1);\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    "an unawaited rejects assertion": [
      `expect(reply).rejects.toThrow("x");\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    "an unawaited poll": [
      `expect.poll(() => 1).toBe(1);\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    "background work left running": [
      `work();\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    "a then without a failure handler": [
      `reply.then((value) => value + 1);\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    "work dropped with void": [
      `void work();\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    "an assertion dropped with void": [
      `void expect(reply).resolves.toBe(1);\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    "an async request handler": [
      `http.createServer(async (_req, res) => {\n  await work();\n  res.end();\n});\n`,
      diagnostic(
        "@typescript-eslint/no-misused-promises",
        "voidReturnArgument"
      ),
    ],
    "an async listener": [
      `process.once("beforeExit", async () => {\n  await work();\n});\n`,
      diagnostic(
        "@typescript-eslint/no-misused-promises",
        "voidReturnArgument"
      ),
    ],
  };
  for (const [shape, [code, id]] of Object.entries(found))
    for (const place of promisePlaces) {
      await reportedAs(
        promiseHead(place) + code,
        place,
        promiseRules,
        [id],
        `${place}: ${shape}`
      );
    }
  for (const place of promisePlaces.filter(isE2E))
    for (const code of [
      `expect(status).toHaveText("저장됨");\n`,
      `expect(status).not.toBeVisible();\n`,
      `void expect(status).toBeChecked();\n`,
    ]) {
      await reportedAs(
        promiseHead(place) + e2eOnly + code,
        place,
        promiseRules,
        [diagnostic("@typescript-eslint/no-floating-promises", "floating")],
        `${place}: ${code}`
      );
    }
});

// 획득은 Promise가 아니어서 그냥 기다리면 바로 지나간다. 그 끝은 소유자의 기다림만 본다.
test("test code may not await an owner's acquisition except through the owner", async () => {
  const rules = ["@typescript-eslint/await-thenable"];
  const head = `import { testFolders } from "@babojubot/process/testing";\nconst owner = testFolders({ tier: "quick" });\nconst started = owner.acquire(async () => "up", "ends by itself", "a start");\n`;
  for (const place of onDiskTypeScript) {
    for (const [code, kind] of [
      [`await started;\n`, "await"],
      [`await Promise.all([started]);\n`, "invalidPromiseAggregatorInput"],
      [`await Promise.race([started]);\n`, "invalidPromiseAggregatorInput"],
    ])
      await reportedAs(
        head + code,
        place,
        rules,
        [diagnostic("@typescript-eslint/await-thenable", kind)],
        `${place}: ${code}`
      );
    assert.deepEqual(
      await idsOf(
        `${head}await Promise.all([owner.within(started, "STARTED")]);\n`,
        place,
        rules
      ),
      [],
      place
    );
  }
});

test("tests may await, return, collect or later await a promise and hand failures of a fake server back to its caller", async () => {
  const allowed = [
    `await expect(reply).resolves.toBe(1);\nawait expect.poll(() => 1).toBe(1);\nawait work();\n`,
    `export function started() {\n  return work();\n}\nexport const arrow = () => work();\n`,
    `await Promise.all([work(), work()]);\n`,
    `const later = work();\nawait reply;\nawait later;\n`,
    `import { awaitedLater } from "@babojubot/process/test-cleanup";\nconst exited = awaitedLater(work());\nawait exited;\n`,
    `reply.then(\n  (value) => value,\n  (error: unknown) => {\n    throw error;\n  }\n);\n`,
    `import { answering } from "@babojubot/runtime/testing";\nhttp.createServer(\n  answering(async (_req, res) => {\n    await work();\n    res.end();\n  })\n);\n`,
  ];
  for (const code of allowed)
    for (const place of promisePlaces)
      assert.deepEqual(
        await lint(promiseHead(place) + code, place, promiseRules),
        [],
        `${place}: ${code}`
      );
  for (const place of promisePlaces.filter(isE2E))
    assert.deepEqual(
      await lint(
        promiseHead(place) +
          e2eOnly +
          `await expect(status).toHaveText("저장됨");\nawait expect(status).not.toBeVisible();\n`,
        place,
        promiseRules
      ),
      [],
      place
    );
});

const droppedRules = ["tests/no-dropped-rejection"];
const handlerRules = ["tests/no-dropped-handler-errors"];
const droppedHead = `declare const p: Promise<number>;\ndeclare const failures: unknown[];\nexport {};\n`;

test("tests may not end a rejection handler normally without looking at the error it got", async () => {
  const found = {
    "an empty catch": `p.catch(() => {});\n`,
    "an empty catch dropped with void": `void p.catch(() => {});\n`,
    "a catch returning undefined": `p.catch(() => undefined);\n`,
    "a catch returning a fixed value": `p.catch(() => false);\n`,
    "a catch that only returns": `p.catch(function () {\n  return;\n});\n`,
    "a catch ignoring its error": `p.catch((_error) => {});\n`,
    "an optional catch": `p?.catch(() => {});\n`,
    "an empty failure handler of then": `p.then(undefined, () => {});\n`,
    "then with both handlers dropping": `p.then(\n  () => 1,\n  () => void 0\n);\n`,
    "a named empty function": `const ignore = () => {};\np.catch(ignore);\n`,
    "a declared empty function": `function ignore() {}\np.catch(ignore);\n`,
    "a catch on a promise another function keeps": `export function keep(q: Promise<number>) {\n  q.catch(() => {});\n  failures.push(q);\n}\n`,
    "a catch on a promise only an inner function returns": `export function keep(q: Promise<number>) {\n  q.catch(() => {});\n  return () => {\n    return q;\n  };\n}\n`,
    "a used catch returning undefined": `export const value = await p.catch(() => undefined);\n`,
    "a catch turning every rejection into a value": `export const value = await p.catch(() => "aborted");\n`,
    "a caught value kept in a variable that is read": `const settled = p.catch(() => 0);\nexport const value = await settled;\n`,
    "a catch calling something without the error": `declare function look(): void;\nawait p.catch(() => {\n  look();\n});\n`,
    "a catch that only logs the error": `p.catch((error: unknown) => {\n  console.warn(error);\n});\n`,
    "a catch that logs the error and returns a value": `export const value = await p.catch((error: unknown) => {\n  console.warn(error);\n  return 0;\n});\n`,
    "an empty catch clause": `export async function read() {\n  try {\n    await p;\n  } catch {}\n}\n`,
    "a catch clause calling something without the error": `declare function look(): void;\nexport async function read() {\n  try {\n    await p;\n  } catch (error) {\n    look();\n  }\n}\n`,
    "a catch clause returning a value": `export async function read() {\n  try {\n    return await p;\n  } catch {\n    return 0;\n  }\n}\n`,
    // 받은 오류를 조건으로만 묻고 다시 던지지 않으면 어느 길이든 정상으로 끝나, 물은 종류 밖의 거절도 이행이 된다.
    "a catch that asks the kind and returns": `declare function missing(error: unknown): boolean;\np.catch((error: unknown) => {\n  if (missing(error)) return;\n});\n`,
    "a catch that turns each kind into a value": `declare function missing(error: unknown): boolean;\nexport const value = await p.catch((error: unknown) => (missing(error) ? "missing" : "other"));\n`,
    "a catch clause that asks the kind and returns": `declare function missing(error: unknown): boolean;\nexport async function read() {\n  try {\n    return await p;\n  } catch (error) {\n    if (missing(error)) return 0;\n    return 1;\n  }\n}\n`,
    // console에 남기는 글 안에서 다른 호출로 읽어도 로그로만 남긴 것이다.
    "a catch that logs the error through a call": `declare function codeOf(error: unknown): string;\np.catch((error: unknown) => {\n  console.warn(\`failed: \${codeOf(error)}\`);\n});\n`,
    // 오류를 통째로 받지 않고 구조 분해로 받으면 받은 오류를 다시 던지지 못해, 꺼낸 칸 밖의 거절이 정상으로 끝난다.
    "a catch clause taking the error apart": `export async function read() {\n  try {\n    await p;\n  } catch ({ code }) {\n    if (code === "ENOENT") return;\n  }\n}\n`,
    "a catch taking the error apart": `export const value = await p.catch(({ code }: { code?: string }) => code);\n`,
    "a catch clause taking the error apart and throwing anew": `export async function read() {\n  try {\n    await p;\n  } catch ({ code }) {\n    if (code === "ENOENT") return;\n    throw new Error(String(code));\n  }\n}\n`,
  };
  for (const [shape, code] of Object.entries(found))
    for (const place of testPlaces)
      await reportedAs(
        droppedHead + code,
        place,
        droppedRules,
        [diagnostic("tests/no-dropped-rejection", "dropped")],
        `${place}: ${shape}`
      );
});

// Playwright의 `behavior: "ignoreErrors"`는 떼어 낸 route 처리기가 그 뒤 낸 오류를 Playwright가 버리게 한다.
test("an E2E may not have Playwright drop the errors of the handlers it takes off", async () => {
  const found = {
    "a page dropping handler errors": `await page.unrouteAll({ behavior: "ignoreErrors" });\n`,
    "a context dropping handler errors": `await context.unrouteAll({ behavior: "ignoreErrors" });\n`,
    "another tab dropping handler errors": `await other.unrouteAll({ behavior: "ignoreErrors" });\n`,
    "a quoted option name": `await page.unrouteAll({ "behavior": "ignoreErrors" });\n`,
    "a bracket call": `await page["unrouteAll"]({ behavior: "ignoreErrors" });\n`,
    "listeners taken off dropping their errors": `await page.removeAllListeners("request", { behavior: "ignoreErrors" });\n`,
    "a behavior from a variable": `declare const behavior: "wait" | "ignoreErrors";\nawait page.unrouteAll({ behavior });\n`,
    "options from a variable": `const options = { behavior: "wait" } as const;\nawait page.unrouteAll(options);\n`,
    "spread options": `const options = { behavior: "wait" } as const;\nawait page.unrouteAll({ ...options });\n`,
    "a computed option name": `declare const key: "behavior";\nawait page.unrouteAll({ [key]: "wait" });\n`,
  };
  for (const [shape, code] of Object.entries(found))
    for (const place of e2ePlaces)
      await reportedAs(
        e2eHead + code,
        place,
        handlerRules,
        [diagnostic("tests/no-dropped-handler-errors", "handlerErrorsDropped")],
        `${place}: ${shape}`
      );
  const allowed = [
    `await page.unroute("**/api/**");\n`,
    `await page.removeAllListeners("request", { "behavior": "default" });\n`,
    `declare const fake: { unrouteAll(options: { behavior: string }): Promise<void> };\nawait fake.unrouteAll({ behavior: "ignoreErrors" });\n`,
  ];
  for (const code of allowed)
    for (const place of e2ePlaces)
      assert.deepEqual(
        await idsOf(e2eHead + code, place, handlerRules),
        [],
        `${place}: ${code}`
      );
});

// 그 page에 공용 fixture가 건 route까지 함께 떼인다. 소유자의 정리만 page의 route를 모두 뗀다.
test("only the route owner's cleanup detaches every route of a page", async () => {
  const found = {
    "a page's routes waited for": `await page.unrouteAll({ behavior: "wait" });\n`,
    "a page's routes without options": `await page.unrouteAll();\n`,
    "a context's routes": `await context.unrouteAll({ "behavior": "default" });\n`,
    "another tab's routes": `await other.unrouteAll({ behavior: "wait" });\n`,
    "a bracket call": `await page["unrouteAll"]();\n`,
  };
  const owner = "apps/web/e2e/support/route-work.ts";
  for (const [shape, code] of Object.entries(found)) {
    for (const place of e2ePlaces)
      await reportedAs(
        e2eHead + code,
        place,
        handlerRules,
        [diagnostic("tests/no-dropped-handler-errors", "everyRouteDetached")],
        `${place}: ${shape}`
      );
    await reportedAs(e2eHead + code, owner, handlerRules, [], shape);
  }
  await reportedAs(
    e2eHead + `await page.unrouteAll({ behavior: "ignoreErrors" });\n`,
    owner,
    handlerRules,
    [diagnostic("tests/no-dropped-handler-errors", "handlerErrorsDropped")]
  );
  const fake = `declare const fake: { unrouteAll(): Promise<void> };\nawait fake.unrouteAll();\n`;
  for (const place of e2ePlaces)
    await reportedAs(e2eHead + fake, place, handlerRules, []);
});

test("tests may not drop a rejection through an unread variable, a chain, an awaited empty handler or a handler that throws only in one branch", async () => {
  const found = {
    "a catch kept in a variable nobody reads": `const _chain = p.catch(() => {});\n`,
    "an empty catch in the middle of a chain": `p.catch(() => {}).then(() => 1);\n`,
    "an awaited empty catch in the middle of a chain": `await p.catch(() => {}).then(() => 1);\n`,
    "an awaited empty catch whose result is dropped": `await p.catch(() => {});\n`,
    "an awaited waitUntil with an empty catch": `import { vi } from "vitest";\nawait vi.waitUntil(() => true).catch(() => {});\n`,
    "a void around an awaited empty catch": `void (await p.catch(() => {}));\n`,
    "an empty catch assigned to a let nobody reads": `let _chain;\n_chain = p.catch(() => {});\n`,
  };
  for (const [shape, code] of Object.entries(found))
    for (const place of testPlaces)
      assert.deepEqual(
        await idsOf(droppedHead + code, place, droppedRules),
        [diagnostic("tests/no-dropped-rejection", "dropped")],
        `${place}: ${shape}`
      );
  // 던지지 않는 길이 그 밖의 거절을 이행으로 바꾼다. 값으로 써도 같다. 넘길 것을 확인해 return하고 마지막 문에서 다시 던지는 모양만 받는다.
  const oneBranch = {
    "a catch rethrowing in one branch": `p.catch((error: unknown) => {\n  if (error instanceof TypeError) throw error;\n});\n`,
    "a then failure handler rethrowing in one branch": `p.then(undefined, (error: unknown) => {\n  if (error instanceof TypeError) throw error;\n});\n`,
    // 넘기는 길의 조건이 받은 오류를 부정으로 보면 이름 붙인 것 밖의 모든 거절을 넘긴다.
    "a return under a negated check of the error": `p.catch((error: unknown) => {\n  if (!(error instanceof TypeError)) return;\n  throw error;\n});\n`,
    "a used value of a catch rethrowing in one branch": `export const value = await p.catch((error: unknown) => {\n  if (error instanceof TypeError) throw error;\n});\n`,
    // 넘기는 조건이 받은 오류를 보지 않으면 그 동안의 모든 거절을 넘긴다.
    "a return under a condition that does not read the error": `let stopping = false;\nexport const stop = () => {\n  stopping = true;\n};\np.catch((error: unknown) => {\n  if (stopping) return;\n  throw error;\n});\n`,
    "a catch clause rethrowing in one branch": `export async function read() {\n  try {\n    await p;\n  } catch (error) {\n    if (error instanceof TypeError) throw error;\n  }\n}\n`,
    // 판정할 수 있는 모양은 받은 오류를 그 자리에서 종류로 확인한 조건 하나다. 다른 조건과의 `||`, const에 담은 확인(부정이든 긍정이든),
    // 겹친 if 안의 return, 오류 문구 확인은 판정할 수 없다.
    "a return under an error check or another condition": `let stopping = false;\nexport const stop = () => {\n  stopping = true;\n};\np.catch((error: unknown) => {\n  if (error instanceof TypeError || stopping) return;\n  throw error;\n});\n`,
    "a return under a const that negates an error check": `p.catch((error: unknown) => {\n  const ignored = !(error instanceof TypeError);\n  if (ignored) return;\n  throw error;\n});\n`,
    "a return under a const that names the kind": `p.catch((error: unknown) => {\n  const missing = (error as { code?: string }).code === "ENOENT";\n  if (missing) return;\n  throw error;\n});\n`,
    "a nested return before the last throw": `let stopping = false;\nexport const stop = () => {\n  stopping = true;\n};\np.catch((error: unknown) => {\n  if (stopping) {\n    if (error instanceof TypeError) return;\n  }\n  throw error;\n});\n`,
    "a return under a check of the message text": `p.catch((error: unknown) => {\n  if ((error as Error).message.includes("timed out")) return;\n  throw error;\n});\n`,
    "a catch clause passing under a condition that does not read the error": `let stopping = false;\nexport const stop = () => {\n  stopping = true;\n};\nexport async function read() {\n  try {\n    await p;\n  } catch (error) {\n    if (stopping) return;\n    throw error;\n  }\n}\n`,
    // 오류를 받는 호출이라도 이 파일에 정의·선언·import한 판정이 아니면(전역 변환, 메서드) 종류 확인이 아니다. 비교 대상은 비어 있지
    // 않은 글자뿐이다(`code == null`은 code 없는 모든 오류를 넘긴다).
    "a return under a conversion of the error": `p.catch((error: unknown) => {\n  if (String(error)) return;\n  throw error;\n});\n`,
    "a return under a method call taking the error": `p.catch((error: unknown) => {\n  if (failures.push(error)) return;\n  throw error;\n});\n`,
    "a return when the error has no code": `p.catch((error: unknown) => {\n  if ((error as { code?: string }).code == null) return;\n  throw error;\n});\n`,
    "a rethrow only when the error has a code": `p.catch((error: unknown) => {\n  if ((error as { code?: string }).code != null) throw error;\n});\n`,
    // 받은 오류를 자기 자신과 견주면 언제나 참이라 종류 확인이 아니다.
    "a return under a comparison of the error with itself": `p.catch((error: unknown) => {\n  if (error === error) return;\n  throw error;\n});\n`,
    "a rethrow under a comparison of the error with itself": `p.catch((error: unknown) => {\n  if (error !== error) throw error;\n});\n`,
  };
  for (const [shape, code] of Object.entries(oneBranch))
    for (const place of testPlaces)
      assert.deepEqual(
        await idsOf(droppedHead + code, place, droppedRules),
        [diagnostic("tests/no-dropped-rejection", "oneBranch")],
        `${place}: ${shape}`
      );
  const allowed = [
    `p.catch((error: unknown) => {\n  if ((error as { code?: string }).code === "ENOENT") return;\n  throw error;\n});\n`,
    `export const value = await p.catch((error: unknown) => {\n  if ((error as Error).name === "AbortError") return "aborted";\n  throw error;\n});\n`,
    `declare function aborted(error: unknown): boolean;\nexport const value = await p.catch((error: unknown) => {\n  if (aborted(error)) return "aborted";\n  throw error;\n});\n`,
    `declare function hasCode(...codes: string[]): (error: unknown) => boolean;\np.catch((error: unknown) => {\n  if (hasCode("EPERM")((error as Error).cause)) return;\n  throw error;\n});\n`,
    `declare function codeOf(error: unknown): string | undefined;\np.catch((error: unknown) => {\n  if (codeOf(error) === "ESRCH") return;\n  throw error;\n});\n`,
    `export async function read() {\n  for (const _ of [1, 2]) {\n    try {\n      await p;\n    } catch (error) {\n      if (error instanceof TypeError) continue;\n      throw error;\n    }\n  }\n}\n`,
    `export const outcome = await p.then(\n  () => undefined,\n  (error: unknown) => error\n);\n`,
    // 던지지 않고 처리하는 catch 절은 이 판정이 아니다.
    `export async function read() {\n  try {\n    await p;\n  } catch (error) {\n    if ((error as { code?: string }).code === "ENOENT") return;\n    throw error;\n  }\n}\n`,
    `export async function read() {\n  try {\n    await p;\n  } catch (error) {\n    failures.push(error);\n  }\n}\n`,
    // 마지막 문이 늘 다시 던지면 그 앞의 조건부 throw는 던지지 않는 길을 만들지 않는다.
    `p.catch((error: unknown) => {\n  if (Math.random() > 0.5) throw error;\n  throw new Error("wrapped", { cause: error });\n});\n`,
    // 넘길 것을 이름 붙인 조건의 부정에서 다시 던져도 된다. 던지지 않는 길은 그 종류를 확인한 길이다. catch 뒤의 코드도 그대로 돈다.
    `p.catch((error: unknown) => {\n  if ((error as { code?: string }).code !== "ENOENT") throw error;\n});\n`,
    `export async function read() {\n  try {\n    await p;\n  } catch (error) {\n    if (!(error instanceof TypeError)) throw error;\n  }\n  await p;\n}\n`,
    `export async function read(expected: unknown) {\n  try {\n    await p;\n  } catch (error) {\n    if (expected === undefined || (error !== expected && !(error instanceof Error && error.cause === expected))) throw error;\n  }\n}\n`,
    `declare function endingOf(error: unknown): string;\np.catch((error: unknown) => {\n  if (["stopped: SIGKILL", "stopped: SIGTERM"].includes(endingOf(error))) return;\n  throw error;\n});\n`,
    // 알려진 오류 목록에 그 오류 자신이 있는지 보는 것은 그 오류와의 `===`와 같다.
    `declare const injected: unknown[];\np.catch((error: unknown) => {\n  if (injected.includes(error)) return;\n  throw error;\n});\n`,
    // 한 종류를 넘기고 나머지는 받은 오류째 남기면 본 것이다.
    `declare function missing(error: unknown): boolean;\np.catch((error: unknown) => {\n  if (missing(error)) return;\n  failures.push(error);\n});\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(
        await idsOf(droppedHead + code, place, droppedRules),
        [],
        `${place}: ${code}`
      );
});

test("tests may not throw another error that leaves out the one they caught", async () => {
  const caught = (body) =>
    `export async function read() {\n  try {\n    await p;\n  } catch (error) {\n${body}  }\n}\n`;
  const kinds = `declare function missing(error: unknown): boolean;\ndeclare function codeOf(error: unknown): string;\ndeclare class Failure extends Error {\n  constructor(detail: unknown, options?: ErrorOptions);\n}\n`;
  const found = {
    "a catch that takes no error": `p.catch(() => {\n  throw new Error("timed out");\n});\n`,
    "a then failure handler that takes no error": `p.then(undefined, () => {\n  throw new Error("timed out");\n});\n`,
    "a catch clause that takes no error": `export async function read() {\n  try {\n    await p;\n  } catch {\n    throw new Error("timed out");\n  }\n}\n`,
    "a catch clause that takes the error apart": `export async function read() {\n  try {\n    await p;\n  } catch ({ message }) {\n    throw new Error(message);\n  }\n}\n`,
    "only the text of the error": caught(
      `    throw new Failure((error as Error).message);\n`
    ),
    "the error inside a template": caught(
      "    throw new Failure(`failed: ${error}`);\n"
    ),
    "only what a call reads from the error": caught(
      `    throw new Failure({ code: codeOf(error) });\n`
    ),
    "the error only logged": caught(
      `    console.warn(error);\n    throw new Failure("failed");\n`
    ),
    "one kind replaced before the rest is rethrown": caught(
      `    if (missing(error)) throw new Failure("missing");\n    throw error;\n`
    ),
    // 바꾼 값을 이름에 담아도 그 이름을 던지는 자리에서 원인이 없다.
    "the text of the error kept in a const": caught(
      `    const message = error instanceof Error ? error.message : String(error);\n    throw new Failure(message);\n`
    ),
    "a property of the error taken out into a const": caught(
      `    const { message } = error as Error;\n    throw new Failure(message);\n`
    ),
    "what a call reads from the error kept in consts": caught(
      `    const code = codeOf(error);\n    const detail = { code };\n    throw new Failure(detail);\n`
    ),
    "a wrapped error that is never thrown": caught(
      `    const wrapped = new Failure("failed", { cause: error });\n    throw new Failure("late");\n`
    ),
    "the text of the error as the cause": caught(
      `    throw new Failure("failed", { cause: String(error) });\n`
    ),
    "the JSON of the error as the cause": caught(
      `    throw new Failure("failed", { cause: JSON.stringify(error) });\n`
    ),
    // 내장 오류의 문구 자리에 놓인 값은 글이 된다. 부르거나 만들거나 같다.
    "the caught error as the text of an error": caught(
      `    throw new Error(error as string);\n`
    ),
    "the caught error as the text of an error that is called": caught(
      `    throw TypeError(error as string);\n`
    ),
    "the text of the error in an error that is called": caught(
      `    const text = codeOf(error);\n    throw Error(text);\n`
    ),
    "the caught error as the text of an aggregate": caught(
      `    throw new AggregateError(failures, error as string);\n`
    ),
    "what a call reads from the error in an aggregate that is called": caught(
      `    throw AggregateError([codeOf(error)]);\n`
    ),
    // 자기 이름을 다시 쓰는 초기값에서도 끝까지 판정한다.
    "a const that names itself": caught(
      `    const code = [codeOf(error), () => code];\n    throw new Failure(code);\n`
    ),
    "the rest replaced after one kind is passed over": caught(
      `    if (missing(error)) return;\n    throw new Failure("failed");\n`
    ),
  };
  for (const [shape, code] of Object.entries(found))
    for (const place of testPlaces)
      await reportedAs(
        droppedHead + kinds + code,
        place,
        droppedRules,
        [diagnostic("tests/no-dropped-rejection", "replaced")],
        `${place}: ${shape}`
      );
  const allowed = [
    caught(`    throw error;\n`),
    caught(`    throw new Failure(codeOf(error), { cause: error });\n`),
    caught(`    throw new AggregateError([...failures, error], "failed");\n`),
    caught(`    throw AggregateError([...failures, error], "failed");\n`),
    caught(`    throw Error(codeOf(error), { cause: error });\n`),
    caught(`    throw new Failure(error);\n`),
    // 내장 오류와 이름만 같은 것은 받은 값을 어떻게 담는지 모른다.
    `import { TypeError } from "./failures.ts";\n${caught(`    throw new TypeError(error);\n`)}`,
    caught(
      `    failures.push(error);\n    throw new AggregateError(failures);\n`
    ),
    caught(
      `    const wrapped = new Failure("failed", { cause: error });\n    throw wrapped;\n`
    ),
    caught(
      `    if (missing(error)) return;\n    throw new Failure("failed", { cause: error });\n`
    ),
    `declare function wrapped(error: unknown): Error;\n${caught(`    throw wrapped(error);\n`)}`,
    // 이름에 담은 뒤에도 오류째 던지거나 모으거나 원인으로 주면 남는다.
    `declare function wrapped(error: unknown): Error;\n${caught(`    const failure = wrapped(error);\n    throw failure;\n`)}`,
    `declare function wrapped(error: unknown): Error;\n${caught(`    const failure = wrapped(error);\n    failures.push(failure);\n    throw new AggregateError(failures);\n`)}`,
    caught(
      `    const kept = error;\n    throw new Failure("failed", { cause: kept });\n`
    ),
    // 안에서 만든 함수가 던지는 것은 이 처리기의 끝이 아니다.
    caught(
      `    failures.push(() => {\n      throw new Failure("later");\n    });\n    throw error;\n`
    ),
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(
        await idsOf(droppedHead + kinds + code, place, droppedRules),
        [],
        `${place}: ${code}`
      );
});

test("tests may handle the error they catch or mark a promise they hand back for a later wait", async () => {
  const allowed = [
    `p.catch((error: unknown) => {\n  failures.push(error);\n});\n`,
    `p.catch((error: unknown) => {\n  throw new Error("failed", { cause: error });\n});\n`,
    `p.then(undefined, (error: unknown) => failures.push(error));\n`,
    `export function awaitedLater<T>(promise: Promise<T>) {\n  promise.catch(() => {});\n  return promise;\n}\n`,
    `export const mark = <T,>(promise: Promise<T>) => {\n  promise.catch(() => {});\n  return promise;\n};\n`,
    // 돌려주는 객체에 같은 Promise를 넣어도 부른 쪽이 그 거절을 받는다.
    `export function watch(q: Promise<number>) {\n  let settled = false;\n  const done = () => {\n    settled = true;\n  };\n  q.then(done, done);\n  return { q, settled: () => settled };\n}\n`,
    // 오류를 남기고 실패 코드로 프로세스를 끝내면 정상으로 끝나지 않는다.
    `p.then(undefined, (error: unknown) => {\n  console.error("failed", error);\n  process.exit(1);\n});\n`,
    `p.finally(() => {});\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(
        await lint(droppedHead + code, place, droppedRules),
        [],
        `${place}: ${code}`
      );
});

test("code outside tests may drop a rejection", async () => {
  assert.deepEqual(
    await lint(
      droppedHead + `p.catch(() => {});\n`,
      "scripts/lint-sample.mjs",
      droppedRules
    ),
    []
  );
});

const oneShotRules = ["tests/no-one-shot-ui-read"];
const oneShotHead = `import { expect, type Locator, type Page } from "@playwright/test";\ndeclare const page: Page;\ndeclare const box: Locator;\nexport {};\n`;

const sliceAt = (text, message) => {
  const rows = text.split("\n");
  if (message.line === message.endLine)
    return rows[message.line - 1].slice(
      message.column - 1,
      message.endColumn - 1
    );
  return [
    rows[message.line - 1].slice(message.column - 1),
    ...rows.slice(message.line, message.endLine - 1),
    rows[message.endLine - 1].slice(0, message.endColumn - 1),
  ].join("\n");
};

test("an E2E may not assert a UI state it read once from a locator", async () => {
  /** @type {Record<string, [string, string]>} */
  const found = {
    "isChecked into toBe": [
      `expect(await box.isChecked()).toBe(true);\n`,
      "box.isChecked()",
    ],
    "isVisible negated": [
      `expect(!(await box.isVisible())).toBe(false);\n`,
      "box.isVisible()",
    ],
    "isHidden truthy": [
      `expect(await box.isHidden()).toBeTruthy();\n`,
      "box.isHidden()",
    ],
    "isEnabled with not": [
      `expect(await box.isEnabled()).not.toBe(false);\n`,
      "box.isEnabled()",
    ],
    isDisabled: [
      `expect(await box.isDisabled()).toBe(false);\n`,
      "box.isDisabled()",
    ],
    isEditable: [
      `expect(await box.isEditable()).toBe(true);\n`,
      "box.isEditable()",
    ],
    "getAttribute compared to another read": [
      `expect(await box.getAttribute("aria-controls")).toBe("panel");\n`,
      'box.getAttribute("aria-controls")',
    ],
    "textContent trimmed": [
      `expect((await box.textContent())!.trim()).toBe("저장됨");\n`,
      "box.textContent()",
    ],
    "innerText with a fallback": [
      `expect((await box.innerText()) ?? "").toContain("저장");\n`,
      "box.innerText()",
    ],
    innerHTML: [
      `expect(await box.innerHTML()).toContain("<b>");\n`,
      "box.innerHTML()",
    ],
    "allTextContents length": [
      `expect((await box.allTextContents()).length).toBe(2);\n`,
      "box.allTextContents()",
    ],
    allInnerTexts: [
      `expect(await box.allInnerTexts()).toEqual(["a"]);\n`,
      "box.allInnerTexts()",
    ],
    "inputValue converted": [
      `expect(Number(await box.inputValue())).toBeGreaterThan(1);\n`,
      "box.inputValue()",
    ],
    "count with any matcher": [
      `expect(await box.count()).toBeGreaterThan(3);\n`,
      "box.count()",
    ],
    "a soft assertion": [
      `expect.soft(await box.count()).toBe(1);\n`,
      "box.count()",
    ],
    "page title": [`expect(await page.title()).toBe("홈");\n`, "page.title()"],
    "an asserted type": [
      `expect((await box.getAttribute("id")) as string).toBe("x");\n`,
      'box.getAttribute("id")',
    ],
    "an optional chain": [
      `expect((await box.textContent())?.trim()).toBe("x");\n`,
      "box.textContent()",
    ],
    "a computed method name": [
      `expect(await box["isChecked"]()).toBe(true);\n`,
      'box["isChecked"]()',
    ],
    "a read kept in a variable": [
      `const checked = await box.isChecked();\nexpect(checked).toBe(true);\n`,
      "box.isChecked()",
    ],
    "a read assigned later": [
      `let id: string | null = null;\nid = await box.getAttribute("id");\nexpect(id).toBeTruthy();\n`,
      'box.getAttribute("id")',
    ],
    "a read through two variables": [
      `const n = await box.count();\nconst total = n + 1;\nexpect(total).toBe(3);\n`,
      "box.count()",
    ],
    "a helper returning a read": [
      `const idOf = (l: Locator) => l.getAttribute("id");\nexpect(await idOf(box)).toBe("x");\n`,
      'l.getAttribute("id")',
    ],
    "an async helper returning a read": [
      `async function countOf(l: Locator) {\n  return l.count();\n}\nconst n = await countOf(box);\nexpect(n).toBe(1);\n`,
      "l.count()",
    ],
    evaluate: [
      `expect(await box.evaluate((el) => el.scrollTop)).toBe(0);\n`,
      "box.evaluate((el) => el.scrollTop)",
    ],
    evaluateAll: [
      `expect(await box.evaluateAll((all) => all.length)).toBe(1);\n`,
      "box.evaluateAll((all) => all.length)",
    ],
    "evaluate on the page": [
      `expect(await page.evaluate(() => scrollY)).toBe(0);\n`,
      "page.evaluate(() => scrollY)",
    ],
    "the page address": [`expect(page.url()).toBe("/");\n`, "page.url()"],
    "the page address in parts": [
      `expect(page.url().split("/").pop()).toBe("x");\n`,
      "page.url()",
    ],
    "a read kept in an object": [
      `const seen = { n: await box.count(), limit: 2 };\nexpect(seen.n).toBe(1);\n`,
      "box.count()",
    ],
    "an object of reads as the subject": [
      `expect({ n: await box.count() }).toEqual({ n: 1 });\n`,
      "box.count()",
    ],
    "an object of reads taken apart": [
      `const { n: found } = { n: await box.count() };\nexpect(found).toBe(1);\n`,
      "box.count()",
    ],
    "reads gathered together": [
      `const [title, n] = await Promise.all([page.getAttribute("a", "b"), box.count()]);\nexpect(n).toBe(1);\nexport { title };\n`,
      "box.count()",
    ],
    "reads gathered until all settle": [
      `const [seen] = await Promise.allSettled([box.count()]);\nif (seen!.status === "fulfilled") expect(seen!.value).toBe(1);\n`,
      "box.count()",
    ],
    "the first of the reads to end": [
      `expect(await Promise.race([box.count()])).toBe(1);\n`,
      "box.count()",
    ],
    "the first of the reads to succeed": [
      `const n = await Promise.any([box.count()]);\nexpect(n).toBe(1);\n`,
      "box.count()",
    ],
    "a helper returning an object of reads": [
      `const stateOf = async () => ({ n: await box.count() });\nconst { n } = await stateOf();\nexpect(n).toBe(1);\n`,
      "box.count()",
    ],
    "a read in a mapping callback": [
      `const order = async () => {\n  const ids = await box.evaluateAll((all) => all.map((e) => e.id));\n  return ["a", "b"].map((id) => ids.indexOf(id));\n};\nconst [a, b] = await order();\nexpect(a).toBeLessThan(b!);\n`,
      "box.evaluateAll((all) => all.map((e) => e.id))",
    ],
    "an object of reads from a mapping callback handed over by name": [
      `const readOf = async (l: Locator) => ({ n: await l.count() });\nconst [only] = await Promise.all([box].map(readOf));\nexpect(only!.n).toBe(1);\n`,
      "l.count()",
    ],
    "each of the reads in a loop": [
      `for (const text of await box.allTextContents()) expect(text).toBe("a");\n`,
      "box.allTextContents()",
    ],
    "a read in a template": [
      'expect(`${await box.count()}개`).toBe("1개");\n',
      "box.count()",
    ],
    // 다시 시도하는 자리 밖에서 읽고 그 안에서 단언하면 다시 읽지 않는다.
    "a read outside the retried block": [
      `const n = await box.count();\nawait expect(async () => {\n  expect(n).toBe(1);\n}).toPass();\n`,
      "box.count()",
    ],
  };
  for (const [shape, [code, call]] of Object.entries(found))
    for (const place of e2ePlaces) {
      const sample = oneShotHead + code;
      const [message] = await reportedAs(
        sample,
        place,
        oneShotRules,
        [diagnostic("tests/no-one-shot-ui-read", "once")],
        `${place}: ${shape}`
      );
      assert.deepEqual(sliceAt(sample, message), call, `${place}: ${shape}`);
    }
});

test("an E2E read of the UI is found by what declares the method, not by the name of its type", async () => {
  for (const place of e2ePlaces) {
    for (const [owner, method] of [
      ["Locator", "count"],
      ["Page", "title"],
    ])
      for (const [shape, code] of heldAs(
        owner,
        method,
        `expect(await held?.${method}()).toBe(1);\n`
      ))
        await reportedAs(
          oneShotHead + code,
          place,
          oneShotRules,
          [diagnostic("tests/no-one-shot-ui-read", "once")],
          `${place}: ${owner}, ${shape}`
        );
    assert.deepEqual(
      await idsOf(
        `import { expect } from "@playwright/test";\ntype Locator = { count: () => Promise<number> };\ndeclare const held: Locator;\nexport {};\nexpect(await held.count()).toBe(1);\n`,
        place,
        oneShotRules
      ),
      [],
      `${place}: another type named Locator`
    );
  }
});

test("an E2E may not assert a UI state it read once and handed to a then callback", async () => {
  const found = {
    "an expression callback": `await box.count().then((n) => expect(n).toBe(3));\n`,
    "a block callback": `await box.isChecked().then((checked) => {\n  expect(checked).toBe(true);\n});\n`,
    "a callback handed over by name": `const check = (n: number) => {\n  expect(n).toBe(3);\n};\nawait box.count().then(check);\n`,
    "a declared callback handed over by name": `function check(n: number) {\n  expect(n).toBe(3);\n}\nawait box.count().then(check);\n`,
    "a callback after another": `await box\n  .textContent()\n  .then((text) => text!.trim())\n  .then((text) => expect(text).toBe("x"));\n`,
    "a converting callback handed over by name": `const trimmed = (text: string | null) => text!.trim();\nconst text = await box.textContent().then(trimmed);\nexpect(text).toBe("x");\n`,
    "a callback for each of the reads": `(await box.allTextContents()).forEach((text) => {\n  expect(text).toBe("x");\n});\n`,
    "a destructured callback parameter": `await box.allTextContents().then(([first]) => expect(first).toBe("저장"));\n`,
  };
  for (const [shape, code] of Object.entries(found))
    for (const place of e2ePlaces)
      assert.deepEqual(
        await idsOf(oneShotHead + code, place, oneShotRules),
        [diagnostic("tests/no-one-shot-ui-read", "once")],
        `${place}: ${shape}`
      );
});

test("an E2E may wait with web-first assertions, compare against a value read before an action, and read inside a retried block", async () => {
  const allowed = [
    `await expect(box).toBeChecked();\nawait expect(box).toHaveAttribute("id", /.+/);\nawait expect(box).toHaveCount(2);\nawait expect(page).toHaveTitle("홈");\n`,
    `const before = await box.isChecked();\nawait box.click();\nawait expect(box).toBeChecked({ checked: !before });\n`,
    `const loaded = await box.count();\nawait expect.poll(() => box.count()).toBeGreaterThan(loaded);\n`,
    `await expect(box).toHaveAttribute("aria-controls", (await box.getAttribute("id"))!);\n`,
    `await expect.poll(async () => (await box.textContent())?.trim()).toBe("x");\n`,
    `await expect(async () => {\n  expect(await box.count()).toBe(1);\n}).toPass();\n`,
    `const check = async () => {\n  const n = await box.count();\n  expect(n).toBe(1);\n};\nawait expect(check).toPass();\n`,
    `const read = (l: Locator) => l.getAttribute("d");\nawait expect(async () => {\n  expect(await read(box)).toBe("M0");\n}).toPass();\n`,
    `async function settledCount() {\n  expect(await box.count()).toBe(1);\n}\nawait expect(settledCount).toPass();\n`,
    `await expect\n  .poll(async () => {\n    const n = await box.count();\n    expect(n).toBeGreaterThan(0);\n    return n;\n  })\n  .toBe(2);\n`,
    `const top = () => box.evaluate((el) => el.scrollTop);\nconst before = await top();\nawait expect.poll(top).toBeLessThan(before);\n`,
    `const at = page.url();\nawait box.click();\nawait expect(page).toHaveURL(at);\n`,
    `await box.evaluate((el) => el.scrollTo(0, 0));\nawait expect(box).toHaveJSProperty("scrollTop", 0);\n`,
    `const seen = { n: await box.count(), limit: 2 };\nexpect(seen.limit).toBe(2);\n`,
    `const [n, limit] = await Promise.all([box.count(), Promise.resolve(2)]);\nexpect(limit).toBe(2);\nawait expect(box).toHaveCount(n + 1);\n`,
    `const fake = { count: async () => 1, isChecked: async () => true };\nexpect(await fake.count()).toBe(1);\nexpect(await fake.isChecked()).toBe(true);\n`,
  ];
  for (const code of allowed)
    for (const place of e2ePlaces)
      assert.deepEqual(
        await lint(oneShotHead + code, place, oneShotRules),
        [],
        `${place}: ${code}`
      );
});

test("test code may not end a start on a fixed time or count event loop turns in a row", async () => {
  /** @type {Record<string, [string, string]>} */
  const found = {
    "an expected timeout": [
      `await expect(server.start(AbortSignal.timeout(200))).rejects.toMatchObject({ name: "TimeoutError" });\n`,
      "abortAfter",
    ],
    "an expected abort in an options object": [
      `await expect(run({ signal: AbortSignal.timeout(50) })).rejects.toThrow(/AbortError/);\n`,
      "abortAfter",
    ],
    "a timed signal kept in a const": [
      `const signal = AbortSignal.timeout(100);\nawait expect(server.start(signal)).rejects.toHaveProperty("name", "TimeoutError");\n`,
      "abortAfter",
    ],
    "assert.rejects with the abort's name": [
      `await assert.rejects(server.start(AbortSignal.timeout(200)), { name: "AbortError" });\n`,
      "abortAfter",
    ],
    "two zero timers in a row": [
      `await new Promise((r) => setTimeout(r, 0));\nawait new Promise((r) => setTimeout(r, 0));\n`,
      "turns",
    ],
    "mixed turns in a block": [
      `{\n  await Promise.resolve();\n  await new Promise((r) => setImmediate(r));\n  await new Promise((r) => process.nextTick(r));\n}\n`,
      "turns",
    ],
  };
  for (const [shape, [code, kind]] of Object.entries(found))
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        waitRules,
        [diagnostic("tests/no-fixed-time-wait", kind)],
        `${place}: ${shape}`
      );
});

test("test code may bound a wait with a timed signal, or expect another failure under it", async () => {
  const allowed = [
    `await expect(check(AbortSignal.timeout(10_000))).resolves.toBeUndefined();\nawait expect(check(AbortSignal.timeout(10_000))).rejects.toThrow(/not on this computer/);\nawait expect(check(AbortSignal.timeout(10_000))).rejects.toThrow();\n`,
    `const scene = new AbortController();\nconst starting = server.start(scene.signal);\nawait arrived;\nscene.abort(new Error("stop"));\nawait expect(starting).rejects.toThrow("stop");\n`,
    `const AbortSignal = { timeout: (ms: number) => ms };\nawait expect(start(AbortSignal.timeout(1))).rejects.toMatchObject({ name: "TimeoutError" });\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(
        await lint(code, place, waitRules),
        [],
        `${place}: ${code}`
      );
});

// agent 도구의 시험은 TypeScript라 scripts/script-lint-rules.test.mjs가 Promise 규칙을 본다.
const jsPromisePlaces = [
  "scripts/gh-post.test.mjs",
  "scripts/live/provider-scenes.test.mjs",
  "apps/server/test/chaos-harness.test.mjs",
];
const jsFakePlace = "apps/web/e2e/support/misbehaving-server.mjs";
const jsPromiseHead = `import assert from "node:assert/strict";\nimport { describe, test } from "node:test";\nasync function work() {}\n`;

const markRules = ["tests/no-unmarked-later-await"];

test("tests may not make a promise, wait for something else and only then wait for it, unless they mark it with awaitedLater", async () => {
  const found = {
    "an exit event taken before another wait": `import { once } from "node:events";\nimport { spawn } from "node:child_process";\nconst child = spawn("node");\nconst exited = once(child, "exit");\nawait work();\nawait exited;\n`,
    "a promise kept while a loop waits": `const answer = reply.then((n) => n);\nfor (const _ of [1, 2]) await work();\nawait answer;\n`,
    "a promise only a later callback waits for": `const answer = work();\nconst later = async () => {\n  await answer;\n};\nawait work();\nawait later();\n`,
    "a let assigned before another wait": `let answer: Promise<void> | undefined;\nanswer = work();\nawait work();\nawait answer;\n`,
    "a promise that can reject": `import { EventEmitter } from "node:events";\nconst emitter = new EventEmitter();\nconst settled = new Promise<void>((resolve, reject) => {\n  emitter.once("done", resolve);\n  emitter.once("error", reject);\n});\nawait work();\nawait settled;\n`,
    "inside a function": `export async function run() {\n  const first = work();\n  await work();\n  await first;\n}\n`,
    // 함수 안에서 넘기지 않고 나중에 도는 콜백(정리 등)만 기다리면 그 사이의 거절은 처리기가 없다.
    "a promise only a cleanup step waits for": `export function start(defer: (step: () => Promise<void>) => void) {\n  const exited = work();\n  defer(async () => {\n    await exited;\n  });\n}\n`,
    "a module promise only a later function waits for": `const started = work();\nexport const stop = async () => {\n  await started;\n};\n`,
    // 결과를 받지 않는 호출의 인자로 넣는 것은 넘김이 아니다.
    "a promise passed to a call that does not take its result": `const answer = work();\nconst seen = (value: unknown) => value !== undefined;\nseen(answer);\nawait work();\nawait answer;\n`,
    "a promise checked with expect before another wait": `const answer = work();\nexpect(answer).toBeDefined();\nawait work();\nawait answer;\n`,
    "a destructured promise": `const [answer] = [work()];\nawait work();\nawait answer;\n`,
    "a withResolvers whose reject is handed out": `const settle = Promise.withResolvers<void>();\nprocess.once("beforeExit", () => settle.reject(new Error("exit")));\nawait work();\nawait settle.promise;\n`,
    "a destructured withResolvers with its reject": `const { promise, reject } = Promise.withResolvers<void>();\nprocess.once("beforeExit", () => reject(new Error("exit")));\nawait work();\nawait promise;\n`,
    // reject가 없어도 resolve에 거절될 수 있는 값(thenable일 수 있는 값)을 넘기거나, 무엇을 넘길지 모르는 자리에 resolve를 넘기거나,
    // 실행기가 나머지 인수로 reject까지 받으면 거절될 수 있다.
    "a gate resolved with a promise that can reject": `const gate = new Promise<void>((resolve) => resolve(work()));\nawait work();\nawait gate;\n`,
    "a gate whose executor takes the rest of its arguments": `const gate = new Promise<void>((...settle) => process.once("beforeExit", () => settle[1](new Error("exit"))));\nawait work();\nawait gate;\n`,
    "a gate whose resolve goes to a callback that may pass anything": `declare function later(callback: (...values: any[]) => void): void;\nconst gate = new Promise<void>((resolve) => later(resolve));\nawait work();\nawait gate;\n`,
    // object·{}처럼 무엇이든 담는 타입은 thenable이 아님을 증명하지 못한다. function 실행기는 arguments로 reject에 닿는다.
    "a gate resolved with an open object": `declare function make(): object;\nconst gate = new Promise<object>((resolve) => resolve(make()));\nawait work();\nawait gate;\n`,
    "a gate whose function executor reaches its reject through arguments": `const gate = new Promise<void>(function (resolve) {\n  process.once("beforeExit", () => arguments[1](new Error("exit")));\n  process.once("exit", () => resolve());\n});\nawait work();\nawait gate;\n`,
    "a withResolvers resolved with a promise": `const gate = Promise.withResolvers<void>();\nprocess.once("beforeExit", () => gate.resolve(work()));\nawait work();\nawait gate.promise;\n`,
    "a destructured withResolvers resolved with a promise": `const { promise, resolve } = Promise.withResolvers<void>();\nprocess.once("beforeExit", () => resolve(work()));\nawait work();\nawait promise;\n`,
    // 값을 넘긴 Promise.resolve는 그 값의 거절을 따른다.
    "a resolved promise of a promise": `const answer = Promise.resolve(work());\nawait work();\nawait answer;\n`,
    // 자기 생성자를 둔 하위 클래스는 실행기를 어떻게 부르는지 모른다.
    "a subclass with its own constructor": `class Watched extends Promise<void> {\n  constructor(executor: (resolve: () => void, reject: (error: unknown) => void) => void) {\n    super(executor);\n  }\n}\nlet release = () => {};\nconst gate = new Watched((resolve) => (release = resolve));\nawait work();\nrelease();\nawait gate;\n`,
    // 받은 Promise도 함수가 시작할 때 만든 것과 같다.
    "a promise parameter waited after another wait": `export async function expectExit(exited: Promise<void>) {\n  await work();\n  await exited;\n}\n`,
    // 다른 값이 먼저 이행할 수 있는 race는 그 Promise의 뒤 거절을 보지 않는다(awaitedLater의 기다림 판정과 같다).
    "a race another value may win": `const answer = work();\nawait Promise.race([answer, work()]);\nawait work();\n`,
    // 한 분기에서만 넘기면 다른 길에서는 넘기지 않은 채 다른 것을 기다린다.
    "a hand-over in one branch": `const answer = work();\nif (Math.random() > 0.5) await answer;\nawait work();\nawait answer;\n`,
    // 기다린 것은 대입의 결과가 아니라 다른 값이다.
    "a let assigned beside another wait": `let answer: Promise<void> | undefined;\nawait [(answer = work())];\nawait work();\nawait answer;\n`,
    // 돌려주는 객체에 넣어도 그 전에 다른 것을 기다리면 그 사이는 처리기가 없다. 객체를 기다리는 것은 그 속성을 기다리는 것이 아니다.
    "a promise returned in an object after another wait": `export async function start() {\n  const exited = work();\n  await work();\n  return { exited };\n}\n`,
    "a promise put in an awaited object": `const answer = work();\nawait { answer };\nawait work();\nawait answer;\n`,
    // if·조건식이 양쪽에서 넘겨도, 조건 안에서 먼저 기다리거나 한쪽이 먼저 다른 것을 기다리면 그 사이는 처리기가 없다.
    "a wait in the condition of an if that hands over on both sides": `const answer = work();\nif ((await reply) > 0) await answer;\nelse await answer;\n`,
    "a wait in the condition of a conditional that hands over on both sides": `const answer = work();\nexport const seen = (await reply) > 0 ? await answer : await answer;\n`,
    "one side waits for something else first": `const answer = work();\nif (Math.random() > 0.5) {\n  await work();\n  await answer;\n} else await answer;\n`,
    // 같은 파일의 함수는 몸으로 본다: 받은 Promise를 담아 두기만 하면 넘김이 아니다. 함수 타입만 있는 콜백은 무엇을 하는지 모른다.
    "a same-file function that keeps the promise": `const tasks: Promise<void>[] = [];\nfunction remember(task: Promise<void>) {\n  tasks.push(task);\n}\nconst answer = work();\nremember(answer);\nawait work();\nawait Promise.all(tasks);\n`,
    "a callback parameter typed as a function": `export async function run(hold: (p: Promise<void>) => void) {\n  const answer = work();\n  hold(answer);\n  await work();\n  await answer;\n}\n`,
  };
  for (const [shape, code] of Object.entries(found))
    for (const place of promisePlaces)
      assert.deepEqual(
        await idsOf(promiseHead(place) + code, place, markRules),
        [diagnostic("tests/no-unmarked-later-await", "unmarked")],
        `${place}: ${shape}`
      );
  assert.deepEqual(
    await idsOf(
      `import { once } from "node:events";\nimport { spawn } from "node:child_process";\nconst child = spawn("node");\nconst exited = once(child, "exit");\nawait once(child, "spawn");\nawait exited;\n`,
      "scripts/live/provider-scenes.test.mjs",
      markRules
    ),
    [diagnostic("tests/no-unmarked-later-await", "unmarked")]
  );
  const allowed = [
    `const a = work();\nconst b = work();\nawait Promise.all([a, b]);\nawait work();\n`,
    `import { awaitedLater } from "@babojubot/process/test-cleanup";\nconst a = awaitedLater(work());\nawait work();\nawait a;\n`,
    // 거절할 수 없는 gate: 실행기가 reject를 받지 않고 resolve만 밖에 넘긴다.
    `let release = () => {};\nconst gate = new Promise<void>((resolve) => {\n  release = resolve;\n});\nawait work();\nrelease();\nawait gate;\n`,
    `const held: { release?: () => void } = {};\nconst gate = new Promise<void>((resolve) => (held.release = resolve));\nawait work();\nawait gate;\n`,
    `const count = 1;\nawait work();\nexport const total = count + 1;\n`,
    // 같은 함수에서 넘긴 뒤에는 콜백이 다시 기다려도 된다. 표시한 것, 거절할 수 없는 gate도 콜백이 기다려도 된다.
    `export function start(defer: (step: () => Promise<void>) => void) {\n  const exited = work();\n  defer(async () => {\n    await exited;\n  });\n  return exited;\n}\n`,
    `import { awaitedLater } from "@babojubot/process/test-cleanup";\nexport function start(defer: (step: () => Promise<void>) => void) {\n  const exited = awaitedLater(work());\n  defer(async () => {\n    await exited;\n  });\n}\n`,
    `export function start(defer: (step: () => Promise<void>) => void) {\n  let release = () => {};\n  const gate = new Promise<void>((resolve) => (release = resolve));\n  defer(async () => {\n    release();\n    await gate;\n  });\n}\n`,
    // reject를 쓰지 않는 withResolvers는 거절할 수 없는 gate다.
    `const gate = Promise.withResolvers<void>();\nawait work();\ngate.resolve();\nawait gate.promise;\n`,
    `const { promise, resolve } = Promise.withResolvers<void>();\nawait work();\nresolve();\nawait promise;\n`,
    `const answer = work();\nconst both = Promise.all([answer, work()]);\nawait both;\n`,
    // allSettled는 결과로 받고, 다른 값이 거절만 하는 race(시한)는 그 Promise로 끝난다.
    `const answer = work();\nconst [first] = await Promise.allSettled([answer]);\nexpect(first.status).toBe("fulfilled");\nawait work();\n`,
    `const answer = work();\nawait Promise.race([answer, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 1000))]);\nawait work();\n`,
    // 결과를 받는 호출에 그 자리에서 넘긴 콜백이 돌려주면 그 호출이 받은 것이다.
    `const answer = work();\nawait expect(() => answer).rejects.toThrow("x");\nawait work();\n`,
    // reject를 받지 않는 실행기는 거절할 수 없다(실행기가 동기로 던지는 것만 빼고).
    `const stuck = new Promise<void>(() => {\n  work();\n});\nawait work();\nawait stuck;\n`,
    `const closed = new Promise<void>((resolve) => process.once("beforeExit", () => resolve()));\nawait work();\nawait closed;\n`,
    // thenable이 아님이 타입으로 증명되는 값으로만 이행해도 거절할 수 없다(값을 넘기는 콜백 자리의 첫 인수 타입도 같다).
    `const code = new Promise<number>((resolve) => process.once("beforeExit", () => resolve(1)));\nawait work();\nawait code;\n`,
    `declare function later(callback: (code: number) => void): void;\nconst code = new Promise<number>((resolve) => later(resolve));\nawait work();\nawait code;\n`,
    // 반복의 몸 안에서 만들고 넘기면 그 몸 안에서는 한 길이다.
    `for (const n of [1, 2]) {\n  const answer = work();\n  await answer;\n  await work();\n}\n`,
    // if와 else가 모두 넘기면 그 if가 넘긴 것이다.
    `const answer = work();\nif (Math.random() > 0.5) await expect(answer).rejects.toThrow("x");\nelse await answer;\nawait work();\n`,
    // then이 함수가 아닌 속성은 Promise가 아니다.
    `type Scene = { then?: "hold" | "stop" };\nexport async function start(scene: Scene) {\n  await work();\n  return scene;\n}\n`,
    // 거절만 하는 시한은 const에 담아도 시한이고, race에 넣은 시한 자신도 넘긴 것이다(시한은 경주를 끝내려고만 있다).
    `const expired = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("late")), 1000));\nconst answer = work();\nawait Promise.race([answer, expired]);\nawait work();\n`,
    // Promise의 실행기는 그 자리에서 돈다.
    `export function unless<T>(until: Promise<T>) {\n  return new Promise<T>((resolve, reject) => {\n    until.then(resolve, reject);\n  });\n}\n`,
    `export async function both(exited: Promise<void>) {\n  await Promise.all([exited, work()]);\n  await work();\n}\n`,
    // 값 없이 이행한 Promise는 거절할 수 없다.
    `let pending = Promise.resolve();\nawait work();\nawait pending;\npending = Promise.resolve();\n`,
    // 생성자를 두지 않은 Promise 하위 클래스의 gate는 전역 Promise의 실행기를 그대로 쓴다.
    `class Watched extends Promise<void> {}\nlet release = () => {};\nconst gate = new Watched((resolve) => (release = resolve));\nawait work();\nrelease();\nawait gate;\n`,
    // 대입한 그 자리에서 기다리면 넘겨받은 것이다.
    `let answer: Promise<void> | undefined;\nawait (answer = work());\nawait work();\nawait answer;\n`,
    // 돌려주는 객체(화살표 함수의 몸 포함)에 넣으면 부른 쪽에 넘긴 것이다. 부른 쪽이 받은 이름을 다시 본다.
    `export function start(defer: (step: () => Promise<void>) => void) {\n  const exited = work();\n  defer(async () => {\n    await exited;\n  });\n  return { exited, other: 1 };\n}\n`,
    `export const start = () => {\n  const exited = work();\n  const later = () => exited;\n  return { done: { exited }, later } as const;\n};\n`,
    `export const start = (made: Promise<void>) => ({ made });\n`,
    // 실행기가 아무것도 받지 않고 아무것도 하지 않으면 끝나지 않는 Promise다. 거절할 수 없다.
    `const stuck = new Promise<void>(() => undefined);\nawait work();\nawait Promise.race([stuck, work()]);\n`,
    `const stuck = new Promise<void>(() => {});\nawait work();\nawait Promise.race([stuck, work()]);\n`,
  ];
  for (const code of allowed)
    for (const place of promisePlaces)
      assert.deepEqual(
        await idsOf(promiseHead(place) + code, place, markRules),
        [],
        `${place}: ${code}`
      );
  // 저장소의 도움이 Promise 타입으로 받는 인자는 어느 자리든 넘긴 것이다. 그 도움은 자기 파일에서 같은 검사를 받는다.
  assert.deepEqual(
    await idsOf(
      `import { withinOn, type Timers } from "./within.ts";\ndeclare function work(): Promise<void>;\ndeclare const timers: Timers;\nconst held = work();\nawait withinOn(timers, held, 10, () => new Error("the held work"));\nawait work();\nawait held;\n`,
      "packages/process/src/main.test.ts",
      markRules
    ),
    []
  );
});

test("JS tests may not leave a promise unawaited either, while node:test's own test calls stay as they are", async () => {
  const found = [
    [
      `work();\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    [
      `void work();\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    [
      `assert.rejects(work());\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    [
      `process.once("beforeExit", async () => {\n  await work();\n});\n`,
      diagnostic(
        "@typescript-eslint/no-misused-promises",
        "voidReturnArgument"
      ),
    ],
  ];
  for (const [code, id] of found)
    for (const place of [...jsPromisePlaces, jsFakePlace]) {
      await reportedAs(
        jsPromiseHead + code,
        place,
        promiseRules,
        [id],
        `${place}: ${code}`
      );
    }
  const awaited = `await work();\nawait assert.rejects(work());\n`;
  assert.deepEqual(
    await lint(jsPromiseHead + awaited, jsFakePlace, promiseRules),
    [],
    jsFakePlace
  );
  const allowed = `${awaited}test("runs", async () => {\n  await work();\n});\ndescribe("group", () => {\n  test("inside", () => {});\n});\n`;
  for (const place of jsPromisePlaces)
    assert.deepEqual(
      await lint(jsPromiseHead + allowed, place, promiseRules),
      [],
      place
    );
});

const laterRules = ["tests/no-unawaited-later"];
const laterImport = `import { awaitedLater } from "@babojubot/process/test-cleanup";\n`;
const laterHead = `const p = Promise.resolve(1);\nconst use = (value) => value;\nconst child = {};\n`;

test("a promise marked with awaitedLater must be stored and awaited later in the same file", async () => {
  /** @type {Record<string, [string, string]>} */
  const found = {
    "a dropped call": [
      `${laterImport}${laterHead}awaitedLater(p);\n`,
      "notStored",
    ],
    "an awaited call": [
      `${laterImport}${laterHead}await awaitedLater(p);\n`,
      "notStored",
    ],
    "a call passed on": [
      `${laterImport}${laterHead}use(awaitedLater(p));\n`,
      "notStored",
    ],
    "a let": [
      `${laterImport}${laterHead}let later = awaitedLater(p);\nawait later;\n`,
      "notStored",
    ],
    "a const never awaited": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nuse(later);\n`,
      "notAwaited",
    ],
    "a const only chained": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nlater.then(() => 1);\n`,
      "notAwaited",
    ],
    // 돌려주지 않은 객체 식에 넣기, 객체를 기다리기는 기다림이 아니다.
    "a const put in an object kept": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nexport const kept = { later };\n`,
      "notAwaited",
    ],
    "a const put in an awaited object": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait { later };\n`,
      "notAwaited",
    ],
    "a property never awaited": [
      `${laterImport}${laterHead}child.exited = awaitedLater(p);\nuse(child.exited);\n`,
      "notAwaited",
    ],
    "a same-name property of another object": [
      `${laterImport}${laterHead}const other = {};\nchild.exited = awaitedLater(p);\nawait other.exited;\n`,
      "notAwaited",
    ],
    "the same object under another name": [
      `${laterImport}${laterHead}child.exited = awaitedLater(p);\nconst alias = child;\nawait alias.exited;\n`,
      "notAwaited",
    ],
    "a shorter path": [
      `${laterImport}${laterHead}child.run = {};\nchild.run.exited = awaitedLater(p);\nawait child.exited;\n`,
      "notAwaited",
    ],
    "a property of a call result": [
      `${laterImport}${laterHead}const make = () => child;\nmake().exited = awaitedLater(p);\nawait make().exited;\n`,
      "notAwaited",
    ],
    "a computed property": [
      `${laterImport}${laterHead}const key = "exited";\nchild[key] = awaitedLater(p);\nawait child[key];\n`,
      "notAwaited",
    ],
    "an aliased import": [
      `import { awaitedLater as later } from "@babojubot/process/test-cleanup";\n${laterHead}later(p);\n`,
      "notStored",
    ],
    // 상대 경로로 가져온 것은 자리마다 실제 test-cleanup.ts를 가리키는 경로로 아래 "awaitedLater is told by the file it comes from"이
    // 본다. 모든 자리에 같은 `../test-cleanup.ts`를 쓰면 다른 파일을 가리킨다.
    "a namespace import": [
      `import * as cleanup from "@babojubot/process/test-cleanup";\n${laterHead}cleanup.awaitedLater(p);\n`,
      "notStored",
    ],
    "a const alias": [
      `${laterImport}${laterHead}const mark = awaitedLater;\nmark(p);\n`,
      "notStored",
    ],
    "the function passed as a value": [
      `${laterImport}${laterHead}[p].map(awaitedLater);\n`,
      "notCalled",
    ],
    "a const taken from the namespace": [
      `import * as cleanup from "@babojubot/process/test-cleanup";\n${laterHead}const mark = cleanup.awaitedLater;\nmark(p);\n`,
      "notStored",
    ],
    "a name destructured from the namespace": [
      `import * as cleanup from "@babojubot/process/test-cleanup";\n${laterHead}const { awaitedLater: mark } = cleanup;\nmark(p);\n`,
      "notStored",
    ],
    "an alias of the namespace": [
      `import * as cleanup from "@babojubot/process/test-cleanup";\n${laterHead}const tools = cleanup;\ntools.awaitedLater(p);\n`,
      "notStored",
    ],
    "a name destructured from a dynamic import": [
      `${laterHead}const { awaitedLater } = await import("@babojubot/process/test-cleanup");\nawaitedLater(p);\n`,
      "notStored",
    ],
    "a const alias of a name taken from the namespace": [
      `import * as cleanup from "@babojubot/process/test-cleanup";\n${laterHead}const { awaitedLater } = cleanup;\nconst mark = awaitedLater;\nmark(p);\n`,
      "notStored",
    ],
    "a name taken from a renamed createRequire": [
      `import { createRequire as make } from "node:module";\nconst load = make(import.meta.url);\nconst { awaitedLater: mark } = load("@babojubot/process/test-cleanup");\n${laterHead}mark(p);\n`,
      "notStored",
    ],
    "a name taken from a createRequire function": [
      `import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nconst { awaitedLater: mark } = load("@babojubot/process/test-cleanup");\n${laterHead}mark(p);\n`,
      "notStored",
    ],
    // 다시 내보내면 다른 파일에서 부른 결과를 따라갈 수 없다.
    "a re-export": [
      `export { awaitedLater } from "@babojubot/process/test-cleanup";\n`,
      "notCalled",
    ],
    // 상대 경로의 다시 내보내기는 자리마다 실제 파일을 가리키는 경로로 "awaitedLater is told by the file it comes from"이 본다.
    "a renamed re-export": [
      `export { awaitedLater as later } from "@babojubot/process/test-cleanup";\n`,
      "notCalled",
    ],
    "a re-export of the whole module": [
      `export * from "@babojubot/process/test-cleanup";\n`,
      "notCalled",
    ],
    // 기다림은 그 Promise의 결과를 받는 호출만이다. 무관한 호출의 인자로 넣고 그 호출을 기다려도 기다린 것이 아니다.
    "an await around an unrelated call": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Boolean(later);\n`,
      "notAwaited",
    ],
    "an await around a global method": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait console.log(later);\n`,
      "notAwaited",
    ],
    "an await around a local function that drops its argument": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst noop = (value) => value !== undefined;\nawait noop(later);\n`,
      "notAwaited",
    ],
    // 내장·외부 패키지의 함수는 결과를 받는지 알 수 없다. 이 저장소의 시험 도움만 따라갈 수 없어도 기다림으로 본다.
    "an await around an imported built-in function": [
      `${laterImport}import { inspect } from "node:util";\n${laterHead}const later = awaitedLater(p);\nawait inspect(later);\n`,
      "notAwaited",
    ],
    "an await around a method of a built-in namespace": [
      `${laterImport}import * as fsp from "node:fs/promises";\n${laterHead}const later = awaitedLater(p);\nawait fsp.readFile(later);\n`,
      "notAwaited",
    ],
    "a second argument of Promise.all": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Promise.all([], later);\n`,
      "notAwaited",
    ],
    "a second argument of Promise.race": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Promise.race([p], later);\n`,
      "notAwaited",
    ],
    "a promise passed to Promise.all without an array": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Promise.all(later);\n`,
      "notAwaited",
    ],
    "the message argument of expect": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait expect(p, later).resolves.toBe(1);\n`,
      "notAwaited",
    ],
    "a later argument of an imported helper": [
      `${laterImport}import { within } from "./support.ts";\n${laterHead}const later = awaitedLater(p);\nawait within(1000, later);\n`,
      "notAwaited",
    ],
    "a later argument of a helper from a namespace import": [
      `${laterImport}import * as support from "./support.ts";\n${laterHead}const later = awaitedLater(p);\nawait support.within(1000, later);\n`,
      "notAwaited",
    ],
    "an await of an array that holds it": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait [later];\n`,
      "notAwaited",
    ],
    "a switch without default that awaits in every case": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nswitch (Math.random() > 0.5) {\n  case true:\n    await later;\n    break;\n  case false:\n    await later;\n}\n`,
      "awaitedInBranch",
    ],
    "nested ifs with one leaf that does not await": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nif (Math.random() > 0.5) {\n  if (Math.random() > 0.5) await later;\n  else use(1);\n} else await later;\n`,
      "awaitedInBranch",
    ],
    "an expect that neither rejects nor resolves": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait expect(later).toBeInstanceOf(Promise);\n`,
      "notAwaited",
    ],
    "a property read that is not then, catch or finally": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait later.constructor;\n`,
      "notAwaited",
    ],
    // 한 분기에서만 기다리면 다른 길에서 거절이 감춰진다.
    "an await in one branch of an if": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nif (Math.random() > 0.5) await later;\n`,
      "awaitedInBranch",
    ],
    "an await behind &&": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst wanted = Math.random() > 0.5;\nwanted && (await later);\n`,
      "awaitedInBranch",
    ],
    "an await in one arm of a conditional expression": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait (Math.random() > 0.5 ? later : p);\n`,
      "awaitedInBranch",
    ],
    "an await in a loop that may not run": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nfor (const _ of []) await later;\n`,
      "awaitedInBranch",
    ],
    "an await only in a catch": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\ntry {\n  use(1);\n} catch {\n  await later;\n}\n`,
      "awaitedInBranch",
    ],
    "a property awaited in one branch": [
      `${laterImport}${laterHead}child.exited = awaitedLater(p);\nif (Math.random() > 0.5) await child.exited;\n`,
      "awaitedInBranch",
    ],
    "a local function that awaits its argument in one branch": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst wait = async (value) => {\n  if (Math.random() > 0.5) await value;\n};\nawait wait(later);\n`,
      "awaitedInBranch",
    ],
    "an await in a function nobody calls": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst never = async () => {\n  await later;\n};\n`,
      "notAwaited",
    ],
    "an await in a function only an uncalled function calls": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nasync function inner() {\n  await later;\n}\nconst outer = () => inner();\n`,
      "notAwaited",
    ],
    // 함수를 읽기만 하는 것(인자로 넘기기·다른 이름에 담기)은 부르는 것이 아니다. 넘겨받은 쪽이 부르는지는 모른다.
    "an await in a function that is only logged": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst never = async () => {\n  await later;\n};\nconsole.log(never);\n`,
      "notAwaited",
    ],
    "an await in a function that is only given another name": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nasync function never() {\n  await later;\n}\nconst alias = never;\nuse(alias);\n`,
      "notAwaited",
    ],
    "an await in a named function handed to another function as a callback": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst wait = async () => {\n  await later;\n};\nsetTimeout(wait, 0);\n`,
      "notAwaited",
    ],
    "an await after an early return": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nexport async function run() {\n  return 1;\n  await later;\n}\n`,
      "notAwaited",
    ],
    // 다른 Promise가 먼저 이행할 수 있는 race·any는 표시한 Promise가 정해지기 전에 끝나, 그 뒤의 거절을 기다리지 않고 지나간다.
    // 시한은 거절로 설계한다(공용 within, @babojubot/process/test-support).
    "a Promise.race with a promise that may settle first": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Promise.race([later, Promise.resolve()]);\n`,
      "notAwaited",
    ],
    "a Promise.any with a promise that may fulfil first": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Promise.any([p, later]);\n`,
      "notAwaited",
    ],
    "an await in a function called in one branch": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst wait = async () => {\n  await later;\n};\nif (Math.random() > 0.5) await wait();\n`,
      "awaitedInBranch",
    ],
    "an await in a callback written in one branch": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nif (Math.random() > 0.5)\n  test("waits", async () => {\n    await later;\n  });\n`,
      "awaitedInBranch",
    ],
    "an await in a function only a function called in one branch calls": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nasync function inner() {\n  await later;\n}\nconst outer = async () => {\n  await inner();\n};\nconst wanted = Math.random() > 0.5;\nwanted && (await outer());\n`,
      "awaitedInBranch",
    ],
    // 다른 값이 거절만 하는 race·any도, 그 조합의 거절을 받아 성공으로 바꾸는 자리(expect(…).rejects, .catch, then의 거절 처리기,
    // try/catch)에서는 시한의 거절로 끝나 표시한 Promise를 보지 않고 통과한다.
    "a deadline race whose rejection an expect takes as success": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait expect(Promise.race([later, new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 1000))])).rejects.toThrow("late");\n`,
      "notAwaited",
    ],
    "a deadline race whose rejection a catch handler takes": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Promise.race([later, new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 1000))]).catch(() => undefined);\n`,
      "notAwaited",
    ],
    "a deadline race whose rejection a then handler takes": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Promise.any([later, new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 1000))]).then(use, () => undefined);\n`,
      "notAwaited",
    ],
    // try/catch로 받으면 거절이 나지 않은 길만 덮는다. catch에서 다시 기다려야 모든 길이다.
    "a deadline race awaited in a try whose catch does not await again": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\ntry {\n  await Promise.race([later, new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 1000))]);\n} catch {\n  use(1);\n}\n`,
      "awaitedInBranch",
    ],
    "a repository timeout helper whose rejection an expect takes as success": [
      `${laterImport}${laterHead}import { within } from "./support.ts";\nconst later = awaitedLater(p);\nawait expect(within(later, 1000)).rejects.toThrow();\n`,
      "notAwaited",
    ],
    "a local timeout helper that fulfils when the time runs out": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst within = async (value, ms) =>\n  Promise.race([value, new Promise((resolve) => setTimeout(() => resolve(undefined), ms))]);\nawait within(later, 1000);\n`,
      "notAwaited",
    ],
  };
  for (const [shape, [code, kind]] of Object.entries(found))
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        laterRules,
        [diagnostic("tests/no-unawaited-later", kind)],
        `${place}: ${shape}`
      );
});

test("a deadline wait whose rejection is wrapped with its cause and thrown again on every path still waits", async () => {
  const allowed = [
    `import { within } from "./support.ts";\nconst later = awaitedLater(p);\nawait within(later, 1000).catch((error) => {\n  throw new Error("the work did not end", { cause: error });\n});\n`,
    `import { within } from "./support.ts";\nconst later = awaitedLater(p);\ntry {\n  await within(later, 1000);\n} catch (error) {\n  throw new Error("the work did not end", { cause: error });\n}\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(
        await idsOf(laterImport + laterHead + code, place, laterRules),
        [],
        `${place}: ${code}`
      );
  // 한 분기에서만 다시 던지면 나머지 길에서 시한의 거절을 삼킨다.
  const oneBranch = `import { within } from "./support.ts";\nconst later = awaitedLater(p);\nawait within(later, 1000).catch((error) => {\n  if (error instanceof TypeError) throw new Error("failed", { cause: error });\n});\n`;
  for (const place of testPlaces)
    assert.deepEqual(
      await idsOf(laterImport + laterHead + oneBranch, place, laterRules),
      [diagnostic("tests/no-unawaited-later", "notAwaited")],
      place
    );
});

/** 거절만 할 수 있는 Promise(시한). race·any에서 표시한 Promise보다 먼저 이행할 수 없다. */
const rejectsLate =
  'new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 1000))';

test("a promise marked with awaitedLater may be awaited, collected, expected, returned or read back from its property", async () => {
  const allowed = [
    `const later = awaitedLater(p);\nawait later;\n`,
    `const later = awaitedLater(p);\nawait Promise.all([later, p]);\n`,
    `const later = awaitedLater(p);\nawait expect(later).rejects.toThrow("x");\n`,
    `const later = awaitedLater(p);\nawait use(later.catch(() => undefined));\n`,
    `export function start() {\n  const later = awaitedLater(p);\n  return later;\n}\n`,
    `const later = awaitedLater(p);\nexport const read = () => later;\n`,
    // 대입 식의 값은 대입한 값이다: 한 번만 만들어 두는 stopped ??= stop()도 그 결과를 돌려준다.
    `const later = awaitedLater(p);\nlet stopped;\nconst stopOnce = async () => {\n  await Promise.race([later, ${rejectsLate}]);\n};\nexport const stop = () => (stopped ??= stopOnce());\n`,
    `child.exited = awaitedLater(p);\nexport async function wait() {\n  return await Promise.race([child.exited, ${rejectsLate}]);\n}\n`,
    `child.exited = awaitedLater(p);\nawait child.exited;\n`,
    // 깊은 경로, this.
    `child.run = {};\nchild.run.exited = awaitedLater(p);\nawait child.run.exited;\n`,
    `export class Server {\n  start() {\n    this.exited = awaitedLater(p);\n  }\n  async stop() {\n    await this.exited;\n  }\n}\n`,
    // 같은 파일의 함수는 받은 인자를 기다리는지 따라간다.
    `const later = awaitedLater(p);\nconst wait = async (value) => {\n  await value;\n};\nawait wait(later);\n`,
    `const later = awaitedLater(p);\nfunction race(value) {\n  return Promise.race([value, ${rejectsLate}]);\n}\nawait race(later);\n`,
    // race·any는 다른 쪽이 거절만 할 수 있을 때(시한) 표시한 Promise의 결과를 받는다.
    `const later = awaitedLater(p);\nawait Promise.any([later, ${rejectsLate}]);\n`,
    `const later = awaitedLater(p);\nconst run = async () => {\n  await later;\n};\nawait run();\n`,
    `const later = awaitedLater(p);\nexport async function run() {\n  await later;\n}\n`,
    `const later = awaitedLater(p);\ntest("waits", async () => {\n  await later;\n});\n`,
    `const later = awaitedLater(p);\nasync function inner() {\n  await later;\n}\nexport const outer = () => inner();\n`,
    // 시한 race를 try에서 기다리고 catch에서 표시한 Promise를 다시 기다리면 모든 길이다.
    `const later = awaitedLater(p);\ntry {\n  await Promise.race([later, ${rejectsLate}]);\n} catch {\n  await later.catch(() => undefined);\n}\n`,
    // 돌려준 함수(반환값, 반환하는 객체 식의 속성 값)는 내보내기처럼 받은 쪽이 부른다.
    `export function start() {\n  const later = awaitedLater(p);\n  const stop = async () => {\n    await later;\n  };\n  return { stop };\n}\n`,
    // 돌려주는 객체 식의 속성 값은 돌려준 것이다(받은 쪽이 기다린다).
    `export async function open() {\n  const later = awaitedLater(p);\n  await use(1);\n  return { later };\n}\n`,
    `export async function open() {\n  const later = awaitedLater(p);\n  await use(1);\n  return { ...child, closed: later };\n}\n`,
    `const later = awaitedLater(p);\nconst wait = async () => {\n  await later;\n};\nif (Math.random() > 0.5) await wait();\nelse await wait();\n`,
    `const later = awaitedLater(p);\nawait expect(later).resolves.toBe(1);\n`,
    `const later = awaitedLater(p);\nawait later.finally(() => undefined);\n`,
    // try 블록 안의 기다림은 분기가 아니다.
    `const later = awaitedLater(p);\nif (Math.random() > 0.5) await later;\nelse await Promise.all([later]);\n`,
    `const later = awaitedLater(p);\nif (Math.random() > 0.5) use(1);\nawait later;\n`,
    `const later = awaitedLater(p);\ntry {\n  await later;\n} finally {\n  use(1);\n}\n`,
    `const later = awaitedLater(p);\nswitch (Math.floor(Math.random() * 3)) {\n  case 0:\n  case 1:\n    await later;\n    break;\n  default:\n    await later;\n}\n`,
    `const later = awaitedLater(p);\nif (Math.random() > 0.5) {\n  if (Math.random() > 0.5) await later;\n  else await later;\n} else await later;\n`,
    `export function mark(awaitedLater, value) {\n  awaitedLater(value);\n}\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(
        await lint(laterImport + laterHead + code, place, laterRules),
        [],
        `${place}: ${code}`
      );
  for (const code of [
    `const awaitedLater = (x) => x;\nconst p = Promise.resolve(1);\nawaitedLater(p);\n`,
    `import { awaitedLater } from "./elsewhere.mjs";\nconst p = Promise.resolve(1);\nawaitedLater(p);\n`,
  ])
    for (const place of testPlaces)
      assert.deepEqual(
        await lint(code, place, laterRules),
        [],
        `${place}: ${code}`
      );
});

test("a marked promise counts as awaited in the first argument array of a repository helper declared to take Promises, and only there", async () => {
  const place = "apps/server/test/main.test.ts";
  const rules = [...laterRules, ...markRules];
  const head = `${laterImport}import { combinedFailure } from "@babojubot/contracts";\nimport { allOwned } from "./support.ts";\ndeclare function work(): Promise<void>;\nconst later = awaitedLater(work());\nconst other = awaitedLater(work());\nawait work();\n`;
  assert.deepEqual(
    await idsOf(`${head}await allOwned([later, other]);\n`, place, rules),
    []
  );
  for (const code of [
    // 첫 매개변수가 Promise의 배열이 아닌 도움
    `throw combinedFailure([later, other], "both");\n`,
    // 둘째 인자로 넣은 배열
    `await allOwned([], [later, other]);\n`,
    // 결과를 기다리지 않은 호출
    `allOwned([later, other]).then(() => undefined, () => undefined);\n`,
  ])
    assert.deepEqual(
      await idsOf(head + code, place, rules),
      [
        diagnostic("tests/no-unawaited-later", "notAwaited"),
        diagnostic("tests/no-unawaited-later", "notAwaited"),
      ],
      code
    );
});

// 함수 안의 기다림은 그 함수의 결과가 거절되는 것이라, 부르는 자리에서 그 결과를 받는 모양(expect(…).rejects·.catch·then의
// 거절 처리기·allSettled·try/catch)까지 본다. 각 줄은 [직접 쓴 모양, 함수로 뽑은 모양들…, 기대한 메시지 종류 또는 null(통과)]이다.
test("a deadline wait gets the same verdict written directly or moved into a local function", async () => {
  const race = `Promise.race([later, ${rejectsLate}])`;
  const pairs = [
    [
      `const later = awaitedLater(p);\nawait expect(${race}).rejects.toThrow("late");\n`,
      `const later = awaitedLater(p);\nasync function wait() {\n  await ${race};\n}\nawait expect(wait()).rejects.toThrow("late");\n`,
      `const later = awaitedLater(p);\nconst wait = () => ${race};\nawait expect(wait()).rejects.toThrow("late");\n`,
      `const later = awaitedLater(p);\nasync function inner() {\n  await ${race};\n}\nasync function outer() {\n  return await inner();\n}\nawait expect(outer()).rejects.toThrow("late");\n`,
      `const later = awaitedLater(p);\nawait expect(\n  (async () => {\n    await ${race};\n  })()\n).rejects.toThrow("late");\n`,
      "notAwaited",
    ],
    [
      `const later = awaitedLater(p);\nawait ${race}.catch(() => undefined);\n`,
      `const later = awaitedLater(p);\nconst wait = async () => {\n  await ${race};\n};\nawait wait().catch(() => undefined);\n`,
      `const later = awaitedLater(p);\nawait p\n  .then(async () => {\n    await ${race};\n  })\n  .catch(() => undefined);\n`,
      "notAwaited",
    ],
    [
      `const later = awaitedLater(p);\nawait ${race}.then(use, () => undefined);\n`,
      `const later = awaitedLater(p);\nconst wait = async () => {\n  await ${race};\n};\nawait wait().then(use, () => undefined);\n`,
      "notAwaited",
    ],
    [
      `const later = awaitedLater(p);\nawait Promise.allSettled([${race}]);\n`,
      `const later = awaitedLater(p);\nconst wait = async () => {\n  await ${race};\n};\nawait Promise.allSettled([wait()]);\n`,
      "notAwaited",
    ],
    [
      `import { within } from "./support.ts";\nconst later = awaitedLater(p);\nawait expect(within(later, 1000)).rejects.toThrow();\n`,
      `import { within } from "./support.ts";\nconst later = awaitedLater(p);\nconst wait = () => within(later, 1000);\nawait expect(wait()).rejects.toThrow();\n`,
      "notAwaited",
    ],
    [
      `const later = awaitedLater(p);\ntry {\n  await ${race};\n} catch {\n  use(1);\n}\n`,
      `const later = awaitedLater(p);\nconst wait = async () => {\n  await ${race};\n};\ntry {\n  await wait();\n} catch {\n  use(1);\n}\n`,
      "awaitedInBranch",
    ],
    // 결과의 거절이 전파되는 자리면 직접 쓴 것처럼 통과한다.
    [
      `const later = awaitedLater(p);\nawait ${race};\n`,
      `const later = awaitedLater(p);\nasync function wait() {\n  await ${race};\n}\nawait wait();\n`,
      `const later = awaitedLater(p);\nasync function inner() {\n  await ${race};\n}\nasync function outer() {\n  return await inner();\n}\nawait outer();\n`,
      `const later = awaitedLater(p);\nawait (async () => {\n  await ${race};\n})();\n`,
      `const later = awaitedLater(p);\nawait p.then(async () => {\n  await ${race};\n});\n`,
      null,
    ],
    [
      `const later = awaitedLater(p);\nawait expect(${race}).resolves.toBe(1);\n`,
      `const later = awaitedLater(p);\nconst wait = () => ${race};\nawait expect(wait()).resolves.toBe(1);\n`,
      null,
    ],
    [
      `const later = awaitedLater(p);\ntry {\n  await ${race};\n} catch {\n  await later.catch(() => undefined);\n}\n`,
      `const later = awaitedLater(p);\nconst wait = async () => {\n  await ${race};\n};\ntry {\n  await wait();\n} catch {\n  await later.catch(() => undefined);\n}\n`,
      null,
    ],
  ];
  for (const pair of pairs) {
    const kind = /** @type {string | null} */ (pair.at(-1));
    for (const code of /** @type {string[]} */ (pair.slice(0, -1)))
      for (const place of testPlaces)
        if (kind === null)
          assert.deepEqual(
            await idsOf(laterImport + laterHead + code, place, laterRules),
            [],
            `${place}: ${code}`
          );
        else
          await reportedAs(
            laterImport + laterHead + code,
            place,
            laterRules,
            [diagnostic("tests/no-unawaited-later", kind)],
            `${place}: ${code}`
          );
  }
});

test("test rules tell globals and test tools by origin, not by name", async () => {
  const reported = [
    [
      "tests/no-elapsed-time-assertion",
      "elapsed",
      `import { expect as check } from "vitest";\ncheck(Date.now() - started).toBeLessThan(5000);\n`,
    ],
    [
      "tests/no-fixed-time-wait",
      "fixed",
      `const P = Promise;\nawait new P((resolve) => setTimeout(resolve, 50));\n`,
    ],
  ];
  for (const [rule, messageId, code] of reported)
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        [rule],
        [diagnostic(rule, messageId)],
        `${place}: ${code}`
      );
  const kept = [
    // 함수의 `arguments`는 선언이 없는 이름이다.
    [
      "tests/no-fixed-time-wait",
      `export function call() {\n  arguments[0](resolve, 50);\n}\n`,
    ],
    [
      "tests/no-elapsed-time-assertion",
      `const expect = (value) => ({ toBeLessThan: () => value });\nexpect(Date.now() - started).toBeLessThan(5000);\n`,
    ],
    [
      "tests/no-fixed-time-wait",
      `const Promise = FakePromise;\nawait new Promise((resolve) => setTimeout(resolve, 50));\n`,
    ],
  ];
  for (const [rule, code] of kept)
    for (const place of testPlaces)
      assert.deepEqual(
        await lint(code, place, [rule]),
        [],
        `${place}: ${code}`
      );
});

// 같은 값을 다른 이름으로도 내놓는 곳(vitest의 assert = chai.assert, Playwright의 test.expect = expect, node:test의 기본 내보내기 = test,
// node:timers의 promises = timers/promises, node:console = 전역 console)은 공용 판정이 한 출처로 맞춘다.
test("test rules see a tool under every name its module exports it", async () => {
  const logged = (log) =>
    `try {\n  await work;\n} catch (error) {\n  ${log}(error);\n}\n`;
  const shared = (runner) =>
    `let before;\n${runner}("changes", async () => {\n  before = await read();\n});\n${runner}("restores", async () => {\n  assert.equal(await read(), before);\n});\n`;
  const reported = [
    [
      "tests/no-elapsed-time-assertion",
      "elapsed",
      `import { assert } from "vitest";\nconst started = Date.now();\nassert(Date.now() - started < 500);\n`,
    ],
    [
      "tests/no-elapsed-time-assertion",
      "elapsed",
      `import { assert } from "vitest";\nconst check = assert;\ncheck.isBelow(Date.now() - started, 500);\n`,
    ],
    [
      "tests/no-elapsed-time-assertion",
      "elapsed",
      `import { chai } from "vitest";\nchai.assert.isBelow(Date.now() - started, 500);\n`,
    ],
    [
      "tests/no-elapsed-time-assertion",
      "elapsed",
      `import { chai } from "vitest";\nchai.expect(Date.now() - started).to.be.below(500);\n`,
    ],
    [
      "tests/no-elapsed-time-assertion",
      "elapsed",
      `import { expect } from "vitest";\nexpect.assert(Date.now() - started < 500);\n`,
    ],
    [
      "tests/no-elapsed-time-assertion",
      "elapsed",
      `import { ok as check } from "node:assert/strict";\ncheck(Date.now() - started < 500);\n`,
    ],
    [
      "tests/no-elapsed-time-assertion",
      "elapsed",
      `import { test } from "@playwright/test";\nconst { expect: check } = test;\ncheck(Date.now() - started).toBeLessThan(500);\n`,
    ],
    // Playwright의 expect.extend·expect.configure는 새 expect를 돌려준다(test.extend처럼 따라간다).
    [
      "tests/no-elapsed-time-assertion",
      "elapsed",
      `import { expect as base } from "@playwright/test";\nconst expect = base.configure({ timeout: 1000 });\nexpect(Date.now() - started).toBeLessThan(500);\n`,
    ],
    [
      "tests/no-elapsed-time-assertion",
      "elapsed",
      `import { expect as base } from "@playwright/test";\nconst check = base.extend({});\ncheck(Date.now() - started).toBeLessThan(500);\n`,
    ],
    [
      "tests/no-fixed-time-wait",
      "fixed",
      `import { promises } from "node:timers";\nawait promises.setTimeout(100);\n`,
    ],
    [
      "tests/no-fixed-time-wait",
      "fixed",
      `import timers from "node:timers";\nconst { setTimeout: sleep } = timers.promises;\nawait sleep(100);\n`,
    ],
    [
      "tests/no-state-between-tests",
      "shared",
      `import check from "node:test";\n${shared("check")}`,
    ],
    [
      "tests/no-state-between-tests",
      "shared",
      `import nodeTest from "node:test";\nconst { it: check } = nodeTest;\n${shared("check")}`,
    ],
    [
      "tests/no-dropped-rejection",
      "dropped",
      `import { warn } from "node:console";\n${logged("warn")}`,
    ],
    [
      "tests/no-dropped-rejection",
      "dropped",
      `import logger from "node:console";\n${logged("logger.warn")}`,
    ],
  ];
  for (const [rule, messageId, code] of reported)
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        [rule],
        [diagnostic(rule, messageId)],
        `${place}: ${code}`
      );
  const kept = [
    [
      "tests/no-elapsed-time-assertion",
      `export function check(assert) {\n  assert(Date.now() - started < 500);\n}\n`,
    ],
    [
      "tests/no-elapsed-time-assertion",
      `const chai = { assert: { isBelow: record }, expect: record };\nchai.assert.isBelow(Date.now() - started, 500);\nchai.expect(Date.now() - started);\n`,
    ],
    [
      "tests/no-elapsed-time-assertion",
      `const ok = record;\nok(Date.now() - started < 500);\n`,
    ],
    [
      "tests/no-elapsed-time-assertion",
      `const expect = tools.configure({ timeout: 1000 });\nexpect(Date.now() - started).toBeLessThan(500);\n`,
    ],
    [
      "tests/no-fixed-time-wait",
      `export async function wait(promises) {\n  await promises.setTimeout(100);\n}\n`,
    ],
    [
      "tests/no-state-between-tests",
      `const check = (name, fn) => fn();\n${shared("check")}`,
    ],
    ["tests/no-dropped-rejection", `const warn = record;\n${logged("warn")}`],
  ];
  for (const [rule, code] of kept)
    for (const place of testPlaces)
      assert.deepEqual(
        await lint(code, place, [rule]),
        [],
        `${place}: ${code}`
      );
});

// 사례는 정식 이름으로 하나만 적고 모양은 scripts/lint-access-shapes.mjs가 만든다. `kept`면 정식 사례가 통과하는 사례다.
const shareState = (runner) =>
  `let shared;\n${runner}("first", () => {\n  shared = 1;\n});\n${runner}("second", () => {\n  expect(shared).toBe(1);\n});\n`;
const laterHeadImport = `import { awaitedLater } from "@babojubot/process/test-cleanup";\n`;
/**
 * @type {Array<{ rule: string, kept?: boolean, id: { ruleId: string, messageId: string, message?: string },
 *   value: { module?: string, global?: string, path: string[] },
 *   use: (ref: string) => string, head?: string, local?: boolean, localSkipped?: string }>}
 */
const originCases = [
  {
    rule: "tests/hoisted-state-at-call",
    id: diagnostic("tests/hoisted-state-at-call", "late"),
    value: { module: "vitest", path: ["vi", "hoisted"] },
    head: `import { vi as mocking } from "vitest";\n`,
    local: false,
    localSkipped:
      "모듈 const는 타입으로 바뀔 수 없음이 증명될 때만 칸이 아니다. 지역 `vi`가 만든 값도 증명할 수 없어 칸이라 같은 판정이 옳다",
    use: (r) =>
      `const state = ${r}(() => ({ seen: [] }));\nmocking.mock("node:fs/promises", async () => ({ open: async (file) => {\n  await work();\n  state.seen.push(file);\n} }));\n`,
  },
  {
    rule: "tests/hoisted-state-at-call",
    id: diagnostic("tests/hoisted-state-at-call", "late"),
    value: { module: "vitest", path: ["vi", "mock"] },
    head: `import { vi as hoisting } from "vitest";\n`,
    use: (r) =>
      `const state = hoisting.hoisted(() => ({ seen: [] }));\n${r}("node:fs/promises", async () => ({ open: async (file) => {\n  await work();\n  state.seen.push(file);\n} }));\n`,
  },
  ...[
    { module: "vitest", path: ["expect"] },
    { module: "@playwright/test", path: ["expect"] },
    { module: "@playwright/test", path: ["test", "expect"] },
    { global: "expect", path: [] },
  ].map((value) => ({
    rule: "tests/no-elapsed-time-assertion",
    id: diagnostic("tests/no-elapsed-time-assertion", "elapsed"),
    value,
    use: (r) => `${r}(Date.now() - started).toBeLessThan(5000);\n`,
  })),
  ...[
    { module: "vitest", path: ["assert"] },
    { module: "vitest", path: ["chai", "assert"] },
    { module: "node:assert/strict", path: ["ok"] },
    { module: "node:assert", path: ["strict", "ok"] },
  ].map((value) => ({
    rule: "tests/no-elapsed-time-assertion",
    id: diagnostic("tests/no-elapsed-time-assertion", "elapsed"),
    value,
    use: (r) => `${r}(Date.now() - started < 5000);\n`,
  })),
  ...[
    { global: "Date", path: ["now"] },
    { global: "performance", path: ["now"] },
    { module: "node:perf_hooks", path: ["performance", "now"] },
  ].map((value) => ({
    rule: "tests/no-elapsed-time-assertion",
    id: diagnostic("tests/no-elapsed-time-assertion", "elapsed"),
    value,
    use: (r) =>
      `const started = ${r}();\nexpect(${r}() - started).toBeLessThan(5000);\n`,
  })),
  {
    rule: "tests/no-elapsed-time-assertion",
    id: diagnostic("tests/no-elapsed-time-assertion", "elapsed"),
    value: { global: "Math", path: ["round"] },
    use: (r) => `expect(${r}(Date.now() - started)).toBeLessThan(5);\n`,
  },
  ...[
    { global: "setTimeout", path: [] },
    { module: "node:timers", path: ["setTimeout"] },
  ].map((value) => ({
    rule: "tests/no-fixed-time-wait",
    id: diagnostic("tests/no-fixed-time-wait", "fixed"),
    value,
    use: (r) => `await new Promise((resolve) => ${r}(resolve, 50));\n`,
  })),
  ...[
    { module: "node:timers/promises", path: ["setTimeout"] },
    { module: "node:timers/promises", path: ["scheduler", "wait"] },
    { module: "node:timers", path: ["promises", "setTimeout"] },
  ].map((value) => ({
    rule: "tests/no-fixed-time-wait",
    id: diagnostic("tests/no-fixed-time-wait", "fixed"),
    value,
    use: (r) => `await ${r}(100);\n`,
  })),
  {
    rule: "tests/no-fixed-time-wait",
    id: diagnostic("tests/no-fixed-time-wait", "fixed"),
    value: { global: "Promise", path: [] },
    use: (r) => `await new ${r}((resolve) => setTimeout(resolve, 50));\n`,
  },
  {
    rule: "tests/no-fixed-time-wait",
    id: diagnostic("tests/no-fixed-time-wait", "abortAfter"),
    value: { global: "AbortSignal", path: ["timeout"] },
    use: (r) =>
      `await expect(server.start(${r}(200))).rejects.toMatchObject({ name: "TimeoutError" });\n`,
  },
  {
    rule: "tests/no-fixed-time-wait",
    id: diagnostic("tests/no-fixed-time-wait", "abortAfter"),
    value: { module: "vitest", path: ["expect"] },
    use: (r) =>
      `await ${r}(server.start(AbortSignal.timeout(200))).rejects.toMatchObject({ name: "TimeoutError" });\n`,
  },
  {
    rule: "tests/no-fixed-time-wait",
    id: diagnostic("tests/no-fixed-time-wait", "abortAfter"),
    value: { module: "node:assert/strict", path: ["rejects"] },
    use: (r) =>
      `await ${r}(server.start(AbortSignal.timeout(200)), { name: "AbortError" });\n`,
  },
  ...[
    { global: "setImmediate", path: [] },
    { global: "process", path: ["nextTick"] },
    { module: "node:process", path: ["nextTick"] },
  ].map((value) => ({
    rule: "tests/no-fixed-time-wait",
    id: diagnostic("tests/no-fixed-time-wait", "turns"),
    value,
    use: (r) =>
      `for (let i = 0; i < 5; i++) await new Promise((wake) => ${r}(wake));\n`,
  })),
  ...[
    { module: "node:timers/promises", path: ["setImmediate"] },
    { module: "node:timers/promises", path: ["scheduler", "yield"] },
    { global: "Promise", path: ["resolve"] },
  ].map((value) => ({
    rule: "tests/no-fixed-time-wait",
    id: diagnostic("tests/no-fixed-time-wait", "turns"),
    value,
    use: (r) => `for (let i = 0; i < 5; i++) await ${r}();\n`,
  })),
  {
    rule: "tests/no-unawaited-later",
    id: diagnostic("tests/no-unawaited-later", "notStored"),
    value: {
      module: "@babojubot/process/test-cleanup",
      path: ["awaitedLater"],
    },
    use: (r) => `const p = Promise.resolve(1);\n${r}(p);\n`,
  },
  ...[
    {
      value: { global: "Promise", path: ["all"] },
      use: (r) => `await ${r}([exited]);\n`,
    },
    {
      value: { module: "vitest", path: ["expect"] },
      use: (r) => `await ${r}(exited).resolves.toBe(1);\n`,
    },
    {
      value: { module: "@babojubot/contracts", path: ["settled"] },
      use: (r) => `await ${r}(exited);\n`,
    },
  ].map(({ value, use }) => ({
    rule: "tests/no-unawaited-later",
    id: diagnostic("tests/no-unawaited-later", "notAwaited"),
    value,
    head: `${laterHeadImport}const exited = awaitedLater(work());\n`,
    use,
    kept: true,
  })),
  ...[
    { global: "process", path: ["env"] },
    { module: "node:process", path: ["env"] },
  ].map((value) => ({
    rule: "tests/no-process-env-change",
    id: diagnostic("tests/no-process-env-change", "change"),
    value,
    use: (r) => `${r}.SETTING = "1";\n`,
  })),
  ...[
    { global: "Object", path: ["assign"] },
    { global: "Reflect", path: ["set"] },
  ].map((value) => ({
    rule: "tests/no-process-env-change",
    id: diagnostic("tests/no-process-env-change", "change"),
    value,
    use: (r) => `${r}(process.env, "SETTING", "1");\n`,
  })),
  {
    rule: "tests/no-process-env-change",
    id: diagnostic("tests/no-process-env-change", "change"),
    value: { global: "process", path: [] },
    use: (r) => `Reflect.set(${r}, "env", {});\n`,
  },
  ...[
    { global: "Object", path: ["defineProperty"] },
    { global: "Reflect", path: ["deleteProperty"] },
  ].map((value) => ({
    rule: "tests/no-process-env-change",
    id: diagnostic("tests/no-process-env-change", "change"),
    value,
    use: (r) => `${r}(process, "env", { value: {} });\n`,
  })),
  {
    rule: "tests/no-fixed-time-wait",
    id: diagnostic("tests/no-fixed-time-wait", "abortAfter"),
    value: { global: "AbortSignal", path: ["timeout"] },
    use: (r) =>
      `const options = { signal: ${r}(200) };\nawait expect(start(options)).rejects.toMatchObject({ name: "TimeoutError" });\n`,
  },
  ...[
    { global: "process", path: ["kill"] },
    { module: "node:process", path: ["kill"] },
  ].map((value) => ({
    rule: "tests/no-cleanup-in-finally",
    id: diagnostic("tests/no-cleanup-in-finally", "thrown"),
    value,
    use: (r) => `try {\n  check();\n} finally {\n  ${r}(pid, "SIGKILL");\n}\n`,
  })),
  ...[
    { global: "console", path: ["warn"] },
    { module: "node:console", path: ["warn"] },
  ].map((value) => ({
    rule: "tests/no-dropped-rejection",
    id: diagnostic("tests/no-dropped-rejection", "dropped"),
    value,
    use: (r) => `try {\n  await work;\n} catch (error) {\n  ${r}(error);\n}\n`,
  })),
  ...[
    { module: "vitest", path: ["afterAll"] },
    { module: "vitest", path: ["afterEach"] },
    { module: "node:test", path: ["after"] },
    { module: "node:test", path: ["test", "after"] },
    { global: "afterAll", path: [] },
    { module: "@playwright/test", path: ["test", "afterAll"] },
  ].map((value) => ({
    rule: "tests/no-skipped-cleanup",
    id: registration,
    value,
    use: (r) => `${r}(clean);\n`,
  })),
  {
    rule: "tests/no-skipped-cleanup",
    id: diagnostic("tests/no-skipped-cleanup", "skipped"),
    value: { global: "Promise", path: [] },
    use: (r) =>
      fixtureOf(
        `    await new ${r}((resolve) => server.close(resolve));\n    await model.close();\n`
      ),
  },
  {
    rule: "tests/no-skipped-cleanup",
    id: diagnostic("tests/no-skipped-cleanup", "skipped"),
    value: { module: "@playwright/test", path: ["test", "extend"] },
    use: (r) =>
      `export const fixtures = ${r}({\n  servers: async ({ page }, provide) => {\n    await provide(page);\n    await server.close();\n    await model.close();\n  },\n});\n`,
  },
  // 공용 폴더 지우기: 닫은 뒤 지우기만 이어지면 통과하고, 첫 정리로 지우면 뒤 정리를 건너뛸 수 있다.
  {
    rule: "tests/no-skipped-cleanup",
    id: diagnostic("tests/no-skipped-cleanup", "skipped"),
    value: {
      module: "@babojubot/process/remove-folder",
      path: ["removeFolder"],
    },
    use: (r) => fixtureOf(`    await server.close();\n    await ${r}(root);\n`),
    kept: true,
  },
  {
    rule: "tests/no-skipped-cleanup",
    id: diagnostic("tests/no-skipped-cleanup", "skipped"),
    value: {
      module: "@babojubot/process/remove-folder",
      path: ["removeFolder"],
    },
    use: (r) => fixtureOf(`    await ${r}(root);\n    await model.close();\n`),
    local: false,
    localSkipped:
      "정리 동사 이름(remove…)으로 알아보는 휴리스틱이 같은 이름의 지역 함수도 정리로 본다(출처 판정은 그 위에 덧붙인다).",
  },
  ...[
    { global: "it", path: ["fails"] },
    { module: "vitest", path: ["it", "fails"] },
    { module: "vitest", path: ["test", "fails"] },
    { module: "@playwright/test", path: ["test", "fail"] },
  ].map((value) => ({
    rule: "tests/no-expected-failure",
    id: diagnostic("tests/no-expected-failure", "expected"),
    value,
    use: (r) => `${r}("saves", async () => {\n  await save();\n});\n`,
  })),
  ...[
    { global: "it", path: ["skip"] },
    { module: "vitest", path: ["test", "skip"] },
    { module: "node:test", path: ["describe", "skip"] },
    { module: "@playwright/test", path: ["test", "skip"] },
  ].map((value) => ({
    rule: "tests/no-undeclared-skip",
    id: diagnostic("tests/no-undeclared-skip", "undeclared"),
    value,
    use: (r) => `${r}("saves", async () => {\n  await save();\n});\n`,
  })),
  ...[
    { global: "it", path: ["todo"] },
    { module: "vitest", path: ["test", "todo"] },
    { module: "node:test", path: ["test", "todo"] },
    { module: "node:test", path: ["it", "todo"] },
    { module: "@playwright/test", path: ["test", "fixme"] },
  ].map((value) => ({
    rule: "tests/no-expected-failure",
    id: diagnostic("tests/no-expected-failure", "unfinished"),
    value,
    use: (r) => `${r}("saves", async () => {\n  await save();\n});\n`,
  })),
  ...[
    { module: "node:test", path: ["test"] },
    { module: "node:test", path: ["describe"] },
  ].map((value) => ({
    rule: "tests/no-expected-failure",
    id: diagnostic("tests/no-expected-failure", "unfinished"),
    value,
    use: (r) =>
      `${r}("saves", { todo: true }, async () => {\n  await save();\n});\n`,
  })),
  ...[
    { global: "test", path: [] },
    { module: "vitest", path: ["test"] },
    { module: "vitest", path: ["it"] },
    { module: "node:test", path: ["test"] },
    { module: "node:test", path: ["it"] },
    { module: "@playwright/test", path: ["test"] },
  ].map((value) => ({
    rule: "tests/no-state-between-tests",
    id: diagnostic("tests/no-state-between-tests", "shared"),
    value,
    use: shareState,
  })),
  {
    rule: "tests/no-state-between-tests",
    id: diagnostic("tests/no-state-between-tests", "serial"),
    value: {
      module: "@playwright/test",
      path: ["test", "describe", "configure"],
    },
    use: (r) => `${r}({ mode: "serial" });\n`,
  },
  {
    rule: "tests/no-state-between-tests",
    id: diagnostic("tests/no-state-between-tests", "serial"),
    value: { module: "@playwright/test", path: ["test", "describe", "serial"] },
    use: (r) => `${r}("steps", () => {});\n`,
  },
  ...[
    { module: "vitest", path: ["afterEach"] },
    { module: "@playwright/test", path: ["test", "afterEach"] },
  ].map((value) => ({
    rule: "tests/no-state-between-tests",
    id: diagnostic("tests/no-state-between-tests", "shared"),
    value,
    use: (r) => `${r}(() => {\n  shared = undefined;\n});\n${shareState("it")}`,
    kept: true,
  })),
];

const oneShotCases = [
  {
    value: { module: "@playwright/test", path: ["expect"] },
    use: (r) => `${r}(await status.isChecked()).toBe(true);\n`,
  },
  ...["Number", "String", "Boolean"].map((name) => ({
    value: { global: name, path: [] },
    use: (r) => `expect(${r}(await status.isChecked())).toBe(true);\n`,
  })),
];

test("every test rule that judges by origin sees its tool through every access shape and passes a same-named local", async () => {
  const wrong = [];
  const check = async (rule, place, { shape, code, same }, kept, id) => {
    const expected = kept ? (same ? [] : [id]) : same ? [id] : [];
    const found = await idsOf(code, place, [rule]);
    if (!isDeepStrictEqual(found, expected))
      wrong.push(`${rule} ${shape} (${JSON.stringify(found)}): ${code}`);
  };
  for (const { rule, kept, id, ...spec } of originCases)
    for (const generated of accessShapes(spec))
      await check(rule, "apps/server/test/main.test.ts", generated, kept, id);
  for (const spec of oneShotCases)
    for (const generated of accessShapes({ ...spec, head: e2eOnly }))
      await check(
        "tests/no-one-shot-ui-read",
        "apps/web/e2e/support/organization.ts",
        generated,
        false,
        diagnostic("tests/no-one-shot-ui-read", "once")
      );
  assert.deepEqual(wrong, []);
});

const setupRules = ["tests/no-static-import-in-setup"];

test("a setup file a runner config names loads repository modules only inside its hooks", async () => {
  // 러너 설정이 setupFiles로 가리키는 파일이라야 준비 파일로 판정받는다.
  const setupPlaces = ["packages/process/src/launcher-setup-support.ts"];
  const found = {
    "a workspace package": `import { removeFolderWithin } from "@babojubot/process/test-cleanup";\nremoveFolderWithin("dir");\n`,
    "a relative module": `import { start } from "./support.ts";\nstart();\n`,
    "a side-effect import": `import "../src/app.ts";\n`,
    "a re-export": `export { start } from "./support.ts";\n`,
    "a top-level dynamic import": `const { start } = await import("./support.ts");\nstart();\n`,
    "a dynamic import in a function that is not a hook": `export const load = () => import("./support.ts");\n`,
  };
  for (const [shape, code] of Object.entries(found))
    for (const place of setupPlaces)
      assert.deepEqual(
        await idsOf(code, place, setupRules),
        [diagnostic("tests/no-static-import-in-setup", "staticImport")],
        `${place}: ${shape}`
      );
  const allowed = [
    `import type { Acquire } from "@babojubot/process/testing";\nexport type Owner = Acquire;\n`,
    `import path from "node:path";\nimport { afterAll, beforeAll, vi } from "vitest";\nbeforeAll(async () => {\n  const { testFolders } = await import("@babojubot/process/testing");\n  testFolders();\n});\nafterAll(async () => {\n  await import("./support.ts");\n});\nvi.stubEnv("HOME", path.join("a", "b"));\n`,
  ];
  for (const code of allowed)
    for (const place of setupPlaces)
      assert.deepEqual(
        await idsOf(code, place, setupRules),
        [],
        `${place}: ${code}`
      );
  assert.deepEqual(
    await idsOf(
      found["a workspace package"],
      "apps/server/test/support.ts",
      setupRules
    ),
    []
  );
});

test("awaitedLater is told by the file it comes from, not by how the path is spelled", async () => {
  const marked = (source) =>
    `import { awaitedLater } from "${source}";\nawaitedLater(work());\n`;
  const reported = [
    [
      "apps/server/test/lint-sample.test.ts",
      marked("../../../packages/process/src/test-cleanup.ts"),
      "notStored",
    ],
    [
      "packages/process/src/test-cleanup.test.ts",
      marked("./test-cleanup"),
      "notStored",
    ],
    [
      "apps/server/test/lint-sample.test.ts",
      `export { awaitedLater as later } from "../../../packages/process/src/test-cleanup.ts";\n`,
      "notCalled",
    ],
    [
      "packages/process/src/test-cleanup.test.ts",
      `export * from "./test-cleanup.ts";\n`,
      "notCalled",
    ],
  ];
  for (const [place, code, messageId] of reported)
    await reportedAs(
      code,
      place,
      laterRules,
      [diagnostic("tests/no-unawaited-later", messageId)],
      `${place}: ${code}`
    );
  for (const place of testPlaces)
    for (const code of [
      marked("./test-cleanup.ts"),
      `export { awaitedLater } from "./test-cleanup.ts";\n`,
      `export * from "./test-cleanup.ts";\n`,
    ])
      assert.deepEqual(
        await lint(code, place, laterRules),
        [],
        `${place}: ${code}`
      );
});

const callContextMessages = async (code, place) =>
  await lint(code, place, ["tests/call-context-through-arming"]);

const callContextShapes = {
  "a named import": `import { AsyncLocalStorage } from "node:async_hooks";\nexport const calls = new AsyncLocalStorage();\n`,
  "a default import without the node: prefix": `import hooks from "async_hooks";\nexport const calls = new hooks.AsyncLocalStorage();\n`,
  "a dynamic import": `const hooks = await import("node:async_hooks");\nexport const calls = new hooks.AsyncLocalStorage();\n`,
  "a require": `const hooks = require("node:async_hooks");\nexport const calls = new hooks.AsyncLocalStorage();\n`,
  "a re-export": `export { AsyncLocalStorage } from "node:async_hooks";\n`,
  "a star re-export": `export * from "async_hooks";\n`,
  "vitest's importActual": `import { vi } from "vitest";\nconst hooks = await vi.importActual("node:async_hooks");\nexport const calls = new hooks.AsyncLocalStorage();\n`,
  "a mock factory's original": `import { vi } from "vitest";\nvi.mock("node:async_hooks", async (original) => ({ ...(await original()) }));\n`,
};

for (const [shape, code] of Object.entries(callContextShapes))
  test(`test code takes a call's context only through callArming, not with ${shape}`, async () => {
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        ["tests/call-context-through-arming"],
        [diagnostic("tests/call-context-through-arming", "own")],
        `${place}: ${code}`
      );
  });

ownedTest(
  "the shared call-arming helper is the one place that holds a call's context",
  "quick",
  async (owner) => {
    const { file: helper, code } = await sourceOf(
      owner,
      new URL("../packages/process/src/call-arming-support.ts", import.meta.url)
    );
    assert.match(code, /AsyncLocalStorage/);
    assert.deepEqual(await callContextMessages(code, helper), []);
  }
);

/** 모듈 const 하나(`declaration`)를 대역이 await 뒤에 읽는(`use`) 파일. */
const constRead = (declaration, use) =>
  `import { vi } from "vitest";\n${declaration}\nvi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal<typeof import("node:fs/promises")>();\n  return {\n    ...real,\n    readFile: async (file: string) => {\n      const text = await real.readFile(file, "utf8");\n      return ${use};\n    },\n  };\n});\n`;
/** 타입 정보가 붙는 자리(디스크에 있는 TypeScript 시험 코드 파일을 빌린다)와 붙지 않는 자리(없는 파일). */
const typedConstPlaces = [
  "apps/web/e2e/support/organization.ts",
  "packages/db/src/client.test.ts",
];
const untypedConstPlace = "apps/server/test/lint-sample.test.ts";

test("a module const whose type cannot change is not state the tests swap", async () => {
  const unchangeable = {
    "a string a call made": [
      `const label = String(process.pid);`,
      `text + label`,
    ],
    "an as-const object with a readonly array": [
      `const settings = { name: "a", list: ["b"] } as const;`,
      `settings.list.includes(text) ? settings.name : text`,
    ],
    "a function": [
      `const pick = (value: string) => value.trim();`,
      `pick(text)`,
    ],
    "a symbol": [
      `const marker: unique symbol = Symbol("m");`,
      `marker.description ?? text`,
    ],
  };
  for (const [shape, [declaration, use]] of Object.entries(unchangeable))
    for (const place of typedConstPlaces)
      assert.deepEqual(
        await lint(constRead(declaration, use), place, hoistedRules),
        [],
        `${place}: ${shape}`
      );
});

test("a module const whose type can change, or whose type is unknown, is state the tests swap", async () => {
  const changeable = {
    "a mutable object": [
      `const settings = { name: "a" };`,
      `settings.name + text`,
    ],
    "a map": [
      `const cache = new Map<string, string>();`,
      `cache.get(text) ?? text`,
    ],
    "an any value": [
      `const loose: any = JSON.parse("{}");`,
      `String(loose.name ?? text)`,
    ],
  };
  for (const [shape, [declaration, use]] of Object.entries(changeable))
    for (const place of typedConstPlaces)
      await reportedAs(
        constRead(declaration, use),
        place,
        hoistedRules,
        times(1, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: ${shape}`
      );
  // 타입 정보가 없으면 바뀔 수 없음을 증명할 수 없어 칸이다.
  const withoutTypes = {
    "an as-const object": [
      `const settings = { name: "a" } as const;`,
      `settings.name + text`,
    ],
    "a string a call made": [
      `const label = String(process.pid);`,
      `text + label`,
    ],
  };
  for (const [shape, [declaration, use]] of Object.entries(withoutTypes))
    await reportedAs(
      constRead(declaration, use),
      untypedConstPlace,
      hoistedRules,
      times(1, diagnostic("tests/hoisted-state-at-call", "late")),
      `${untypedConstPlace}: ${shape}`
    );
});

test("state is judged the same whether it is declared with let, kept in a hoisted callback or reached through an exported helper", async () => {
  const head = `import { vi } from "vitest";\n`;
  const double = (body) =>
    `vi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal<typeof import("node:fs/promises")>();\n${body}\n});\n`;
  const lateRead = (use, before = "") =>
    double(
      `${before}  return {\n    ...real,\n    readFile: async (file: string) => {\n      const text = await real.readFile(file, "utf8");\n      return ${use};\n    },\n  };`
    );
  const reported = {
    "an exported helper a double calls after its await": `${head}const state = { x: "a" };\nexport function current() {\n  return state.x;\n}\n${lateRead("current() + text")}`,
    "a property written onto a function const": `${head}const pick = (value: string) => value;\npick.mode = "a";\n${lateRead("pick.mode + text")}`,
    "a global regular expression": `${head}const pattern = /x/g;\n${lateRead("String(pattern.test(text))")}`,
    "a let whose value a call made": `${head}const makeFaults = () => ({ x: "a" });\nlet faults = makeFaults();\nexport function reset() {\n  faults = makeFaults();\n}\n${lateRead("caught.x + text", "  const caught = faults;\n")}`,
    "an object behind a wide type": `${head}const settings: object = { name: "a" };\n${lateRead("String(settings) + text")}`,
    "a function exported by name": `${head}const state = { x: "a" };\nfunction make(real: { readFile: (file: string) => Promise<string> }) {\n  return {\n    readFile: async (file: string) => {\n      const text = await real.readFile(file);\n      return state.x + text;\n    },\n  };\n}\nexport { make };\n`,
    "a hoisted local a call made": `${head}const kept = vi.hoisted(() => {\n  const seen = new Array<string>().concat([]);\n  return { record: (file: string) => void seen.push(file) };\n});\n${double(`  return { ...real, readFile: async (file: string) => {\n    const { record } = kept;\n    record(file);\n    return real.readFile(file, "utf8");\n  } };`)}`,
  };
  for (const [shape, code] of Object.entries(reported))
    for (const place of typedConstPlaces)
      await reportedAs(
        code,
        place,
        hoistedRules,
        times(1, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: ${shape}`
      );
});

test("an exported double the factory hands over and a let alias behind an assertion or a default are judged like the plain shapes", async () => {
  const exportedDouble = `${hoistedHead}export async function open(file) {\n  await work();\n  state.seen.push(file);\n}\nvi.mock("node:fs/promises", async (importOriginal) => ({ ...(await importOriginal()), open }));\n`;
  for (const place of testPlaces)
    await reportedAs(
      exportedDouble,
      place,
      hoistedRules,
      times(1, diagnostic("tests/hoisted-state-at-call", "late")),
      `${place}: an exported double the factory hands over`
    );
  const letAlias = (capture) =>
    `import { vi } from "vitest";\nlet race: { afterRename?: () => Promise<void> } | undefined;\nexport function setRace(next: typeof race) {\n  race = next;\n}\nvi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal<typeof import("node:fs/promises")>();\n  return {\n    ...real,\n    rename: async (from: string, to: string) => {\n      const current = ${capture};\n      await real.rename(from, to);\n      await current?.afterRename?.();\n    },\n  };\n});\n`;
  for (const capture of ["race as typeof race", "race ?? undefined", "race!"])
    for (const place of typedConstPlaces)
      await reportedAs(
        letAlias(capture),
        place,
        hoistedRules,
        times(1, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: a let alias through ${capture}`
      );
});

test("an array is proven readonly only by the default library's ReadonlyArray, not by a declaration that shares its name", async () => {
  // 저장소가 같은 이름으로 선언하거나 넓힌 ReadonlyArray는 바꿀 수 있는 멤버를 가질 수 있어 증명이 아니다(이름으로 구조를 판정하지 않음).
  const augmented = `declare global {\n  interface ReadonlyArray<T> {\n    push(...items: T[]): number;\n  }\n}\nconst list: readonly string[] = ["a"];`;
  for (const place of typedConstPlaces) {
    await reportedAs(
      constRead(augmented, `list.join(",") + text`),
      place,
      hoistedRules,
      times(1, diagnostic("tests/hoisted-state-at-call", "late")),
      `${place}: a ReadonlyArray widened by the repository`
    );
    assert.deepEqual(
      await lint(
        constRead(
          `const list: readonly string[] = ["a"];`,
          `list.join(",") + text`
        ),
        place,
        hoistedRules
      ),
      [],
      `${place}: the default library's ReadonlyArray`
    );
  }
});

// 시험이 비동기로 띄우는 자식은 ownChild에 넘긴 화살표가 곧바로 돌려주는 호출로만 띄운다: 그래야 놓기가 끝(close)까지 확인한다.
const ownedLaunchRule = ["tests/launch-through-own-child"];
const ownedLaunchPlace = "scripts/gh-post.test.mjs";
const unowned = diagnostic("tests/launch-through-own-child", "unowned");
const untracked = diagnostic("tests/launch-through-own-child", "untracked");
const cpImport = `import * as cp from "node:child_process";\n`;
const spawnImport = `import { spawn } from "node:child_process";\n`;
const ownedLaunchShapes = {
  "a named import called directly": [`${spawnImport}spawn("x");\n`, [unowned]],
  "a launcher through a namespace": [
    `import * as cp from "child_process";\ncp.execFile("x", () => {});\n`,
    [unowned],
  ],
  "a launcher through a default import": [
    `import cp from "node:child_process";\ncp.fork("x");\n`,
    [unowned],
  ],
  "a launcher destructured from a dynamic import": [
    `const { exec } = await import("node:child_process");\nexec("x");\n`,
    [unowned],
  ],
  "a launcher read on an awaited dynamic import": [
    `(await import("node:child_process")).spawn("x");\n`,
    [unowned],
  ],
  "a launcher through require": [
    `const loaded = require("child_process");\nloaded.spawn("x");\n`,
    [unowned],
  ],
  "a launcher through getBuiltinModule": [
    `process.getBuiltinModule("node:child_process").spawn("x");\n`,
    [unowned],
  ],
  "a launcher imported under another name": [
    `import { execFile as run } from "node:child_process";\nrun("x");\n`,
    [unowned],
  ],
  "a launcher passed as a value": [
    `import { promisify } from "node:util";\nimport { execFile } from "node:child_process";\nawait promisify(execFile)("x");\n`,
    [unowned],
  ],
  "a launcher copied to a local name": [
    `${spawnImport}const launch = spawn;\nlaunch("x");\n`,
    [unowned, unowned],
  ],
  "a launcher exported after its import": [
    `${spawnImport}export { spawn };\n`,
    [unowned],
  ],
  "a launcher in a block body of ownChild": [
    `${spawnImport}export const run = (owner) =>\n  owner.ownChild(() => {\n    return spawn("x");\n  });\n`,
    [unowned],
  ],
  "a launcher in another owner method": [
    `${spawnImport}export const run = (owner) => owner.own(() => spawn("x"));\n`,
    [unowned],
  ],
  "a launcher nested inside the ownChild arrow": [
    `${spawnImport}export const run = (owner, wrap) => owner.ownChild(() => wrap(() => spawn("x")));\n`,
    [unowned],
  ],
  "a launcher called through call": [
    `${spawnImport}export const run = (owner) => owner.ownChild(() => spawn.call(undefined, "x"));\n`,
    [unowned],
  ],
  "a launcher re-exported by name": [
    `export { spawn } from "node:child_process";\n`,
    [untracked],
  ],
  "every name re-exported": [
    `export * from "node:child_process";\n`,
    [untracked],
  ],
  "the module passed as a value": [
    `${cpImport}export const run = (helper) => helper(cp);\n`,
    [untracked],
  ],
  "the rest of a destructured module": [
    `const { ...rest } = await import("node:child_process");\nrest.spawn("x");\n`,
    [untracked],
  ],
  "a computed name on the module": [
    `${cpImport}const name = "spawn";\ncp[name]("x");\n`,
    [untracked],
  ],
  "a dynamic import that is not awaited": [
    `import("node:child_process").then((loaded) => loaded.spawn("x"));\n`,
    [untracked],
  ],
  "a dynamic import exported with its declaration": [
    `export const cp = await import("node:child_process");\n`,
    [untracked],
  ],
  "a launcher destructured in an exported declaration": [
    `export const { spawn } = await import("node:child_process");\n`,
    [untracked],
  ],
  "a renamed launcher required in an exported declaration": [
    `export const { execFile: run } = require("node:child_process");\n`,
    [untracked],
  ],
  "an import-equals exported with its declaration": [
    `export import cp = require("node:child_process");\n`,
    [untracked],
  ],
  "the module exported after its declaration": [
    `const cp = await import("node:child_process");\nexport { cp };\n`,
    [untracked],
  ],
  "a vitest loader that is not awaited": [
    `import { vi } from "vitest";\nvi.importActual("node:child_process").then((loaded) => loaded.spawn("x"));\n`,
    [untracked],
  ],
  "a vitest mock loader kept without await": [
    `import { vi } from "vitest";\nconst pending = vi.importMock("node:child_process");\npending.then((loaded) => loaded.spawn("x"));\n`,
    [untracked],
  ],
  "the original module handed to a vitest mock factory": [
    `import { vi } from "vitest";\nvi.doMock("node:child_process", async (importOriginal) => {\n  const { spawn } = await importOriginal();\n  spawn("x");\n  return {};\n});\n`,
    [untracked],
  ],
  "the original module spread by a vitest mock factory": [
    `import { vi } from "vitest";\nvi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal()) }));\n`,
    [untracked],
  ],
  "a named import returned to ownChild": [
    `${spawnImport}export const run = (owner) => owner.ownChild(() => spawn("x", [], { stdio: "ignore" }));\n`,
    [],
  ],
  "a namespace launcher returned to ownChild": [
    `${cpImport}export const run = (owner) => owner.ownChild(() => cp.spawn("x"));\n`,
    [],
  ],
  "a dynamically imported launcher returned to ownChild": [
    `const { fork } = await import("node:child_process");\nexport const run = (owner) => owner.ownChild(() => fork("x"));\n`,
    [],
  ],
  "a dynamically imported module returned to ownChild": [
    `const cp = await import("node:child_process");\nexport const run = (owner) => owner.ownChild(() => cp.spawn("x"));\n`,
    [],
  ],
  "a required renamed launcher returned to ownChild": [
    `const { execFile: run } = require("node:child_process");\nexport const go = (owner) => owner.ownChild(() => run("x", () => {}));\n`,
    [],
  ],
  "an awaited vitest loader returned to ownChild": [
    `import { vi } from "vitest";\nconst cp = await vi.importActual("node:child_process");\nexport const run = (owner) => owner.ownChild(() => cp.spawn("x"));\n`,
    [],
  ],
  "a mock that hands the product's launch to the real one": [
    `import { vi } from "vitest";\nvi.mock("node:child_process", async (original) => {\n  const real = await original();\n  const spawn = (...args) => real.spawn(...args);\n  return { ...real, spawn, default: { ...real, spawn } };\n});\n`,
    [],
  ],
  "a mock whose launch sits in the object it gives back": [
    `import { vi } from "vitest";\nvi.mock("node:child_process", async (original) => {\n  const real = await original();\n  return { ...real, spawn: (...args) => (real.spawn as Launch)(...args) };\n});\n`,
    [],
  ],
  "a mock that also makes an unstarted child": [
    `import { vi } from "vitest";\nvi.mock("node:child_process", async (original) => {\n  const real = await original();\n  const spawn = () => new real.ChildProcess();\n  return { ...real, spawn };\n});\n`,
    [],
  ],
  "a mock that launches while it is made": [
    `import { vi } from "vitest";\nvi.mock("node:child_process", async (original) => {\n  const real = await original();\n  const child = real.spawn("x");\n  return { ...real, spawn: () => child };\n});\n`,
    [untracked],
  ],
  "a mock that calls its own launching function while it is made": [
    `import { vi } from "vitest";\nvi.mock("node:child_process", async (original) => {\n  const real = await original();\n  const spawn = (...args) => real.spawn(...args);\n  spawn("x");\n  return { ...real, spawn };\n});\n`,
    [untracked],
  ],
  "a mock that runs a launching function in place": [
    `import { vi } from "vitest";\nvi.mock("node:child_process", async (original) => {\n  const real = await original();\n  const child = (() => real.spawn("x"))();\n  return { ...real, spawn: () => child };\n});\n`,
    [untracked],
  ],
  "a mock that hands its launching function on": [
    `import { vi } from "vitest";\nvi.mock("node:child_process", async (original) => {\n  const real = await original();\n  const spawn = (...args) => real.spawn(...args);\n  return { ...real, spawn: wrapped(spawn) };\n});\n`,
    [untracked],
  ],
  "a mock that hands the original module on": [
    `import { vi } from "vitest";\nvi.mock("node:child_process", async (original) => {\n  const real = await original();\n  return { ...real, spawn: launching(real) };\n});\n`,
    [untracked],
  ],
  "a mock that takes the real launch out as a value": [
    `import { vi } from "vitest";\nvi.mock("node:child_process", async (original) => {\n  const real = await original();\n  const { spawn: launch } = real;\n  return { ...real, spawn: (...args) => launch(...args) };\n});\n`,
    [untracked],
  ],
  "a mock that gives the real launch another name": [
    `import { vi } from "vitest";\nvi.mock("node:child_process", async (original) => {\n  const real = await original();\n  const launch = real.spawn;\n  return { ...real, spawn: (...args) => launch(...args) };\n});\n`,
    [untracked],
  ],
  "a mock that reads the real launch by a computed name": [
    `import { vi } from "vitest";\nvi.mock("node:child_process", async (original) => {\n  const real = await original();\n  const name = "spawn";\n  return { ...real, spawn: (...args) => real[name](...args) };\n});\n`,
    [untracked],
  ],
  "a mock that loads the original more than once": [
    `import { vi } from "vitest";\nvi.mock("node:child_process", async (original) => {\n  const real = await original();\n  const again = original;\n  return { ...real, spawn: () => again() };\n});\n`,
    [untracked],
  ],
  "a mock factory kept outside the call": [
    `import { vi } from "vitest";\nconst double = async (original) => ({ ...(await original()) });\nvi.mock("node:child_process", double);\n`,
    [untracked],
  ],
  "cross-spawn called": [
    `import crossSpawn from "cross-spawn";\ncrossSpawn("x");\n`,
    [unowned],
  ],
  "the launch of cross-spawn": [
    `import crossSpawn from "cross-spawn";\ncrossSpawn.spawn("x");\n`,
    [unowned],
  ],
  "the named launch of cross-spawn": [
    `import { spawn } from "cross-spawn";\nspawn("x");\n`,
    [unowned],
  ],
  "cross-spawn through its namespace": [
    `import * as cross from "cross-spawn";\ncross.default("x");\n`,
    [unowned],
  ],
  "cross-spawn required and called": [
    `const crossSpawn = require("cross-spawn");\ncrossSpawn("x");\n`,
    [unowned],
  ],
  "cross-spawn called where it is required": [
    `require("cross-spawn")("x");\n`,
    [unowned],
  ],
  "cross-spawn imported dynamically": [
    `const { default: crossSpawn } = await import("cross-spawn");\ncrossSpawn("x");\n`,
    [unowned],
  ],
  "cross-spawn handed on as a value": [
    `import crossSpawn from "cross-spawn";\nlaunching(crossSpawn);\n`,
    [unowned],
  ],
  "cross-spawn read by a computed name": [
    `import crossSpawn from "cross-spawn";\nconst name = "spawn";\ncrossSpawn[name]("x");\n`,
    [untracked],
  ],
  "cross-spawn exported": [
    `export { default } from "cross-spawn";\n`,
    [untracked],
  ],
  "cross-spawn replaced by a factory": [
    `import { vi } from "vitest";\nvi.mock("cross-spawn", async (original) => ({ ...(await original()) }));\n`,
    [untracked],
  ],
  "cross-spawn returned to ownChild": [
    `import crossSpawn from "cross-spawn";\nexport const run = (owner) => owner.ownChild(() => crossSpawn("x"));\n`,
    [],
  ],
  "the launch of a required cross-spawn returned to ownChild": [
    `const { spawn } = require("cross-spawn");\nexport const run = (owner) => owner.ownChild(() => spawn("x"));\n`,
    [],
  ],
  "the synchronous run of cross-spawn": [
    `import crossSpawn from "cross-spawn";\ncrossSpawn.sync("x", { timeout: 1000, killSignal: "SIGKILL" });\n`,
    [],
  ],
  "a vitest mock without a factory": [
    `import { vi } from "vitest";\nvi.mock("node:child_process");\n`,
    [],
  ],
  "a getBuiltinModule launcher returned to ownChild": [
    `export const run = (owner) =>\n  owner.ownChild(() => process.getBuiltinModule("node:child_process").spawn("x"));\n`,
    [],
  ],
  "a renamed launcher returned to ownChild": [
    `import { spawn as launch } from "node:child_process";\nexport const run = (owner) => owner.ownChild(() => launch("x"));\n`,
    [],
  ],
  // 한계: 이름으로만 보아, 소유자가 아닌 것의 ownChild도 받는다.
  "a launcher returned to an ownChild of something else": [
    `import { spawn } from "node:child_process";\nexport const run = (other) => other.ownChild(() => spawn("x"));\n`,
    [],
  ],
  "synchronous runs and the child class": [
    `import { ChildProcess, execFileSync, spawnSync } from "node:child_process";\nexecFileSync("git", ["status"], { timeout: 1000, killSignal: "SIGKILL" });\nspawnSync("x", { timeout: 1000, killSignal: "SIGKILL" });\nexport const isChild = (value) => value instanceof ChildProcess;\n`,
    [],
  ],
  "a local function named like a launcher": [
    `const spawn = (name) => name;\nspawn("x");\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(ownedLaunchShapes))
  test(`the owned launch rule judges ${shape}`, async () => {
    await reportedAs(code, ownedLaunchPlace, ownedLaunchRule, expected, shape);
  });

test("the repository config refuses unowned child launches in script and agent tool tests", async () => {
  const [code] = ownedLaunchShapes["a launcher passed as a value"];
  for (const place of [
    "scripts/gh-post.test.mjs",
    "scripts/live/chaos-budget.test.mjs",
    ".agents/scripts/run-worker.test.ts",
  ])
    await reportedAs(code, place, ownedLaunchRule, [unowned], place);
});

// 시험이 내는 실패도 이름과 code로 가린다. 본문이 만들어 대역에 넘기고 받은 것과 견주는 실패는 값이라 두고, 내는 자리만 본다.
const thrownErrorRule = ["tests/no-bare-thrown-error"];
const thrownErrorPlace = "packages/contracts/src/testing.test.ts";
const bareThrown = diagnostic("tests/no-bare-thrown-error", "bare");
/** @satisfies {Record<string, [string, number]>} */
const thrownErrors = {
  "a built-in error thrown": [`throw new Error("x");\n`, 1],
  "a built-in error made without new": [`throw TypeError("x");\n`, 1],
  "a code put on a built-in error": [
    `throw Object.assign(new Error("x"), { code: "EIO" });\n`,
    1,
  ],
  "a type wrapper around the error": [
    `throw (new Error("x") as unknown)!;\n`,
    1,
  ],
  "both sides of a choice": [
    `export const run = (late: boolean) => {\n  throw late ? new Error("a") : new RangeError("b");\n};\n`,
    2,
  ],
  "the fallback of a received reason": [
    `export const run = (reason?: unknown) => {\n  throw reason ?? new Error("x");\n};\n`,
    1,
  ],
  "an error named first in the same function": [
    `export const run = () => {\n  const failure = new Error("x");\n  throw failure;\n};\n`,
    1,
  ],
  "an error put in a variable of the same function": [
    `export const run = () => {\n  let failure: Error | undefined;\n  failure = new Error("x");\n  throw failure;\n};\n`,
    1,
  ],
  "a named error on one side of a choice": [
    `export const run = (received?: Error) => {\n  const failure = new Error("x");\n  throw received ?? failure;\n};\n`,
    1,
  ],
  "an error named at the top and thrown there": [
    `const failure = new Error("x");\nthrow failure;\n`,
    1,
  ],
  "a rejection made in place": [`await Promise.reject(new Error("x"));\n`, 1],
  "a rejection with a code put on it": [
    `await Promise.reject(Object.assign(new Error("x"), { code: "EIO" }));\n`,
    1,
  ],
  "a call of an executor's reject": [
    `await new Promise((_resolve, reject) => reject(new Error("x")));\n`,
    1,
  ],
  "a call of an executor's reject by another name": [
    `await new Promise((_ok, fail) => fail(new Error("x")));\n`,
    1,
  ],
  "a call of an executor's resolve": [
    `await new Promise((settle) => settle(new Error("x")));\n`,
    0,
  ],
  "a call of the second parameter of a function that is no executor": [
    `export const run = (_ok: unknown, fail: (failure: Error) => void) => fail(new Error("x"));\n`,
    0,
  ],
  "a call of the reject made with its promise": [
    `const gate = Promise.withResolvers();\ngate.reject(new Error("x"));\n`,
    1,
  ],
  "a failure the body made, thrown by the double it is given to": [
    `const failure = new Error("x");\nexport const double = () => {\n  throw failure;\n};\n`,
    0,
  ],
  "a failure the body made, rejected by the double it is given to": [
    `const failure = new Error("x");\nexport const double = () => Promise.reject(failure);\n`,
    0,
  ],
  "a failure handed on as a value": [
    `export const take = (use: (failure: Error) => void) => use(new Error("x"));\n`,
    0,
  ],
  "an error in the condition of a choice": [
    `export const run = (seen: unknown, failure: unknown) => {\n  throw seen === new Error("x") ? failure : seen;\n};\n`,
    0,
  ],
  "an error that only gives fields to another target": [
    `export const run = (failure: object) => {\n  throw Object.assign(failure, new Error("x"));\n};\n`,
    0,
  ],
  "a received failure thrown again": [
    `export const run = (work: () => void) => {\n  try {\n    work();\n  } catch (error) {\n    throw error;\n  }\n};\n`,
    0,
  ],
  "a named failure and a gathering of failures": [
    `class Refused extends Error {\n  override readonly name = "Refused";\n}\nexport const run = (failures: unknown[]) => {\n  if (failures.length > 0) throw new AggregateError(failures);\n  throw new Refused("x");\n};\n`,
    0,
  ],
  "a class of the file named like a built-in one": [
    `import { Error } from "./own-error.ts";\nthrow new Error("x");\n`,
    0,
  ],
};

for (const [shape, [code, count]] of Object.entries(thrownErrors))
  test(`the rule for bare failures of tests judges ${shape}`, async () => {
    await reportedAs(
      code,
      thrownErrorPlace,
      thrownErrorRule,
      times(count, bareThrown),
      shape
    );
  });

test("the rule for bare failures of tests knows every built-in error by whatever name it is reached", async () => {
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
    for (const { shape, code, same } of accessShapes({
      value: { global: name, path: [] },
      use: (made) => `throw new ${made}("x");\n`,
    }))
      await reportedAs(
        code,
        thrownErrorPlace,
        thrownErrorRule,
        same ? [bareThrown] : [],
        `${name} ${shape}`
      );
});

// 소유자로 옮긴 시험: 획득의 시작은 실제 일을 바로 두고, 형 확인은 assert로 한다.
const ownedShapeRule = ["tests/owned-test-shape"];
const ownedShapePlace = "packages/runtime/src/providers/codex.test.ts";
const ownedShape = (id) => diagnostic("tests/owned-test-shape", id);
const vitestHead = `import { assert, beforeEach } from "vitest";\n`;
/** @satisfies {Record<string, [string, ReturnType<typeof diagnostic>[]]>} */
const ownedShapes = {
  "an owner step wrapped by an acquisition start": [
    `export const arm = (owner, work) =>\n  owner.acquire(() => owner.step("X", work), "ends by itself", "the fault");\n`,
    [ownedShape("stepInAcquire")],
  ],
  "an owner step in a block body of an acquisition start": [
    `export const arm = (owner, work) =>\n  owner.acquire(async () => {\n    return await owner.step("X", work);\n  }, "ends by itself", "the fault");\n`,
    [ownedShape("stepInAcquire")],
  ],
  "an owner step read by a computed name": [
    `export const arm = (owner, work) =>\n  owner["acquire"](() => owner["step"]("X", work), "ends by itself", "the fault");\n`,
    [ownedShape("stepInAcquire")],
  ],
  // 한계: 이름으로만 보아, 소유자가 아닌 것의 step도 막고 변수에 담은 시작은 따라가지 않는다.
  "a step of something else inside an acquisition start": [
    `export const arm = (owner, machine) =>\n  owner.acquire(() => machine.step("X"), "ends by itself", "the fault");\n`,
    [ownedShape("stepInAcquire")],
  ],
  "an acquisition start kept in a const": [
    `export const arm = (owner, work) => {\n  const start = () => owner.step("X", work);\n  return owner.acquire(start, "ends by itself", "the fault");\n};\n`,
    [],
  ],
  "a captured outcome rethrown as a type check": [
    `export const refusal = async (waiting) => {\n  const failure = await waiting.then(() => undefined, (error) => error);\n  if (!(failure instanceof TypeError)) throw failure;\n  return failure;\n};\n`,
    [ownedShape("rethrow")],
  ],
  "a rethrow as a type check in a block": [
    `export const check = (failure) => {\n  if (!(failure instanceof TypeError)) {\n    throw failure;\n  }\n};\n`,
    [ownedShape("rethrow")],
  ],
  "a reset registered first in the owner": [
    `${vitestHead}const double = { fault: 1 };\nexport const use = (owner) =>\n  beforeEach(() => {\n    owner.restore(() => {\n      double.fault = undefined;\n    }, "the double reset");\n  });\n`,
    [],
  ],
  "an owner step after the acquisition, and real work in the start": [
    `export const arm = (owner, work) =>\n  owner.within(owner.acquire(() => work(), "ends by itself", "the fault"), "X");\nexport const read = (owner) => owner.step("Y", async () => 1);\n`,
    [],
  ],
  "a type check with assert": [
    `${vitestHead}export const check = (failure) => {\n  assert(failure instanceof TypeError);\n};\n`,
    [],
  ],
  "a rethrow of other failures in a catch clause": [
    `export const parse = (text) => {\n  try {\n    return JSON.parse(text);\n  } catch (error) {\n    if (!(error instanceof SyntaxError)) throw error;\n    return undefined;\n  }\n};\n`,
    [],
  ],
  "a rethrow of other failures in a rejection handler": [
    `export const read = (reading) =>\n  reading.catch((failure) => {\n    if (!(failure instanceof RangeError)) throw failure;\n    return 0;\n  });\nexport const readThen = (reading) =>\n  reading.then(\n    (value) => value,\n    (failure) => {\n      if (!(failure instanceof RangeError)) throw failure;\n      return 0;\n    }\n  );\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(ownedShapes))
  test(`the owned test shape rule judges ${shape}`, async () => {
    await reportedAs(code, ownedShapePlace, ownedShapeRule, expected, shape);
  });

// 옮긴 패키지의 시험은 틱 수를 세지 않고 기다리는 사건을 본다.
const tickRule = ["tests/no-tick-wait"];
const tick = diagnostic("tests/no-tick-wait", "tick");
/** @satisfies {Record<string, [string, ReturnType<typeof diagnostic>[]]>} */
const tickShapes = {
  "a resolved promise awaited as a step": [
    `await Promise.resolve();\n`,
    [tick],
  ],
  "null awaited as a step": [`await null;\n`, [tick]],
  "a promise resolved on the next turn": [
    `await new Promise((resolve) => setImmediate(resolve));\n`,
    [tick],
  ],
  "a promise resolved on the next tick in a block": [
    `await new Promise((resolve) => {\n  process.nextTick(resolve);\n});\n`,
    [tick],
  ],
  "a promise resolved on the next turn under another name": [
    `import { setImmediate as turn } from "node:timers";\nawait new Promise((resolve) => turn(resolve));\n`,
    [tick],
  ],
  "a promise resolved on the next turn with undefined": [
    `await new Promise((resolve) => setImmediate(() => resolve(undefined)));\n`,
    [tick],
  ],
  "a promise resolved on the next turn by a returned call": [
    `await new Promise((resolve) => {\n  return queueMicrotask(() => {\n    return resolve();\n  });\n});\n`,
    [tick],
  ],
  "a promise resolved on the next turn with a value named undefined": [
    `export async function wait(undefined: string) {\n  await new Promise((resolve) => setImmediate(() => resolve(undefined)));\n}\n`,
    [],
  ],
  "a turn of timers/promises": [
    `import { setImmediate } from "node:timers/promises";\nawait setImmediate();\n`,
    [tick],
  ],
  "a turn in a loop that also waits for its work": [
    `declare const items: Promise<void>[];\nfor (const item of items) {\n  await item;\n  await Promise.resolve();\n}\n`,
    [tick],
  ],
  "an awaited value that is used": [
    `export const value = await Promise.resolve(1);\n`,
    [],
  ],
  // 이름만 같은 다른 값이다.
  "a scheduler of its own": [
    `declare const local: { nextTick(run: () => void): void };\nawait new Promise<void>((resolve) => local.nextTick(resolve));\n`,
    [],
  ],
  "a Promise of its own": [
    `declare const Promise: { resolve(): object };\nawait Promise.resolve();\n`,
    [],
  ],
  "a parameter named undefined": [
    `export async function wait(undefined: Promise<void>) {\n  await undefined;\n}\n`,
    [],
  ],
  "a callback that does the work before it resolves": [
    `declare function answer(): void;\nawait new Promise<void>((resolve) =>\n  setImmediate(() => {\n    answer();\n    resolve();\n  })\n);\n`,
    [],
  ],
  "an awaited event": [
    `export const wait = async (clock) => {\n  await clock.whenOnlyScheduled(60);\n};\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(tickShapes))
  test(`the tick wait rule judges ${shape}`, async () => {
    await reportedAs(code, ownedShapePlace, tickRule, expected, shape);
  });

test("one group of turns is reported once, by the rule that judges groups", async () => {
  const turns = diagnostic("tests/no-fixed-time-wait", "turns");
  for (const code of [
    `await Promise.resolve();\nawait null;\nawait Promise.resolve();\n`,
    `for (let i = 0; i < 3; i++) {\n  await Promise.resolve();\n  await Promise.resolve();\n}\n`,
  ])
    await reportedAs(
      code,
      ownedShapePlace,
      [...tickRule, ...waitRules],
      [turns],
      code
    );
});

test("the repository config applies the owned test shapes to the moved packages and the engine, and the tick rule to the moved packages", async () => {
  const [shapeCode] =
    ownedShapes["an owner step wrapped by an acquisition start"];
  for (const place of [
    "packages/db/src/runs.test.ts",
    "packages/files/src/folder.test.ts",
    "packages/runtime/src/providers/codex.test.ts",
    "packages/process/src/test-folders.test.ts",
  ])
    await reportedAs(
      shapeCode,
      place,
      ownedShapeRule,
      [ownedShape("stepInAcquire")],
      place
    );
  const [tickCode] = tickShapes["a resolved promise awaited as a step"];
  for (const place of [
    "packages/db/src/runs.test.ts",
    "packages/files/src/folder.test.ts",
    "packages/runtime/src/providers/codex.test.ts",
  ])
    await reportedAs(tickCode, place, tickRule, [tick], place);
});

// 옮긴 패키지의 시험은 상태를 타이머로 되풀이해 읽지 않고, 사건은 소유자의 관찰로, 알리지 않는 상태는 단계 하나로 다시 읽는다.
const pollRule = ["tests/no-poll-wait"];
const poll = diagnostic("tests/no-poll-wait", "poll");
/** @satisfies {Record<string, [string, ReturnType<typeof diagnostic>[]]>} */
const pollShapes = {
  "vi.waitFor imported from vitest": [
    `import { vi } from "vitest";\nawait vi.waitFor(() => undefined);\n`,
    [poll],
  ],
  "vi.waitUntil on the global vi": [
    `await vi.waitUntil(() => true);\n`,
    [poll],
  ],
  "expect.poll imported from vitest": [
    `import { expect } from "vitest";\nawait expect.poll(() => 1).toBe(1);\n`,
    [poll],
  ],
  "a waitFor of its own": [
    `const vi = { waitFor: async () => undefined };\nawait vi.waitFor();\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(pollShapes))
  test(`the poll wait rule judges ${shape}`, async () => {
    await reportedAs(code, ownedShapePlace, pollRule, expected, shape);
  });

// 공용 다시 묻기는 도구의 것이다. 시험은 그 자신을 수동 시계로 볼 때만 부르고, 시계를 모르면 막는다.
const sharedPoll = diagnostic("tests/no-poll-wait", "shared");
const sharedPollHead = `import { realClock } from "@babojubot/process";
import { pollFor } from "@babojubot/process/test-cleanup";
import * as cleanup from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
declare const ask: () => string | undefined;
declare const signal: AbortSignal;
const clock = manualClock();
`;
/** @satisfies {Record<string, [string, ReturnType<typeof diagnostic>[]]>} */
const sharedPollShapes = {
  "a shared poll on the real clock": [
    `await pollFor(ask, { intervalMs: 5, signal, timers: realClock });\n`,
    [sharedPoll],
  ],
  "a shared poll through its module's namespace": [
    `await cleanup.pollFor(ask, { intervalMs: 5, signal, timers: realClock });\n`,
    [sharedPoll],
  ],
  "a shared poll under another name": [
    `const again = pollFor;\nawait again(ask, { intervalMs: 5, signal, timers: realClock });\n`,
    [sharedPoll],
  ],
  "a shared poll whose clock is only typed as timers": [
    `import type { Clock } from "@babojubot/process";\nexport const asked = (timers: Clock) => pollFor(ask, { intervalMs: 5, signal, timers });\n`,
    [sharedPoll],
  ],
  "a shared poll whose clock may be the real one": [
    `declare const real: boolean;\nawait pollFor(ask, { intervalMs: 5, signal, timers: real ? realClock : clock });\n`,
    [sharedPoll],
  ],
  "a shared poll on a manual clock with a real timer put in": [
    `await pollFor(ask, { intervalMs: 5, signal, timers: { ...clock, setTimeout } });\n`,
    [sharedPoll],
  ],
  "a shared poll whose clock has any type": [
    `declare const timers: any;\nawait pollFor(ask, { intervalMs: 5, signal, timers });\n`,
    [sharedPoll],
  ],
  "a shared poll whose arguments are spread": [
    `declare const given: Parameters<typeof pollFor<string>>;\nawait pollFor(...given);\n`,
    [sharedPoll],
  ],
  "a shared poll on a manual clock": [
    `await pollFor(ask, { intervalMs: 5, signal, timers: clock });\n`,
    [],
  ],
  "a shared poll whose options hold a manual clock": [
    `const options = { intervalMs: 5, signal, timers: clock };\nexport const asked = (timers: ReturnType<typeof manualClock>) => pollFor(ask, { ...options, timers });\nawait pollFor(ask, options);\n`,
    [],
  ],
  "a pollFor of its own": [
    `{\n  const own = async (options: object) => options;\n  function pollFor(options: object) {\n    return own(options);\n  }\n  await pollFor({ timers: realClock });\n}\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(sharedPollShapes))
  test(`the poll wait rule judges ${shape}`, async () => {
    await reportedAs(
      `${sharedPollHead}${code}`,
      ownedShapePlace,
      pollRule,
      expected,
      shape
    );
  });

test("the tick wait rule covers the tests of the engine, the scripts and the agent tools", async () => {
  const [code] = tickShapes["a resolved promise awaited as a step"];
  for (const place of [
    "packages/process/src/script-wait.test.ts",
    "packages/process/src/owned-test-run/past-tier.check.ts",
    "scripts/server-output.test.ts",
    ".agents/scripts/check-worker-change.test.ts",
  ])
    await reportedAs(code, place, tickRule, [tick], place);
});

test("the poll wait rule covers every test file, the engine's own included", async () => {
  const [code] = pollShapes["vi.waitFor imported from vitest"];
  const engine = `import { realClock } from "./clock.ts";
import { pollFor } from "./script-wait.ts";
export const asked = (signal: AbortSignal) =>
  pollFor(() => true, { intervalMs: 5, signal, timers: realClock });
`;
  for (const place of [
    "packages/process/src/script-wait.test.ts",
    "packages/process/src/lease-hidden.alone.test.ts",
  ]) {
    await reportedAs(code, place, pollRule, [poll], place);
    await reportedAs(engine, place, pollRule, [sharedPoll], place);
  }
  const [shared] = sharedPollShapes["a shared poll on the real clock"];
  for (const place of [
    "apps/web/e2e/home.spec.ts",
    "apps/web/e2e/support/organization.ts",
    "scripts/verify-plan.test.ts",
    ".agents/scripts/check-worker-change.test.ts",
  ])
    await reportedAs(
      `${sharedPollHead}${shared}`,
      place,
      pollRule,
      [sharedPoll],
      place
    );
});

test("the poll wait rule leaves the shared poll to the server's test support, which names what it observes", async () => {
  const place = "apps/server/test/path-wait.ts";
  const [shared] = sharedPollShapes["a shared poll on the real clock"];
  await reportedAs(`${sharedPollHead}${shared}`, place, pollRule, [], place);
  const [code] = pollShapes["vi.waitFor imported from vitest"];
  await reportedAs(code, place, pollRule, [poll], place);
});

test("the repository config applies the poll and tick rules to the moved packages, the server and the web tests, support modules and fixtures, and leaves launching to the fixtures", async () => {
  const [pollCode] = pollShapes["vi.waitFor imported from vitest"];
  const [tickCode] = tickShapes["a resolved promise awaited as a step"];
  for (const place of [
    "packages/db/src/runs.test.ts",
    "packages/runtime/src/providers/codex.test.ts",
    "apps/server/test/workers.test.ts",
    "apps/server/src/shutdown.test.ts",
    "apps/server/test/support.ts",
    "apps/server/test/fixtures/fake-docker.ts",
    "apps/web/src/live-refresh.test.ts",
    "apps/web/test/playwright-config.test.ts",
    "apps/web/e2e/home.spec.ts",
    "apps/web/e2e/support/organization.ts",
    "apps/web/e2e/support/tiered-owner-run/in-stage.check.ts",
  ]) {
    await reportedAs(pollCode, place, pollRule, [poll], place);
    await reportedAs(tickCode, place, tickRule, [tick], place);
  }
  const [launchCode] = ownedLaunchShapes["a named import called directly"];
  for (const fixture of [
    "apps/server/test/fixtures/fake-docker.ts",
    "apps/web/e2e/support/misbehaving-server.mjs",
  ])
    await reportedAs(launchCode, fixture, ownedLaunchRule, [], fixture);
  for (const support of [
    "apps/server/test/support.ts",
    "apps/web/e2e/support/playwright-run.ts",
  ])
    await reportedAs(launchCode, support, ownedLaunchRule, [unowned], support);
});

// 옮긴 패키지의 시험은 네트워크 답을 소유 단계 안에서 기다려, 단계가 끝낼 때 요청도 끊긴다.
const fetchRule = ["tests/no-unsignalled-fetch"];
const unsignalled = diagnostic("tests/no-unsignalled-fetch", "unsignalled");
/** @satisfies {Record<string, [string, ReturnType<typeof diagnostic>[]]>} */
const fetchShapes = {
  "a fetch with only a URL": [
    `export const answer = await fetch("http://127.0.0.1:1/");\n`,
    [unsignalled],
  ],
  "a fetch whose options leave out the signal": [
    `export const answer = await fetch("http://127.0.0.1:1/", { method: "POST" });\n`,
    [unsignalled],
  ],
  "a fetch whose options come from elsewhere": [
    `const init = { method: "POST" };\nexport const answer = await fetch("http://127.0.0.1:1/", init);\n`,
    [unsignalled],
  ],
  "a fetch read from globalThis without a signal": [
    `export const answer = await globalThis.fetch("http://127.0.0.1:1/");\n`,
    [unsignalled],
  ],
  "a fetch under another name": [
    `const send = fetch;\nexport const answer = await send("http://127.0.0.1:1/");\n`,
    [unsignalled],
  ],
  // 이름만 같은 다른 함수다.
  "a fetch handed in": [
    `export const answer = (fetch) => fetch("http://127.0.0.1:1/");\n`,
    [],
  ],
  "a fetch in an argument of a function the page runs": [
    `export const answer = (page) => page.evaluate((url) => url, fetch("http://127.0.0.1:1/"));\n`,
    [unsignalled],
  ],
  "a fetch the page itself sends": [
    `export const answer = (page) => page.evaluate(async () => (await fetch("/api/providers")).status);\n`,
    [],
  ],
  "a fetch given the step's signal": [
    `export const answer = (url, init) => owner.step("STAGE", (signal) => fetch(url, { ...init, signal }), { cancel: { endMs: 1 } });\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(fetchShapes))
  test(`the unsignalled fetch rule judges ${shape}`, async () => {
    for (const place of [
      "packages/db/src/runs.test.ts",
      "packages/files/src/folder.test.ts",
      "packages/runtime/src/providers/codex.test.ts",
    ])
      await reportedAs(code, place, fetchRule, expected, `${place}: ${shape}`);
  });

// Playwright의 시한은 티어의 소유자와 설정이 정한다. 시험은 넘기지 않고, 지원 모듈과 설정은 티어 모듈이 준 값만 넘긴다.
const timeoutRule = ["tests/no-playwright-timeout-override"];
const timeoutOf = (messageId) =>
  diagnostic("tests/no-playwright-timeout-override", messageId);
const timeoutHead = `import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";\nimport { reportAfter, type StageDeadline } from "@babojubot/process/test-cleanup";\nimport { stageTierMs } from "@babojubot/process/test-support";\nimport { requestLimitMs } from "@babojubot/process/test-tiers";\ndeclare const page: Page;\ndeclare const box: Locator;\ndeclare const request: APIRequestContext;\ndeclare const deadline: StageDeadline;\n`;
const timeoutTests = [
  "apps/web/e2e/home.spec.ts",
  "apps/web/e2e/support/tiered-owner-run/in-stage.check.ts",
];
const timeoutSupport = [
  "apps/web/e2e/support/organization.ts",
  "apps/web/playwright.config.ts",
];
/**
 * 시험 자리와 지원 자리에서 저마다 내는 진단.
 * @satisfies {Record<string, [code: string, inTest: string[], inSupport: string[]]>}
 */
const timeoutShapes = {
  "a number on an assertion": [
    `await expect(box).toBeVisible({ timeout: 5_000 });\n`,
    ["given"],
    ["untiered"],
  ],
  "a number on an action, a navigation, a request and a wait": [
    `await box.click({ timeout: 1 });\nawait page.goto("/", { timeout: 2 });\nawait request.get("/", { timeout: 3 });\nawait page.waitForResponse(() => true, { timeout: 4 });\n`,
    ["given", "given", "given", "given"],
    ["untiered", "untiered", "untiered", "untiered"],
  ],
  "a value of the tier module": [
    `await box.click({ timeout: stageTierMs.step });\n`,
    ["given"],
    [],
  ],
  "a value the tier module makes from another": [
    `await box.click({ timeout: reportAfter(stageTierMs.step) });\n`,
    ["given"],
    [],
  ],
  "a value the tier module makes from a number": [
    `await box.click({ timeout: reportAfter(9_000) });\n`,
    ["given"],
    ["untiered"],
  ],
  "what is left of a deadline, which can be 0": [
    `await request.get("/", { timeout: deadline.remainingMs() });\nconst share = deadline.remainingMs() / 4;\nawait request.get("/", { timeout: share });\n`,
    ["given", "given"],
    ["untiered", "untiered"],
  ],
  "a share of the request limit of a deadline, by name": [
    `const share = requestLimitMs(deadline) / 4;\nawait request.get("/", { timeout: share });\n`,
    ["given"],
    [],
  ],
  "a tier value stretched": [
    `await box.click({ timeout: stageTierMs.step * 2 });\n`,
    ["given"],
    ["untiered"],
  ],
  "a value from a parameter": [
    `export const get = (timeout: number) => request.get("/", { timeout });\n`,
    ["given"],
    ["untiered"],
  ],
  "options kept in a constant": [
    `const slow = { timeout: 9_000 };\nawait expect(box).toBeVisible(slow);\n`,
    ["given"],
    ["untiered"],
  ],
  "options spread into others": [
    `const slow = { timeout: 9_000 };\nawait box.click({ force: true, ...slow });\n`,
    ["given"],
    ["untiered"],
  ],
  "options kept under the Playwright type": [
    `const slow: Parameters<Locator["click"]>[0] = { timeout: 9_000 };\nawait box.click(slow);\n`,
    ["given"],
    ["untiered"],
  ],
  "options given a Playwright type by a declaration": [
    `const raw = { timeout: 9_000 };\nconst slow: NonNullable<Parameters<Locator["click"]>[0]> = raw;\nawait box.click(slow);\n`,
    ["given"],
    ["untiered"],
  ],
  "options assigned to a Playwright type": [
    `const raw = { timeout: 9_000 };\nlet slow: NonNullable<Parameters<Locator["click"]>[0]> = {};\nslow = raw;\nawait box.click(slow);\n`,
    ["given"],
    ["untiered"],
  ],
  "options returned as a Playwright type": [
    `const raw = { timeout: 9_000 };\nconst slow = (): NonNullable<Parameters<Locator["click"]>[0]> => {\n  return raw;\n};\nawait box.click(slow());\n`,
    ["given"],
    ["untiered"],
  ],
  "options passed through other expressions, once each": [
    `const raw = { timeout: 9_000 };\nawait box.click(process.env.CI ? raw : {});\nawait box.click(raw satisfies NonNullable<Parameters<Locator["click"]>[0]>);\nawait box.click({ timeout: 9_000 } as const);\n`,
    ["given", "given", "given"],
    ["untiered", "untiered", "untiered"],
  ],
  "options chosen between and given a type, once each": [
    `type Click = NonNullable<Parameters<Locator["click"]>[0]>;\nconst raw = { timeout: 9_000 };\nawait box.click((process.env.CI ? { timeout: 9_000 } : {}) satisfies Click);\nawait box.click((process.env.CI ? raw : {}) as Click);\nawait box.click((process.env.CI ? { timeout: 9_000 } : {}) as { timeout?: number });\n`,
    ["given", "given", "given"],
    ["untiered", "untiered", "untiered"],
  ],
  "a fixture slot and the limits of the browser": [
    `test.extend<{ slot: void }>({ slot: [async ({}, use) => use(), { timeout: 9_000 }] });\ntest.use({ actionTimeout: 1, navigationTimeout: 2 });\ntest.describe.configure({ timeout: 3 });\n`,
    ["given", "given", "given", "given"],
    ["untiered", "untiered", "untiered", "untiered"],
  ],
  "a test that changes its own limit": [
    `test("x", async ({}, testInfo) => {\n  test.setTimeout(stageTierMs.boot);\n  testInfo.setTimeout(9_000);\n  test.slow();\n  page.setDefaultTimeout(1);\n});\n`,
    ["stretched", "stretched", "stretched", "stretched"],
    ["untiered", "stretched", "untiered"],
  ],
  "a block tried again": [
    `await expect(async () => {}).toPass();\n`,
    ["endless"],
    ["endless"],
  ],
  "options changed after they were made": [
    `const slow: NonNullable<Parameters<Locator["click"]>[0]> = {};\nslow.timeout = 9_000;\nslow["timeout"] = stageTierMs.step;\nawait box.click(slow);\n`,
    ["given", "given"],
    ["untiered"],
  ],
  "a limit of another kind of object set": [
    `const own: { timeout?: number } = {};\nown.timeout = 9_000;\n`,
    [],
    [],
  ],
  "a caller's Playwright options handed on": [
    `export const get: APIRequestContext["get"] = (path, options) => request.get(path, options);\n`,
    [],
    [],
  ],
  "the time limit of another tool": [
    `import { execFileSync } from "node:child_process";\nexecFileSync("git", ["status"], { timeout: 9_000 });\nsetTimeout(() => {}, 9_000);\n`,
    [],
    [],
  ],
};

for (const [shape, [code, inTest, inSupport]] of Object.entries(timeoutShapes))
  test(`the Playwright time limit rule judges ${shape}`, async () => {
    for (const [places, ids] of /** @type {const} */ ([
      [timeoutTests, inTest],
      [timeoutSupport, inSupport],
    ]))
      for (const place of places)
        await reportedAs(
          timeoutHead + code,
          place,
          timeoutRule,
          ids.map(timeoutOf),
          `${place}: ${shape}`
        );
  });

// Playwright와 Vitest는 두 이름을 모두 시험으로 돌린다. 없는 파일에는 형 정보가 없어, 시험에만 거는 규칙을 설정에서 읽는다.
test("a web test is held to the rules of a test by either name its runner takes", async () => {
  const eslint = new ESLint({ cwd: repository });
  for (const file of [
    "e2e/home.spec.ts",
    "e2e/home.test.ts",
    "src/home.spec.ts",
    "src/home.test.ts",
    "test/home.spec.ts",
    "test/home.test.ts",
  ]) {
    const { rules } = await eslint.calculateConfigForFile(`apps/web/${file}`);
    assert.deepEqual(
      ["tests/owned-test-shape", "tests/no-playwright-timeout-override"].map(
        (rule) => rules?.[rule]
      ),
      [[2], [2]],
      file
    );
  }
});

test("the Playwright time limit rule leaves only the inner test that is refused for it", async () => {
  const code = `import { test } from "@playwright/test";\ntest.setTimeout(1);\n`;
  const place =
    "apps/web/e2e/support/tiered-owner-run/refused-timeout/runner-timeout.check.ts";
  await reportedAs(code, place, timeoutRule, [], place);
});

// 서버의 상태는 소유자의 단계 하나로 다시 읽는다. `expect.poll`은 화면을 잰 값에만 쓴다.
const layoutRule = ["tests/no-layout-read-outside-settled"];
const layoutRead = diagnostic("tests/no-layout-read-outside-settled", "layout");
/** @satisfies {Record<string, [string, ReturnType<typeof diagnostic>[]]>} */
const layoutShapes = {
  "a locator's box": [
    `export const box = await area.boundingBox();\n`,
    [layoutRead],
  ],
  "a place read in the page": [
    `export const top = await area.evaluate((el) => el.getBoundingClientRect().top);\nexport const rects = await page.evaluate(() => document.body["getClientRects"]().length);\n`,
    [layoutRead, layoutRead],
  ],
  "a box reader taken out of its locator": [
    `export const { boundingBox } = area;\n`,
    [layoutRead],
  ],
  "a size and a scroll place": [
    `export const wide = await area.evaluate((el) => el.scrollWidth + el.scrollTop);\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(layoutShapes))
  test(`the layout rule judges ${shape}`, async () => {
    for (const place of [...e2ePlaces, "apps/web/bench/research-map.bench.ts"])
      await reportedAs(
        e2eHead + code,
        place,
        layoutRule,
        expected,
        `${place}: ${shape}`
      );
  });

const uiPollRule = ["tests/no-request-in-ui-poll"];
const requested = diagnostic("tests/no-request-in-ui-poll", "request");
const uiPollHead = `import { expect, type APIRequestContext, type Page } from "@playwright/test";\ndeclare const page: Page;\ndeclare const request: APIRequestContext;\n`;
/** @satisfies {Record<string, [string, ReturnType<typeof diagnostic>[]]>} */
const uiPollShapes = {
  "a request of the page": [
    `await expect.poll(async () => (await page.request.get("/")).status()).toBe(200);\n`,
    [requested],
  ],
  "a request in a named callback": [
    `const status = async () => (await request.get("/")).status();\nawait expect.poll(status).toBe(200);\n`,
    [requested],
  ],
  "a request context handed to a helper": [
    `declare function readState(from: APIRequestContext): Promise<number>;\nawait expect.poll(() => readState(page.request)).toBe(2);\n`,
    [requested],
  ],
  "a request narrowed to what is used": [
    `declare const from: Pick<APIRequestContext, "get">;\nawait expect.poll(async () => (await from.get("/")).status()).toBe(200);\n`,
    [requested],
  ],
  "a narrowed request handed to a helper": [
    `type Reader = Pick<APIRequestContext, "get" | "put">;\ndeclare const from: Reader;\ndeclare function readState(from: Reader): Promise<number>;\nawait expect.poll(() => readState(from)).toBe(2);\n`,
    [requested],
  ],
  "an object of its own with a get": [
    `const cache = new Map([["a", 1]]);\nawait expect.poll(() => cache.get("a")).toBe(1);\n`,
    [],
  ],
  "a fetch": [
    `await expect.poll(async () => (await fetch("http://127.0.0.1:1/")).status).toBe(200);\n`,
    [requested],
  ],
  "a value measured on the page": [
    `await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);\nawait page.request.get("/");\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(uiPollShapes))
  test(`the UI poll rule judges ${shape}`, async () => {
    for (const place of [
      ...timeoutTests,
      "apps/web/e2e/support/organization.ts",
    ])
      await reportedAs(
        uiPollHead + code,
        place,
        uiPollRule,
        expected,
        `${place}: ${shape}`
      );
  });

// 답은 상태와 계약을 함께 보는 입구로만 읽는다.
const replyRule = ["tests/no-unread-reply"];
const repliedWith = (kind) => diagnostic("tests/no-unread-reply", kind);
const replyHead = `import { expect, type APIRequestContext, type APIResponse, type Page, type Route } from "@playwright/test";\nimport type { Reply } from "@babojubot/contracts/testing";\ndeclare const page: Page;\ndeclare const route: Route;\ndeclare const request: APIRequestContext;\ndeclare const answer: APIResponse;\ndeclare const ask: () => Promise<Reply>;\ndeclare const read: (response: Promise<APIResponse>) => Promise<string>;\nexport {};\n`;
/** @satisfies {Record<string, [string, ReturnType<typeof diagnostic>[]]>} */
const replyShapes = {
  "a body read by json()": [
    `export const body: unknown = await answer.json();\n`,
    [repliedWith("json")],
  ],
  "a json taken out of the reply": [
    `const { json } = answer;\nexport const body: unknown = await json();\n`,
    [repliedWith("json")],
  ],
  "a json read through a computed name": [
    `export const body: unknown = await answer["json"]();\n`,
    [repliedWith("json")],
  ],
  "a body read from a narrowed reply": [
    `declare const narrow: Pick<APIResponse, "json">;\nexport const body: unknown = await narrow.json();\n`,
    [repliedWith("json")],
  ],
  "a body the page received": [
    `const response = await page.waitForResponse("/");\nexport const body: unknown = await response.json();\n`,
    [repliedWith("json")],
  ],
  "a body of a fetch": [
    `const response = await fetch("http://127.0.0.1:1/");\nexport const body: unknown = await response.json();\n`,
    [repliedWith("json")],
  ],
  "a reply seen only as ok": [
    `expect(answer.ok()).toBe(true);\n`,
    [repliedWith("ok")],
  ],
  "a reply seen only by toBeOK": [
    `await expect(answer).toBeOK();\n`,
    [repliedWith("ok")],
  ],
  "a fetch seen only as ok": [
    `expect((await fetch("http://127.0.0.1:1/")).ok).toBe(true);\n`,
    [repliedWith("ok")],
  ],
  "a request whose reply is dropped": [
    `await page.request.post("/");\nvoid request.get("/");\nrequest.put("/");\n`,
    [repliedWith("ignored"), repliedWith("ignored"), repliedWith("ignored")],
  ],
  "replies dropped together": [
    `await Promise.all([request.get("/"), request.get("/a")]);\nawait Promise.all(["/", "/a"].map((path) => request.get(path)));\n`,
    [repliedWith("ignored"), repliedWith("ignored")],
  ],
  "a fetch whose reply is dropped": [
    `await fetch("http://127.0.0.1:1/");\nvoid fetch("http://127.0.0.1:1/");\nawait Promise.all([fetch("http://127.0.0.1:1/"), fetch("http://127.0.0.1:1/a")]);\n`,
    [repliedWith("ignored"), repliedWith("ignored"), repliedWith("ignored")],
  ],
  "replies dropped after they all settled": [
    `await Promise.allSettled([request.get("/")]);\nawait Promise.race([request.get("/")]);\n`,
    [repliedWith("ignored"), repliedWith("ignored")],
  ],
  "a settled reply that is dropped, and a type that only shares its name": [
    `declare const settle: () => PromiseFulfilledResult<APIResponse>;\nsettle();\n{\n  interface PromiseFulfilledResult<T> {\n    label: string;\n    of?: T;\n  }\n  const named = (): PromiseFulfilledResult<APIResponse> => ({ label: "" });\n  named();\n}\n`,
    [repliedWith("ignored")],
  ],
  "a reply dropped by the caller of a helper": [
    `const say = () => request.post("/");\nawait say();\nawait ask();\n`,
    [repliedWith("ignored"), repliedWith("ignored")],
  ],
  "a type asserted on a reply's body": [
    `export const { id } = (await ask()).body as { id: string };\nexport const kept = (await ask()).body as unknown;\n`,
    [repliedWith("asserted")],
  ],
  "a type asserted on a body taken out of the reply": [
    `const { body } = await ask();\nexport const { id } = body as { id: string };\nexport const kept = body as unknown;\n`,
    [repliedWith("asserted")],
  ],
  "a type asserted on a renamed body": [
    `const { body: got } = await ask();\nexport const { id } = <{ id: string }>got;\n`,
    [repliedWith("asserted")],
  ],
  "a type asserted on a parameter's body": [
    `export const idOf = ({ body }: Reply) => (body as { id: string }).id;\n`,
    [repliedWith("asserted")],
  ],
  "a type asserted on a body that is not a reply's": [
    `const { body } = { body: 1 as unknown };\nexport const count = body as number;\n`,
    [],
  ],
  "a json reply stood in by hand": [
    `await route.fulfill({ status: 500, json: { error: { code: "internal" } } });\n`,
    [repliedWith("handwritten")],
  ],
  "json text stood in by hand": [
    `await route.fulfill({ status: 500, contentType: "application/json", body: "{}" });\nawait route.fulfill({ headers: { "Content-Type": "application/problem+json" }, body: "{}" });\n`,
    [repliedWith("handwritten"), repliedWith("handwritten")],
  ],
  "a stand-in of an unknown type": [
    `declare const contentType: string;\nawait route.fulfill({ contentType, body: "{}" });\n`,
    [repliedWith("handwritten")],
  ],
  "a stand-in whose headers do not say their names": [
    `const headers: Record<string, string> = { "Content-Type": "application/json" };\nawait route.fulfill({ status: 500, headers, body: "{}" });\n`,
    [repliedWith("handwritten")],
  ],
  "a stand-in whose headers name a text type": [
    `await route.fulfill({ headers: { "Content-Type": "text/html", "x-a": "b" }, body: "<p></p>" });\nawait route.fulfill({ headers: { "x-a": "b" }, body: "text" });\n`,
    [],
  ],
  "a stand-in kept in a variable": [
    `const replies = [{ status: 500, json: {} }, { status: 409, json: {} }];\nawait route.fulfill(replies[0]!);\n`,
    [repliedWith("handwritten")],
  ],
  "a page, a text and a passed-on reply stood in": [
    `await route.fulfill({ contentType: "text/html", body: "<p></p>" });\nawait route.fulfill({ body: "text" });\nawait route.fulfill({ response: answer });\nawait route.fulfill();\n`,
    [],
  ],
  "a reply handed to the entry": [
    `await read(request.get("/"));\nexport const text = await answer.text();\nexpect(answer.status()).toBe(404);\n`,
    [],
  ],
  "a page opened and a response awaited": [
    `await page.goto("/");\nawait page.waitForResponse("/");\n`,
    [],
  ],
  "an object of its own with json and ok": [
    `const own = { json: () => 1, ok: true };\nexport const values = [own.json(), own.ok];\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(replyShapes))
  test(`the reply rule judges ${shape}`, async () => {
    for (const place of e2ePlaces)
      await reportedAs(
        replyHead + code,
        place,
        replyRule,
        expected,
        `${place}: ${shape}`
      );
  });

// 공용 서버를 쓰는 시험은 앞뒤로 서버를 비우는 `test`로만 돈다.
const bareTestRule = ["tests/no-bare-playwright-test"];
const bareTest = diagnostic("tests/no-bare-playwright-test", "bareTest");
/** @satisfies {Record<string, [string, ReturnType<typeof diagnostic>[]]>} */
const bareTestShapes = {
  "a named import": [
    `import { expect, test } from "@playwright/test";\ntest("a", () => expect(1).toBe(1));\n`,
    [bareTest],
  ],
  "a renamed import": [
    `import { test as base } from "@playwright/test";\nexport const own = base.extend({});\n`,
    [bareTest],
  ],
  "a default import": [
    `import base from "playwright/test";\nbase("a", () => undefined);\n`,
    [bareTest],
  ],
  "a namespace import": [
    `import * as playwright from "@playwright/test";\nplaywright.test("a", () => undefined);\n`,
    [bareTest],
  ],
  "a re-export": [
    `export { test } from "@playwright/test";\nexport * from "@playwright/test";\n`,
    [bareTest, bareTest],
  ],
  "a dynamic import": [
    `const { test } = await import("@playwright/test");\ntest("a", () => undefined);\n`,
    [bareTest],
  ],
  "an import of other names and of types": [
    `import { expect, type Page } from "@playwright/test";\nimport type * as playwright from "@playwright/test";\nimport { test } from "./support/owner.ts";\nexport type Test = typeof playwright.test;\ntest("a", ({ page }: { page: Page }) => expect(page).toBeDefined());\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(bareTestShapes))
  test(`the bare Playwright test rule judges ${shape}`, async () => {
    await reportedAs(
      code,
      "apps/web/e2e/home.spec.ts",
      bareTestRule,
      expected,
      shape
    );
  });

test("the repository config applies the bare Playwright test rule to every web test and not to the module that builds the test", async () => {
  const [code] = bareTestShapes["a named import"];
  for (const place of [
    "apps/web/e2e/support/organization.spec.ts",
    "apps/web/e2e/support/idle-server-run/after-failure.check.ts",
    "apps/web/bench/research-map.bench.ts",
  ])
    await reportedAs(code, place, bareTestRule, [bareTest], place);
  await reportedAs(code, "apps/web/e2e/support/owner.ts", bareTestRule, [], "");
});

// 조직은 회차가 그 요청의 끝을 기다리는 입구로만 만든다.
const creationRule = ["tests/no-bare-organization-creation"];
const bareCreation = diagnostic(
  "tests/no-bare-organization-creation",
  "bareCreation"
);
const creationHead = `import type { APIRequestContext, Page } from "@playwright/test";\ndeclare const page: Page;\ndeclare const request: APIRequestContext;\ndeclare const base: string;\ndeclare const id: string;\ndeclare const options: { method: string };\n`;
/** @satisfies {Record<string, [string, ReturnType<typeof diagnostic>[]]>} */
const creationShapes = {
  "a post": [
    `export const made = page.request.post("/api/organizations", { data: {} });\n`,
    [bareCreation],
  ],
  "a post through a computed name": [
    `export const made = request["post"]("/api/organizations?from=a");\n`,
    [bareCreation],
  ],
  "a post taken out of the request": [
    `const { post } = request;\nexport const made = post("/api/organizations", { data: {} });\n`,
    [bareCreation],
  ],
  "a post to a path held by a constant": [
    `const path = "/api/organizations" as const;\nexport const made = request.post(path);\n`,
    [bareCreation],
  ],
  "a post to a whole address": [
    'export const made = [\n  request.post(`${base}/api/organizations`),\n  request.post(base + "/api/organizations/"),\n  request.post(new URL("/api/organizations", base).href),\n];\n',
    [bareCreation, bareCreation, bareCreation],
  ],
  "a fetch that posts": [
    `export const made = [\n  request.fetch("/api/organizations", { method: "post" }),\n  page.evaluate(() => fetch("/api/organizations", { method: "POST" })),\n];\n`,
    [bareCreation, bareCreation],
  ],
  "a fetch whose method cannot be read": [
    `export const made = [\n  request.fetch("/api/organizations", options),\n  request.fetch("/api/organizations", { ...options }),\n];\n`,
    [bareCreation, bareCreation],
  ],
  "a read of the organizations": [
    `export const read = [\n  request.get("/api/organizations"),\n  request.fetch("/api/organizations"),\n  request.fetch("/api/organizations", { method: "GET" }),\n];\n`,
    [],
  ],
  "a post below one organization": [
    "export const asked = [\n  request.post(`/api/organizations/${id}/stop`),\n  request.post(`/api/organizations/${id}`),\n];\n",
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(creationShapes))
  test(`the bare organization creation rule judges ${shape}`, async () => {
    await reportedAs(
      creationHead + code,
      "apps/web/e2e/home.spec.ts",
      creationRule,
      expected,
      shape
    );
  });

test("the repository config applies the bare organization creation rule to every E2E and bench file but the entry", async () => {
  const [code] = creationShapes["a post"];
  for (const place of [
    "apps/web/e2e/support/live-events.ts",
    "apps/web/e2e/support/idle-server-run/after-failure.check.ts",
    "apps/web/bench/research-map.bench.ts",
  ])
    await reportedAs(
      creationHead + code,
      place,
      creationRule,
      [bareCreation],
      place
    );
  await reportedAs(
    creationHead + code,
    "apps/web/e2e/support/organization.ts",
    creationRule,
    [],
    ""
  );
});

// 수동 시계의 예약은 바깥 소유자의 단계 안에서 기다려, 예약이 생기지 않으면 단계 code로 실패한다.
const scheduleRule = ["tests/no-bare-schedule-wait"];
const bareSchedule = diagnostic("tests/no-bare-schedule-wait", "bare");
/** @satisfies {Record<string, [string, ReturnType<typeof diagnostic>[]]>} */
const scheduleShapes = {
  "an awaited whenScheduled": [
    `export const set = async (clock) => {\n  await clock.whenScheduled(100);\n};\n`,
    [bareSchedule],
  ],
  "an awaited whenOnlyScheduled": [
    `export const set = async (clock) => {\n  await clock.whenOnlyScheduled(100, 200);\n};\n`,
    [bareSchedule],
  ],
  "a returned whenScheduled": [
    `export const set = (clock) => {\n  return clock.whenScheduled(100);\n};\n`,
    [bareSchedule],
  ],
  "a whenScheduled kept and awaited later": [
    `export const set = async (clock) => {\n  const scheduled = clock.whenScheduled(100);\n  await scheduled;\n};\n`,
    [bareSchedule],
  ],
  "a whenScheduled raced": [
    `export const set = (clock, other) => Promise.race([clock.whenScheduled(100), other]);\n`,
    [bareSchedule],
  ],
  "a whenScheduled followed by then": [
    `export const set = (clock, after) => clock.whenScheduled(100).then(after);\n`,
    [bareSchedule],
  ],
  "a whenScheduled named by a computed member": [
    `export const set = async (clock) => {\n  await clock["whenScheduled"](100);\n};\n`,
    [bareSchedule],
  ],
  "a whenScheduled in a function nested inside an owner step": [
    `export const set = (owner, clock, later) => owner.step("LIMIT_SET", () => later(() => clock.whenScheduled(100)));\n`,
    [bareSchedule],
  ],
  "a whenScheduled observed but not waited by the owner": [
    `export const set = (owner, clock) => owner.observe(clock.whenScheduled(100), "the timer");\n`,
    [bareSchedule],
  ],
  "a schedule wait the owner waits for by its code": [
    `export const set = (owner, clock, running) =>\n  owner.wait(owner.observe(clock.whenOnlyScheduled(100), "the timer"), "LIMIT_SET", { unless: running });\n`,
    [],
  ],
  "a schedule wait inside an owner step": [
    `export const set = (owner, clock) => owner.step("LIMIT_SET", () => clock.whenScheduled(100));\n`,
    [],
  ],
  "a kept schedule wait inside an owner step": [
    `export const set = (owner, clock) =>\n  owner.step("LIMIT_SET", async () => {\n    const scheduled = clock.whenOnlyScheduled(100, 200);\n    await scheduled;\n  });\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(scheduleShapes))
  test(`the bare schedule wait rule judges ${shape}`, async () => {
    for (const place of [
      "packages/db/src/runs.test.ts",
      "packages/files/src/folder.test.ts",
      "packages/runtime/src/providers/codex.test.ts",
    ])
      await reportedAs(
        code,
        place,
        scheduleRule,
        expected,
        `${place}: ${shape}`
      );
  });

// 항목이 있는지는 조회 실패 코드로 본다: existsSync는 다른 조회 실패도 "없음"으로 접는다.
const existsRule = ["tests/no-exists-sync"];
const existsCall = diagnostic("tests/no-exists-sync", "existsSync");
/** @satisfies {Record<string, [string, ReturnType<typeof diagnostic>[]]>} */
const existsShapes = {
  "a named import from node:fs": [
    `import { existsSync } from "node:fs";\nexport const gone = (file) => !existsSync(file);\n`,
    [existsCall],
  ],
  "a renamed import from fs": [
    `import { existsSync as exists } from "fs";\nexport const there = (file) => exists(file);\n`,
    [existsCall],
  ],
  "a call through the module namespace": [
    `import fs from "node:fs";\nexport const there = (file) => fs.existsSync(file);\n`,
    [existsCall],
  ],
  "a name taken from a dynamic import": [
    `const { existsSync: exists } = await import("node:fs");\nexport const there = (file) => exists(file);\n`,
    [existsCall],
  ],
  // 이름만 같은 다른 함수다.
  "an existsSync of its own": [
    `export const there = (store, file) => store.existsSync(file);\n`,
    [],
  ],
  "an existsSync another module gives": [
    `import { existsSync } from "./entries.ts";\nexport const there = (file) => existsSync(file);\n`,
    [],
  ],
  "a lookup by failure code": [
    `import { lstatSync } from "node:fs";\nexport const there = (file) => lstatSync(file);\n`,
    [],
  ],
  "a child program's source in a string": [
    `export const source = 'require("node:fs").existsSync(process.argv[1])';\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(existsShapes))
  test(`the existsSync rule judges ${shape}`, async () => {
    await reportedAs(code, ownedShapePlace, existsRule, expected, shape);
  });

test("the repository config applies the existsSync rule to every test file", async () => {
  const [code] = existsShapes["a named import from node:fs"];
  for (const place of [
    "packages/process/src/test-folders.test.ts",
    "apps/server/test/support.test.ts",
    "apps/web/e2e/support/server-process.spec.ts",
    "scripts/live/chaos-run.test.mjs",
    ".agents/scripts/run-worker.test.ts",
  ])
    await reportedAs(code, place, existsRule, [existsCall], place);
});

// 시험 본문이 맨손으로 기다리는 파일 일은 끝나지 않으면 부른 줄 없이 러너의 상한에서 멈추고, 정리가 그 일을 앞지른다.
const bareFileRule = ["tests/no-bare-file-call"];
const bareFileCall = diagnostic("tests/no-bare-file-call", "bareFileCall");
const vitestIt = `import { it, expect } from "vitest";\n`;
const readImport = `import { readFile } from "node:fs/promises";\n`;
/** @satisfies {Record<string, [string, ReturnType<typeof diagnostic>[]]>} */
const bareFileShapes = {
  "a renamed import": [
    `${vitestIt}import { readFile as read } from "fs/promises";\nit("a", async () => {\n  await read("f");\n});\n`,
    [bareFileCall],
  ],
  "a namespace import's member": [
    `${vitestIt}import * as files from "node:fs/promises";\nit("a", async () => {\n  await files.mkdir("d");\n});\n`,
    [bareFileCall],
  ],
  "a default import's member": [
    `${vitestIt}import files from "node:fs/promises";\nit("a", async () => {\n  await files.stat("f");\n});\n`,
    [bareFileCall],
  ],
  "a member of fs.promises": [
    `${vitestIt}import fs from "node:fs";\nit("a", async () => {\n  await fs.promises.stat("f");\n});\n`,
    [bareFileCall],
  ],
  "a body of it.each": [
    `${vitestIt}${readImport}it.each([1, 2])("%s", async (n) => {\n  await readFile(String(n));\n});\n`,
    [bareFileCall],
  ],
  "a body of it.skipIf": [
    `${vitestIt}${readImport}it.skipIf(process.platform === "win32")("a", async () => {\n  await readFile("f");\n});\n`,
    [bareFileCall],
  ],
  "a body of it.runIf().each": [
    `${vitestIt}${readImport}it.runIf(process.env.DISK).each([1])("%s", async () => {\n  await readFile("f");\n});\n`,
    [bareFileCall],
  ],
  "a body with options after it": [
    `${vitestIt}${readImport}it("a", async () => {\n  await readFile("f");\n}, 1000);\n`,
    [bareFileCall],
  ],
  "a call the body returns": [
    `${vitestIt}${readImport}it("a", () => readFile("f"));\n`,
    [bareFileCall],
  ],
  "calls in an array": [
    `${vitestIt}${readImport}it("a", async () => {\n  await Promise.all([readFile("f"), readFile("g")]);\n});\n`,
    [bareFileCall, bareFileCall],
  ],
  "a call in an assertion": [
    `${vitestIt}${readImport}it("a", async () => {\n  await expect(readFile("f")).rejects.toThrow();\n});\n`,
    [bareFileCall],
  ],
  "a call started before its wait": [
    `${vitestIt}${readImport}it("a", async () => {\n  const text = readFile("f", "utf8");\n  await owner.step("FILES", () => text);\n});\n`,
    [bareFileCall],
  ],
  "a call with a handler": [
    `${vitestIt}${readImport}it("a", async () => {\n  await readFile("f").then(String, String);\n});\n`,
    [bareFileCall],
  ],
  "an owned test's body": [
    `import { ownedTest } from "@babojubot/process/owned-test";\n${readImport}ownedTest("a", "quick", async () => {\n  await readFile("f");\n});\n`,
    [bareFileCall],
  ],
  "a node:test body": [
    `import { test } from "node:test";\n${readImport}test("a", async () => {\n  await readFile("f");\n});\n`,
    [bareFileCall],
  ],
  "a Playwright body": [
    `import { test } from "@playwright/test";\n${readImport}test("a", async () => {\n  await readFile("f");\n});\n`,
    [bareFileCall],
  ],
  "a hook before each test": [
    `import { beforeEach } from "vitest";\n${readImport}beforeEach(async () => {\n  await readFile("f");\n});\n`,
    [bareFileCall],
  ],
  "a hook around the whole file": [
    `import { afterAll, beforeAll } from "vitest";\n${readImport}beforeAll(async () => {\n  await readFile("f");\n});\nafterAll(() => readFile("f"));\n`,
    [bareFileCall, bareFileCall],
  ],
  "a hook of the test function": [
    `import { test } from "@playwright/test";\n${readImport}test.beforeAll(async () => {\n  await readFile("f");\n});\n`,
    [bareFileCall],
  ],
  // Playwright의 조건 주석은 첫 인자의 함수로 건너뛸지 정한다. 시험 본문이 아니다.
  "the condition of a Playwright skip": [
    `import { test } from "@playwright/test";\n${readImport}test.skip(async () => !(await readFile("f")), "no fixture");\n`,
    [],
  ],
  "the condition of a repository test's fixme": [
    `import { test } from "./support/owner.ts";\n${readImport}test.fixme(async () => !(await readFile("f")), "no fixture");\n`,
    [],
  ],
  "the body of a titled Playwright skip": [
    `import { test } from "@playwright/test";\n${readImport}test.skip("a", async () => {\n  await readFile("f");\n});\n`,
    [bareFileCall],
  ],
  "the body of an untitled node:test": [
    `import { test } from "node:test";\n${readImport}test(async () => {\n  await readFile("f");\n});\ntest.skip(async () => {\n  await readFile("f");\n});\n`,
    [bareFileCall, bareFileCall],
  ],
  "a function of the same name from another module": [
    `${vitestIt}import { readFile } from "./files.ts";\nit("a", async () => {\n  await readFile("f");\n});\n`,
    [],
  ],
  "a parameter that shadows the import": [
    `${vitestIt}${readImport}use(readFile);\nit.each([async () => "x"])("a", async (readFile) => {\n  await readFile("f");\n});\n`,
    [],
  ],
  "work handed to an owner to run": [
    `${vitestIt}${readImport}it("a", async () => {\n  await owner.step("FILES", () => readFile("f"));\n});\n`,
    [],
  ],
  "a double the test hands to the product": [
    `${vitestIt}${readImport}it("a", async () => {\n  await run({ read: (file) => readFile(file) });\n});\n`,
    [],
  ],
  "a helper inside the body": [
    `${vitestIt}${readImport}it("a", async () => {\n  const read = () => readFile("f");\n  await owner.step("FILES", read);\n});\n`,
    [],
  ],
  "a function declared inside the body": [
    `${vitestIt}${readImport}it("a", async () => {\n  async function read() {\n    await readFile("f");\n  }\n  await owner.step("FILES", read);\n});\n`,
    [],
  ],
  "a synchronous file call": [
    `${vitestIt}import { readFileSync } from "node:fs";\nit("a", () => {\n  readFileSync("f");\n});\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(bareFileShapes))
  test(`the bare file call rule judges ${shape}`, async () => {
    await reportedAs(code, ownedShapePlace, bareFileRule, expected, shape);
  });

test("the repository config applies the bare file call rule to every test file", async () => {
  const [code] = bareFileShapes["a node:test body"];
  for (const place of [
    "packages/runtime/src/providers/container.test.ts",
    "apps/server/test/support.test.ts",
    "apps/web/e2e/support/server-process.spec.ts",
    "scripts/live/chaos-run.test.mjs",
    ".agents/scripts/run-worker.test.ts",
  ])
    await reportedAs(code, place, bareFileRule, [bareFileCall], place);
});

// 폴더 감시는 감시가 시작되기 전의 변화를 놓칠 수 있어, 시험과 가짜 프로그램은 연결이나 명시적 신호로 맞춘다.
const watchRule = ["tests/no-file-watch"];
const watchUse = diagnostic("tests/no-file-watch", "watch");
/** @satisfies {Record<string, [string, ReturnType<typeof diagnostic>[]]>} */
const watchShapes = {
  "a named import from node:fs": [
    `import { watch } from "node:fs";\nexport const follow = (file) => watch(file, () => {});\n`,
    [watchUse],
  ],
  "a renamed watchFile import from fs": [
    `import { watchFile as follow } from "fs";\nexport const track = (file) => follow(file, () => {});\n`,
    [watchUse],
  ],
  "a call through the module namespace": [
    `import fs from "node:fs";\nexport const follow = (file) => fs.watch(file, () => {});\n`,
    [watchUse],
  ],
  "a namespace import's watchFile": [
    `import * as fs from "fs";\nexport const track = (file) => fs.watchFile(file, () => {});\n`,
    [watchUse],
  ],
  "a watch import from node:fs/promises": [
    `import { watch } from "node:fs/promises";\nexport const follow = (file) => watch(file);\n`,
    [watchUse],
  ],
  "a watch through fs.promises": [
    `import fs from "node:fs";\nexport const follow = (file) => fs.promises.watch(file);\n`,
    [watchUse],
  ],
  "a watch method on another object": [
    `const files = { watch: () => undefined };\nexport const look = () => files.watch();\n`,
    [],
  ],
  "another read from node:fs/promises": [
    `import { readFile } from "node:fs/promises";\nexport const read = (file) => readFile(file, "utf8");\n`,
    [],
  ],
  "a child program's source in a string": [
    `export const source = 'require("node:fs").watch(process.argv[1])';\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(watchShapes))
  test(`the file watch rule judges ${shape}`, async () => {
    await reportedAs(code, ownedShapePlace, watchRule, expected, shape);
  });

test("the repository config applies the file watch rule to tests and fixture programs", async () => {
  const [code] = watchShapes["a named import from node:fs"];
  for (const place of [
    "packages/runtime/src/providers/container.test.ts",
    "apps/server/test/support.test.ts",
    "packages/runtime/test-fixtures/fake-docker.mjs",
    "packages/runtime/test-fixtures/fixture-point.ts",
    "packages/runtime/test-fixtures/nested/program.mjs",
  ])
    await reportedAs(code, place, watchRule, [watchUse], place);
  await reportedAs(
    code,
    "packages/runtime/src/providers/relay.ts",
    watchRule,
    [],
    "packages/runtime/src/providers/relay.ts"
  );
});

// 시험 조건은 호출 경계에서 대역으로 준다: 전역·가져온 값의 속성, 실제 객체의 메서드를 사후에 바꾸면 다른 시험과 제품이 같은 객체를 본다.
const patchRules = ["tests/no-monkey-patch"];
const patchPlace = "packages/process/src/tiered-helpers.test.ts";
const patchHead = `import { vi } from "vitest";\nimport net from "node:net";\nimport * as fsp from "node:fs/promises";\nimport { ChildProcess } from "node:child_process";\n`;
/** @type {Record<string, [string, string[]]>} */
const patchShapes = {
  "a global property defined": [
    `Object.defineProperty(process, "platform", { value: "aix" });\n`,
    ["shared"],
  ],
  "a global property defined through Reflect": [
    `Reflect.defineProperty(process, "arch", { value: "x" });\n`,
    ["shared"],
  ],
  "a global assigned": [
    `globalThis.fetch = (() => {}) as never;\n`,
    ["shared"],
  ],
  "a global's property assigned": [`process.exitCode = 3;\n`, ["shared"]],
  "a global's member merged into": [
    `Object.assign(process.env, { A: "1" });\n`,
    ["shared"],
  ],
  "an imported module's member assigned": [
    `net.connect = (() => {}) as never;\n`,
    ["shared"],
  ],
  "an imported prototype's method defined": [
    `Object.defineProperty(ChildProcess.prototype, "kill", { value: () => true });\n`,
    ["shared"],
  ],
  "a real object's method assigned": [
    `const server = net.createServer();\nserver.listen = (() => server) as typeof server.listen;\n`,
    ["method"],
  ],
  "a built-in object's method assigned": [
    `const seen = new Map<string, number>();\nseen.get = () => 1;\n`,
    ["method"],
  ],
  "a real object's method defined": [
    `const server = net.createServer();\nObject.defineProperty(server, "listen", { value: () => server });\n`,
    ["method"],
  ],
  "a real object's method merged into": [
    `const server = net.createServer();\nObject.assign(server, { listen: () => server });\n`,
    ["method"],
  ],
  "a global stubbed": [
    `vi.stubGlobal("fetch", () => undefined);\n`,
    ["shared"],
  ],
  "a global's member deleted": [`delete process.env.A;\n`, ["shared"]],
  "a local fixture's field merged into": [
    `const error = new Error("a");\nObject.assign(error, { code: "X" });\n`,
    [],
  ],
  "a global spied on": [`vi.spyOn(console, "log");\n`, ["spy"]],
  "an imported prototype spied on": [
    `vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(() => true);\n`,
    ["spy"],
  ],
  "an object from elsewhere spied on": [
    `declare function watch(): { open: () => boolean };\nconst watched = watch();\nvi.spyOn(watched, "open").mockReturnValue(false);\n`,
    ["spy"],
  ],
  "a module namespace observed": [`vi.spyOn(net, "connect");\n`, ["spy"]],
  "a module namespace doubled": [
    `vi.spyOn(fsp, "rm").mockResolvedValue(undefined);\n`,
    ["spy"],
  ],
  "a local object literal spied on": [
    `const target = { read: () => "real" };\nvi.spyOn(target, "read").mockReturnValue("spied");\n`,
    ["spy"],
  ],
  "a spy through the other name of vi": [
    `import { vitest } from "vitest";\nvitest.spyOn(net, "connect");\nvitest.stubGlobal("fetch", undefined);\n`,
    ["spy", "shared"],
  ],
  "a spy through the module namespace": [
    `import * as all from "vitest";\nall.vi.spyOn(net, "connect");\n`,
    ["spy"],
  ],
  "a spy by bracket access": [`vi["spyOn"](net, "connect");\n`, ["spy"]],
  "spyOn kept under another name": [
    `const spy = vi.spyOn;\nspy(net, "connect");\n`,
    ["spy"],
  ],
  "spyOn taken out of vi": [
    `const { spyOn: spy } = vi;\nspy(net, "connect");\n`,
    ["spy"],
  ],
  "a new function, an environment stub and fake timers": [
    `vi.fn(() => 1);\nvi.stubEnv("A", "1");\nvi.useFakeTimers();\nvi.setSystemTime(0);\n`,
    [],
  ],
  "a spyOn that is not vitest's": [
    `declare const page: { spyOn: (name: string) => void };\npage.spyOn("connect");\n`,
    [],
  ],
  "a console method assigned by its name": [
    `declare const level: "log";\nconsole[level] = () => {};\n`,
    ["shared"],
  ],
  "a local holder's function property assigned": [
    `const holder: { heard?: (n: number) => void } = {};\nholder.heard = () => {};\n`,
    [],
  ],
  "a hoisted holder's function property assigned": [
    `const signals = vi.hoisted(() => ({ heard: undefined as undefined | (() => void) }));\nsignals.heard = () => {};\n`,
    [],
  ],
  "a local fixture's property defined": [
    `const error = new Error("a");\nObject.defineProperty(error, "cause", { value: 1 });\n`,
    [],
  ],
  "a local class's prototype defined": [
    `class Local {}\nObject.defineProperty(Local.prototype, "shared", { value: 1 });\n`,
    [],
  ],
  "a local value's field assigned": [
    `const count = { n: 1 };\ncount.n = 2;\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(patchShapes))
  test(`the monkey-patch rule judges ${shape}`, async () => {
    assert.deepEqual(
      await idsOf(patchHead + code, patchPlace, patchRules),
      expected.map((messageId) =>
        diagnostic("tests/no-monkey-patch", messageId)
      )
    );
  });

test("the monkey-patch rule judges every package's tests and test helpers", async () => {
  const code = `${patchHead}vi.spyOn(net, "connect");\n`;
  for (const place of [
    "packages/db/src/client.test.ts",
    "packages/runtime/src/providers/relay.test.ts",
    "packages/runtime/src/providers/fixture-points-support.ts",
    "apps/server/test/support.test.ts",
    "apps/web/src/markdown.test.tsx",
    "apps/web/e2e/research-map.spec.ts",
    "apps/web/e2e/support/layout.ts",
    "apps/web/bench/research-map.bench.ts",
  ])
    assert.deepEqual(
      await idsOf(code, place, patchRules),
      [diagnostic("tests/no-monkey-patch", "spy")],
      place
    );
});

const consoleOwner = "packages/process/src/diagnostic-watch-support.ts";

test("only the diagnostic watch assigns the console methods diagnostics use, and it assigns nothing else shared", async () => {
  const shared = [diagnostic("tests/no-monkey-patch", "shared")];
  for (const code of [
    `declare const level: "info" | "warn" | "error";\nconsole[level] = () => {};\n`,
    `declare const level: "warn";\nconsole[level] = () => {};\n`,
    `console.info = () => {};\n`,
    `console["error"] = () => {};\n`,
  ]) {
    assert.deepEqual(await idsOf(code, consoleOwner, patchRules), [], code);
    assert.deepEqual(
      await idsOf(code, "packages/process/src/test-support.ts", patchRules),
      shared,
      code
    );
  }
  for (const code of [
    `console.log = () => {};\n`,
    `console.Console = {} as never;\n`,
    `console["table"] = () => {};\n`,
    `declare const level: "warn" | "log";\nconsole[level] = () => {};\n`,
    `declare const level: string;\n(console as unknown as Record<string, unknown>)[level] = 1;\n`,
    `declare const level: never;\nconsole[level] = 1 as never;\n`,
    `declare const level: any;\nconsole[level] = 1;\n`,
    `globalThis.fetch = (() => {}) as never;\n`,
    `globalThis.console = {} as never;\n`,
    `delete (console as { log?: unknown }).log;\n`,
  ])
    assert.deepEqual(await idsOf(code, consoleOwner, patchRules), shared, code);
});

// node:test의 mock은 새 함수(`fn`)만 만든다. 나머지 입구는 받은 객체의 메서드·속성이나 전역 시계를 그 자리에서 바꾼다.
const nodeMockPlace = "scripts/live/chaos-run.test.mjs";
/** @type {Record<string, [string, string[]]>} */
const nodeMockShapes = {
  "a console method replaced through the shared mock": [
    `import { mock } from "node:test";\nmock.method(console, "error");\n`,
    ["nodeMock"],
  ],
  "a method replaced through the test context's mock": [
    `import { test } from "node:test";\ntest("x", (t) => {\n  t.mock.method(console, "error");\n});\n`,
    ["nodeMock"],
  ],
  "the clock replaced through the test context's mock": [
    `import { test } from "node:test";\ntest("x", (t) => {\n  t.mock.timers.enable({ apis: ["setTimeout"] });\n  t.mock.timers.tick(1);\n});\n`,
    ["nodeMock", "nodeMock"],
  ],
  "a getter, a setter and a property replaced": [
    `import { mock } from "node:test";\nmock.getter(process, "pid", () => 1);\nmock.setter(process, "exitCode", () => {});\nmock.property(process, "exitCode", 3);\n`,
    ["nodeMock", "nodeMock", "nodeMock"],
  ],
  "a module replaced": [
    `import { mock } from "node:test";\nmock.module("node:fs", {});\n`,
    ["nodeMock"],
  ],
  "the shared mock under another name": [
    `import { mock as tracker } from "node:test";\ntracker.method(console, "log");\n`,
    ["nodeMock"],
  ],
  "the shared mock through the module namespace": [
    `import * as nodeTest from "node:test";\nnodeTest.mock.method(console, "log");\n`,
    ["nodeMock"],
  ],
  "the shared mock through the default export": [
    `import test from "node:test";\ntest.mock.method(console, "log");\n`,
    ["nodeMock"],
  ],
  "the shared mock kept in a variable": [
    `import { mock } from "node:test";\nconst tracker = mock;\ntracker.method(console, "log");\n`,
    ["nodeMock"],
  ],
  "an entry taken out of the mock": [
    `import { mock } from "node:test";\nconst { method } = mock;\nmethod(console, "log");\n`,
    ["nodeMock"],
  ],
  "an entry taken by bracket access": [
    `import { mock } from "node:test";\nmock["method"](console, "log");\n`,
    ["nodeMock"],
  ],
  "a new mock function": [
    `import { mock, test } from "node:test";\nmock.fn(() => 1);\ntest("x", (t) => {\n  t.mock.fn();\n});\n`,
    [],
  ],
};

for (const [shape, [code, expected]] of Object.entries(nodeMockShapes))
  test(`the monkey-patch rule judges ${shape}`, async () => {
    assert.deepEqual(
      await idsOf(code, nodeMockPlace, patchRules),
      expected.map((messageId) =>
        diagnostic("tests/no-monkey-patch", messageId)
      )
    );
  });

test("the monkey-patch rule judges the node:test files of the scripts and the agent tools", async () => {
  const code = `import { mock } from "node:test";\nmock.method(console, "error");\n`;
  for (const place of [
    "scripts/boot-check-flow.test.mjs",
    ".agents/scripts/worker-run.test.ts",
  ])
    assert.deepEqual(
      await idsOf(code, place, patchRules),
      [diagnostic("tests/no-monkey-patch", "nodeMock")],
      place
    );
});

test("a fake program ends through process.exit, not by leaving an exit code behind", async () => {
  for (const place of [
    "packages/runtime/test-fixtures/claude-simulator.mjs",
    "packages/process/test-fixtures/lifeline.mjs",
    "apps/server/test/fixtures/fake-docker.ts",
    "apps/web/e2e/support/misbehaving-server.mjs",
    ".agents/scripts/test-fixtures/run-worker-clock.ts",
  ])
    assert.deepEqual(
      await idsOf(`process.exitCode = 1;\n`, place, patchRules),
      [diagnostic("tests/no-monkey-patch", "shared")],
      place
    );
});

test("a sample lint cannot parse fails with the file, the place and the parser's message", async () => {
  // parser가 준 진단을 그대로 싣는다. 문구는 parser의 것이라 고정하지 않는다.
  const fatal = {
    ruleId: null,
    fatal: /** @type {const} */ (true),
    severity: /** @type {const} */ (2),
    line: 3,
    column: 7,
    message: "a parser's own words",
  };
  assert.throws(
    () => refuseUnparsed("scripts/lint-sample.mjs", [fatal]),
    (failure) =>
      failure instanceof LintParseFailure && failure.original === fatal
  );
  const unparsed = (failure) => {
    assert.ok(failure instanceof LintParseFailure, String(failure));
    const { filePath, line, column, original } = failure;
    return { filePath, line, column, fatal: original.fatal };
  };
  await assert.rejects(
    lint("const = 1;\n", "scripts/lint-sample.mjs", ["no-undef"]),
    (failure) => {
      assert.deepEqual(unparsed(failure), {
        filePath: "scripts/lint-sample.mjs",
        line: 1,
        column: 6,
        fatal: true,
      });
      return true;
    }
  );
  // 프로젝트에 들지 않은 파일의 실패는 줄이 없다.
  const outside = "packages/core/src/lint-sample-outside.ts";
  await assert.rejects(lint("export const a = 1;\n", outside), (failure) => {
    assert.deepEqual(unparsed(failure), {
      filePath: outside,
      line: undefined,
      column: undefined,
      fatal: true,
    });
    return true;
  });
});

// 형으로 판정하는 규칙은 형 정보 없이 돌면 판정하지 않고 통과시키는 대신 멈춘다. 자리는 그 규칙이 걸리는 디스크의 시험 파일이다.
const typeJudgedRules = {
  "tests/no-monkey-patch": patchPlace,
  "tests/no-ignored-close-error": "packages/db/src/client.test.ts",
  "tests/no-skipped-cleanup": "packages/db/src/client.test.ts",
  "tests/no-dropped-handler-errors": "apps/web/e2e/home.spec.ts",
  "tests/no-page-wide-locator": "apps/web/e2e/home.spec.ts",
  "tests/no-one-shot-ui-read": "apps/web/e2e/home.spec.ts",
  "tests/no-playwright-timeout-override": "apps/web/e2e/home.spec.ts",
  "tests/no-poll-wait": "packages/db/src/client.test.ts",
  "tests/no-request-in-ui-poll": "apps/web/e2e/home.spec.ts",
  "tests/no-unread-reply": "apps/web/e2e/home.spec.ts",
  "tests/no-unmarked-later-await": "packages/db/src/client.test.ts",
};

for (const [rule, place] of Object.entries(typeJudgedRules))
  test(`${rule} stops instead of passing when it has no type information`, async () => {
    const eslint = new ESLint({
      cwd: repository,
      ruleFilter: ({ ruleId }) => ruleId === rule,
      overrideConfig: [
        { files: [place], rules: { [rule]: "error" } },
        {
          languageOptions: {
            parserOptions: { projectService: false, project: null },
          },
        },
      ],
    });
    await assert.rejects(
      eslint.lintText("export const a = 1;\n", { filePath: place }),
      (error) => {
        assert.ok(error instanceof NeedsTypeInformation, String(error));
        assert.equal(error.rule, rule);
        return true;
      }
    );
  });

/**
 * 규칙이 보지 않는 모양: 본보기가 아니라 한계이고 리뷰가 본다. 규칙이 이 모양을 보게 되면 그 규칙의 시험으로 옮긴다.
 * @type {Record<string, [rules: string[], places: readonly string[], code: string]>}
 */
const unseen = {
  // 하나뿐인 차례는 no-tick-wait가 본다.
  "one turn before the state is read": [
    waitRules,
    testPlaces,
    `import { setImmediate, scheduler } from "node:timers/promises";\nawait setImmediate();\nexpect(done).toBe(true);\nawait scheduler.yield();\n`,
  ],
  "turns with other work between them": [
    waitRules,
    testPlaces,
    `await new Promise((r) => setImmediate(r));\nexpect(done).toBe(false);\nawait new Promise((r) => setImmediate(r));\n`,
  ],
  "a race a settled promise can win": [
    waitRules,
    testPlaces,
    `await Promise.race([ready, Promise.resolve("late")]);\n`,
  ],
  "a race won by a turn a function hands out": [
    waitRules,
    testPlaces,
    `const turn = () => new Promise((resolve) => setImmediate(resolve));\nawait Promise.race([ready, turn()]);\n`,
  ],
  "the text of a caught error kept in a let": [
    droppedRules,
    testPlaces,
    `try {\n  await work;\n} catch (error) {\n  let code = codeOf(error);\n  throw new Failure(code);\n}\n`,
  ],
  "a container handed to a function that may change it": [
    stateRules,
    testPlaces,
    `const seen = [];\ntest("a", () => run(seen));\ntest("b", () => {\n  expect(seen.length).toBe(1);\n});\n`,
  ],
  "an assertion on a value nobody checked": [
    fixtureRules,
    typedTestPlaces,
    `export const parsed = JSON.parse("{}") as { a: number };\ndeclare const value: unknown;\nexport const n = value as number;\n`,
  ],
  "a creation at an address a function was given": [
    creationRule,
    ["apps/web/e2e/home.spec.ts"],
    `export const send = (request, path) => request.post(path, { data: {} });\n`,
  ],
  "a creation through a renamed method of the request": [
    creationRule,
    ["apps/web/e2e/home.spec.ts"],
    `export const make = ({ post: send }) => send("/api/organizations", { data: {} });\n`,
  ],
  "a flow one read of the screen decides": [
    oneShotRules,
    e2ePlaces,
    oneShotHead +
      `if ((await box.getAttribute("aria-expanded")) !== "true") await box.click();\nconst name = await box.textContent();\nawait page.getByRole("link", { name: name! }).click();\n`,
  ],
  "another object under the same name": [
    laterRules,
    testPlaces,
    laterImport +
      laterHead +
      `child.exited = awaitedLater(p);\nexport const wait = (child) => Promise.race([child.exited, ${rejectsLate}]);\n`,
  ],
  "a callback its receiver never calls": [
    laterRules,
    testPlaces,
    laterImport +
      laterHead +
      `const later = awaitedLater(p);\nconst ignore = () => undefined;\nignore(async () => {\n  await later;\n});\n`,
  ],
  "a marked promise handed to a function of another file": [
    laterRules,
    testPlaces,
    laterImport +
      laterHead +
      `import { within } from "./support.ts";\nconst later = awaitedLater(p);\nawait within(later, 1000);\n`,
  ],
  "a marked promise handed to a function in another file's namespace": [
    laterRules,
    testPlaces,
    laterImport +
      laterHead +
      `import * as support from "./support.ts";\nconst later = awaitedLater(p);\nawait support.within(later, 1000);\n`,
  ],
  "a marked promise handed to a function of another package": [
    laterRules,
    testPlaces,
    laterImport +
      laterHead +
      `import { within } from "@babojubot/runtime/testing";\nconst later = awaitedLater(p);\nawait within(later, 1000);\n`,
  ],
};

for (const [shape, [rules, places, code]] of Object.entries(unseen))
  test(`the rules do not see ${shape}`, async () => {
    for (const place of places)
      assert.deepEqual(await lint(code, place, rules), [], place);
  });
