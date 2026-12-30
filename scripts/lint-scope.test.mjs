import assert from "node:assert/strict";
import {
  copyFileSync,
  globSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { present, TestEvidenceFailure } from "@babojubot/contracts/testing";
import { ownedTest } from "@babojubot/process/owned-test";
import { entryState } from "@babojubot/process/test-support";
import { ESLint } from "eslint";
import { parseDocument } from "yaml";
import { repositoryFiles, trackedFiles } from "./git.ts";
import { gitEnvironment } from "./git-fixture.ts";
import { LintParseFailure } from "./lint-rule-testing.mjs";
import {
  codeFormats,
  fakePrograms,
  fakeProgramsAmongTests,
  isTestFile,
} from "./test-files.mjs";

/** @import { TieredOwner } from "@babojubot/process/test-cleanup" */

const repository = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const eslint = new ESLint({ cwd: repository });
const require = createRequire(import.meta.url);
const tseslint = require("typescript-eslint");
const ts = require("typescript");

/** vitest·Playwright가 기본으로 모으는 형식. */
const runnerFormats = Object.freeze([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
]);
const testPlaces = [
  "packages/core/src/sample.test",
  "packages/core/src/sample.spec",
  "packages/runtime/src/providers/sample.test",
  "apps/server/test/sample.test",
  "apps/server/test/sample-support",
  // 따로 실행하는 시험 묶음(설정과 그 시험)은 그 폴더째 시험 코드다.
  "packages/process/src/sample-run/sample.check",
  "packages/process/src/sample-support",
  "packages/process/src/sample.test",
  "apps/web/src/sample.test",
  "apps/web/e2e/sample.spec",
  "apps/web/e2e/support/sample",
  "apps/web/bench/sample.bench",
  "scripts/sample.test",
  "scripts/live/sample.test",
  ".agents/scripts/sample.test",
];
const e2ePlaces = [
  "apps/web/e2e/sample.spec",
  "apps/web/e2e/support/sample",
  "apps/web/bench/sample.bench",
];
const scriptPlaces = ["scripts/sample", "scripts/live/sample"];
const runnerConfigPlaces = [
  "packages/core/vitest.sample.config",
  "apps/server/vitest.sample.config",
  "apps/web/vitest.sample.config",
  "apps/web/playwright.sample.config",
  "packages/process/src/sample-run/vitest.config",
];
/** lint 설정이 영역(패키지 경계·프로그램 띄우기·db·서버)마다 규칙을 거는 곳을 모두 담는다. */
const productPlaces = Object.freeze([
  "packages/contracts/src/sample",
  "packages/core/src/sample",
  "packages/db/src/sample",
  "packages/process/src/sample",
  "packages/process/src/sample-support",
  "packages/runtime/src/sample",
  "packages/runtime/src/providers/sample",
  "packages/runtime/src/providers/sample-support",
  "apps/server/src/sample",
  "apps/web/src/sample",
  "packages/runtime/test-fixtures/sample",
  "sample",
]);

/** 선언만 있는 파일(`.d.ts`)은 도는 코드가 없어 뺀다. */
const codeInRepository = () =>
  trackedFiles({ root: repository, env: gitEnvironment }).filter(
    (file) => /\.[cm]?[jt]sx?$/.test(file) && !file.endsWith(".d.ts")
  );

const rulesOf = async (file) =>
  (await eslint.calculateConfigForFile(file))?.rules ?? {};
const isError = (setting) =>
  setting !== undefined && [2, "error"].includes(setting[0] ?? setting);

async function missing(places, rules) {
  const gaps = [];
  for (const place of places)
    for (const format of runnerFormats) {
      const file = `${place}.${format}`;
      const set = await rulesOf(file);
      for (const rule of rules)
        if (!isError(set[rule])) gaps.push(`${file} ${rule}`);
    }
  return gaps;
}

test("every test file format a runner collects gets the test rules", async () => {
  assert.deepEqual(
    await missing(testPlaces, [
      "tests/launch-through-own-child",
      "tests/no-fixed-time-wait",
      "tests/no-skipped-cleanup",
    ]),
    []
  );
});

// 공용 다시 읽기를 부르는 예외는 이름 있는 관찰을 구현하는 지원 모듈의 것이다. 시험 그 자신은 이름이 무엇으로 끝나든 받지 않는다.
test("only the support modules of the server tests may call the shared poll", async () => {
  const pollSetting = async (name) =>
    (await rulesOf(`apps/server/test/${name}.ts`))["tests/no-poll-wait"];
  const observing = [2, { implementsObservations: true }];
  assert.deepEqual(await pollSetting("sample-support"), observing);
  for (const suffix of ["test", "spec", "check", "bench"])
    assert.notDeepEqual(await pollSetting(`sample.${suffix}`), observing);
});

test("every E2E file format gets the screen rules", async () => {
  assert.deepEqual(
    await missing(e2ePlaces, [
      "tests/no-page-wide-locator",
      "tests/no-one-shot-ui-read",
      "tests/no-layout-read-outside-settled",
    ]),
    []
  );
});

test("every test file reads a reply through its entry and waits for no bare turn, and every TypeScript one gives unknown data a shape before reading it", async () => {
  const tests = codeInRepository().filter(isTestFile);
  assert.ok(tests.length > 0);
  const gaps = [];
  for (const file of tests) {
    const set = await rulesOf(file);
    for (const rule of [
      "tests/no-unread-reply",
      "tests/no-tick-wait",
      ...(/\.[cm]?tsx?$/.test(file)
        ? [
            "product/no-assertion-on-parsed-data",
            "@typescript-eslint/no-explicit-any",
            "@typescript-eslint/no-unsafe-member-access",
            "@typescript-eslint/no-unsafe-call",
            "@typescript-eslint/no-unsafe-return",
            "@typescript-eslint/no-unsafe-argument",
          ]
        : []),
    ])
      if (!isError(set[rule])) gaps.push(`${file} ${rule}`);
  }
  assert.deepEqual(gaps, []);
});

test("every development script format gets the script rules", async () => {
  assert.deepEqual(
    await missing(scriptPlaces, [
      "product/no-ignored-error",
      "product/no-silent-exit-status",
      "product/no-bare-error",
    ]),
    []
  );
});

test("every code file that is not a test gets the failure and asserted type rules, wherever it lies", async () => {
  const gaps = new Set();
  for (const file of codeInRepository()) {
    if (isTestFile(file) || (await eslint.isPathIgnored(file))) continue;
    const set = await rulesOf(file);
    for (const rule of [
      "product/no-ignored-error",
      "product/no-silent-exit-status",
      "product/no-bare-error",
      "product/named-failure",
      "product/sync-command-timeout",
      "product/no-definite-assignment",
      "product/no-claimed-element",
      "@typescript-eslint/no-floating-promises",
      "@typescript-eslint/no-unsafe-type-assertion",
      "@typescript-eslint/no-unnecessary-type-assertion",
      "@typescript-eslint/no-non-null-assertion",
      "@typescript-eslint/no-shadow",
    ])
      if (!isError(set[rule])) gaps.add(file);
  }
  assert.deepEqual([...gaps], []);
});

/** 타입 정보는 디스크에 있는 파일만 받으므로 설정의 스크립트 glob마다 실제 파일 하나씩 본다. */
const scriptsOnDisk = [
  ".agents/scripts/worker-run.ts",
  "scripts/test-suites.ts",
  "scripts/provider-smoke.mjs",
  "scripts/live/chaos-interrupt.ts",
  "scripts/live/chaos-run.mjs",
  ".agents/skills/example-skill/scripts/lint-sample.ts",
];
async function missingOnDisk(rules) {
  const gaps = [];
  for (const file of scriptsOnDisk) {
    const set = await rulesOf(file);
    for (const rule of rules)
      if (!isError(set[rule])) gaps.push(`${file} ${rule}`);
  }
  return gaps;
}

test("every development script names its failures, and tests may make bare ones as values", async () => {
  assert.deepEqual(
    await missingOnDisk(["product/no-bare-error", "product/named-failure"]),
    []
  );
  for (const file of [
    "scripts/lint-scope.test.mjs",
    "scripts/live/chaos-interrupt.test.ts",
  ])
    assert.ok(!isError((await rulesOf(file))["product/no-bare-error"]), file);
});

/** 시험이 확인한 만큼만 말하고 실패에 이름을 붙이게 하는 규칙. 형 정보가 있어야 하는 것이 섞여 있어 디스크에 있는 파일로 본다. */
const checkedTestRules = [
  "@typescript-eslint/consistent-type-assertions",
  "@typescript-eslint/no-unsafe-type-assertion",
  "@typescript-eslint/no-unnecessary-type-assertion",
  "@typescript-eslint/no-non-null-assertion",
  "@typescript-eslint/no-shadow",
  "@typescript-eslint/no-deprecated",
  "@typescript-eslint/switch-exhaustiveness-check",
  "product/no-folded-union-branch",
  "product/no-definite-assignment",
  "product/no-claimed-element",
  "product/named-failure",
  "product/no-absent-call-as-empty",
  "product/no-chained-settled",
  "product/no-io-in-unreadable",
  "product/no-silent-exit-status",
  "product/no-cleanup-chain",
  "product/no-hand-poll",
  "tests/no-bare-thrown-error",
  "eqeqeq",
];

test("every test file gets the asserted type and failure rules, wherever it lies", async () => {
  // 가짜 프로그램은 시험이 아니라 프로그램이라 스크립트의 규칙을 받는다.
  const tests = codeInRepository().filter(
    (file) => isTestFile(file) && !matches(file, fakePrograms)
  );
  assert.ok(tests.length > 0);
  const gaps = [];
  for (const file of tests) {
    const set = await rulesOf(file);
    for (const rule of checkedTestRules)
      if (!isError(set[rule])) gaps.push(`${file} ${rule}`);
  }
  assert.deepEqual(gaps, []);
});

ownedTest(
  "a test file in a folder the settings never heard of gets the same rules",
  "quick",
  async (owner) => {
    const tests = [
      "packages/fresh/src/a.test.ts",
      "apps/fresh/test/a.spec.mjs",
      "tools/deep/er/a.test.mts",
      ".agents/fresh/deep/a.test.js",
    ];
    const root = await sampleRepository(owner, {
      ...Object.fromEntries(tests.map((file) => [file, "export {};\n"])),
      // 설정은 이런 파일을 찾아 블록을 만든다. 하나도 없는 저장소는 빈 블록이라 거절된다.
      "packages/fresh/vitest.config.ts": `export default { test: { setupFiles: ["./setup.ts"] } };\n`,
      "packages/fresh/setup.ts": "export {};\n",
      "packages/fresh/test-fixtures/fake.ts": "export {};\n",
    });
    // 설정은 자기 폴더를 저장소로 보므로 잇지 않고 옮긴다.
    for (const own of ["eslint.config.js", "package.json"])
      copyFileSync(path.join(repository, own), path.join(root, own));
    for (const shared of ["scripts", "node_modules"])
      symlinkSync(
        path.join(repository, shared),
        path.join(root, shared),
        "junction"
      );
    const fresh = new ESLint({ cwd: root });
    const gaps = [];
    for (const file of tests) {
      const { rules } = await fresh.calculateConfigForFile(file);
      for (const rule of checkedTestRules)
        if (!isError(rules[rule])) gaps.push(`${file} ${rule}`);
    }
    assert.deepEqual(gaps, []);
  }
);

const matches = (file, patterns) =>
  patterns.some((pattern) => path.matchesGlob(file, pattern));
/** 제품이 아닌 파일: 시험과 시험이 띄우는 가짜. */
const testSide = (file) => isTestFile(file) || matches(file, fakePrograms);
/** 가짜 프로그램이 스크립트와 달리 받지 않는 규칙과 까닭. */
const notForFakes = {
  "product/no-direct-launch":
    "a fake that launches a child does so as its job, and no owner lives in it",
  "product/package-import-scope":
    "a fake may use the test entries of the process package",
};

test("every fake program gets the rules of the development scripts", async () => {
  const fakes = codeInRepository().filter(
    (file) =>
      matches(file, fakeProgramsAmongTests) ||
      (matches(file, fakePrograms) && !isTestFile(file))
  );
  for (const folder of [
    ".agents/",
    "apps/server/",
    "apps/web/",
    "packages/process/",
    "packages/runtime/",
    "scripts/",
  ])
    assert.ok(
      fakes.some((file) => file.startsWith(folder)),
      `no fake program found under ${folder}`
    );
  const gaps = [];
  for (const file of fakes) {
    const script = await rulesOf(
      /\.[cm]?tsx?$/.test(file)
        ? "scripts/test-suites.ts"
        : "scripts/provider-smoke.mjs"
    );
    const set = await rulesOf(file);
    for (const rule of [
      ...Object.keys(script).filter((name) => isError(script[name])),
      "tests/no-monkey-patch",
    ])
      if (!isError(set[rule]) && !Object.hasOwn(notForFakes, rule))
        gaps.push(`${file} ${rule}`);
  }
  assert.deepEqual(gaps, []);
});

test("product code in every format and development scripts get the union rules", async () => {
  const rules = [
    "product/no-folded-union-branch",
    "@typescript-eslint/switch-exhaustiveness-check",
  ];
  assert.deepEqual(
    await missing(
      productPlaces.filter(
        (place) => place.includes("/src/") && !isTestFile(`${place}.ts`)
      ),
      rules
    ),
    []
  );
  assert.deepEqual(await missingOnDisk(rules), []);
});

test("only the diagnostics entry of the product may write to the console", async () => {
  const places = productPlaces.filter(
    (place) => place.includes("/src/") && !isTestFile(`${place}.ts`)
  );
  assert.deepEqual(await missing(places, ["no-console"]), []);
  const entry = await rulesOf("packages/contracts/src/diagnostic.ts");
  assert.ok(!isError(entry["no-console"]));
  assert.ok(isError(entry["product/no-bare-error"]));
});

test("only the definition of failureMessage may spell it out", async () => {
  assert.deepEqual(
    await missing(
      [...productPlaces, ...scriptPlaces, ...testPlaces, "docker/sample"],
      ["product/failure-message"]
    ),
    []
  );
  const definition = await rulesOf("packages/contracts/src/failure.ts");
  assert.ok(!isError(definition["product/failure-message"]));
});

test("runner configs get the test rules", async () => {
  const configs = [
    "packages/core/vitest.config.ts",
    "packages/runtime/vitest.alone.config.ts",
    "apps/server/vitest.files.config.ts",
    "apps/web/playwright.config.ts",
    "apps/web/e2e/support/shared-settings-run/playwright.config.ts",
  ];
  const gaps = [];
  for (const file of configs)
    if (!isError((await rulesOf(file))["tests/no-fixed-time-wait"]))
      gaps.push(file);
  assert.deepEqual(gaps, []);
  assert.deepEqual(
    await missing(runnerConfigPlaces, ["tests/no-fixed-time-wait"]),
    []
  );
});

test("a file gets the same rules in every format", async () => {
  // 형식으로 갈리는 규칙은 typescript-eslint가 TypeScript 형식에서 컴파일러와 겹치는 핵심 규칙을 바꾸는 것뿐이다(eslintRecommended).
  const recommended = tseslint.configs.eslintRecommended;
  assert.ok(
    "files" in recommended &&
      Array.isArray(recommended.files) &&
      recommended.rules,
    "typescript-eslint eslintRecommended has no files or rules"
  );
  const { files, rules: compilerChecked } = recommended;
  const gaps = [];
  const packageFolders = globSync("{apps,packages}/*/package.json", {
    cwd: repository,
  }).map((file) => path.dirname(file).replaceAll("\\", "/"));
  const places = new Set([
    ...testPlaces,
    ...scriptPlaces,
    ...runnerConfigPlaces,
    ...productPlaces,
    ...packageFolders.flatMap((folder) => [
      `${folder}/src/sample`,
      `${folder}/src/sample.test`,
    ]),
  ]);
  for (const place of places) {
    const base = await rulesOf(`${place}.ts`);
    const formats = new Set();
    const rules = new Set();
    for (const format of runnerFormats) {
      const file = `${place}.${format}`;
      const set = await rulesOf(file);
      const typeScript = files.some((pattern) =>
        path.matchesGlob(file, pattern)
      );
      for (const rule of new Set([...Object.keys(base), ...Object.keys(set)]))
        if (
          JSON.stringify(set[rule]) !== JSON.stringify(base[rule]) &&
          (typeScript || !Object.hasOwn(compilerChecked, rule))
        ) {
          formats.add(format);
          rules.add(rule);
        }
    }
    if (rules.size > 0)
      gaps.push(`${place}.{${[...formats]}} ${[...rules].sort().join(" ")}`);
  }
  assert.deepEqual(gaps, []);
});

function nearestConfig(relative) {
  for (let dir = path.dirname(relative); ; dir = path.dirname(dir)) {
    const config = path.join(dir, "tsconfig.json");
    if (entryState(path.join(repository, config)) === "present") return config;
    if (dir === ".")
      throw new TestEvidenceFailure({
        code: "VALUE_MISSING",
        what: `a tsconfig.json above ${relative}`,
      });
  }
}

/**
 * TypeScript는 디스크에 있는 파일만 프로그램에 넣으므로 표본은 실제 파일이어야 한다.
 * 타입 선언(`types`)을 찾게 node_modules는 저장소 것을 잇는다.
 * @param {TieredOwner} owner
 */
async function mirrorOf(owner, samples) {
  const mirror = await owner.within(
    owner.make("lint-scope-"),
    "SCRIPT_TEST_FOLDER"
  );
  const configs = new Set(["tsconfig.base.json"]);
  for (const config of samples.map(nearestConfig))
    for (const file of globSync("tsconfig{,.*}.json", {
      cwd: path.join(repository, path.dirname(config)),
    }))
      configs.add(path.join(path.dirname(config), file));
  for (const config of configs) {
    mkdirSync(path.join(mirror, path.dirname(config)), { recursive: true });
    copyFileSync(path.join(repository, config), path.join(mirror, config));
    const modules = path.join(path.dirname(config), "node_modules");
    if (
      entryState(path.join(repository, modules)) === "present" &&
      entryState(path.join(mirror, modules)) === "absent"
    )
      symlinkSync(
        path.join(repository, modules),
        path.join(mirror, modules),
        "junction"
      );
  }
  for (const sample of samples) {
    mkdirSync(path.join(mirror, path.dirname(sample)), { recursive: true });
    writeFileSync(path.join(mirror, sample), "export const a = 1;\n");
  }
  return mirror;
}

/**
 * lint가 타입을 얻는 가장 가까운 tsconfig.json의 프로그램에 없는 표본은 파일 없이 fatal "was not found by the project service"다.
 * 그래서 fatal 표본은 filesOf(fileNames)에 없을 때만 소속 밖이고, 프로그램에 든 fatal은 다른 원인이라 던진다.
 * @param {TieredOwner} owner
 */
async function projectMembership(owner, samples) {
  const mirror = await mirrorOf(owner, samples);
  const mirrorLint = new ESLint({
    cwd: mirror,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: [`**/*.${codeFormats}`],
        languageOptions: {
          parser: tseslint.parser,
          parserOptions: { projectService: true, tsconfigRootDir: mirror },
        },
      },
    ],
  });
  const results = await mirrorLint.lintFiles(samples);
  return new Map(
    results.map(({ filePath, messages }) => {
      const sample = path.relative(mirror, filePath).replaceAll("\\", "/");
      const fatal = messages.find((m) => m.fatal);
      if (!fatal) return [sample, true];
      if (!filesOf(mirror, nearestConfig(sample)).has(sample))
        return [sample, false];
      throw new LintParseFailure(sample, fatal);
    })
  );
}

/** @param {TieredOwner} owner */
async function outsideProjects(owner, samples) {
  const found = await projectMembership(owner, samples);
  assert.deepEqual(
    samples.filter((sample) => !found.has(sample)),
    [],
    "lint did not check these samples"
  );
  return samples.filter((sample) => !found.get(sample));
}

ownedTest(
  "the project check tells a file in a project from one outside every project",
  "quick",
  async (owner) => {
    // 패키지 뿌리와 빌드 산출물(dist) 폴더의 파일은 그 tsconfig.json의 include(src·러너 설정)에 들지 않는다.
    // 저장소 lint는 dist를 무시 목록으로 건너뛰지만, 이 판정은 무시 목록 없이 parser 경로만 본다.
    assert.deepEqual(
      await outsideProjects(owner, [
        "packages/core/src/sample.test.ts",
        "packages/core/sample-outside.test.ts",
        "packages/core/dist/sample.test.ts",
      ]),
      [
        "packages/core/sample-outside.test.ts",
        "packages/core/dist/sample.test.ts",
      ]
    );
  }
);

ownedTest(
  "every test file format and runner config belongs to a TypeScript project",
  "quick",
  async (owner) => {
    // TypeScript는 이름이 같고 확장자만 다른 파일 중 하나만 프로그램에 넣으므로(`a.ts`가 있으면 `a.tsx`·`a.js`는 빠진다) 형식마다 이름을 다르게 한다.
    const samples = [
      ...testPlaces,
      ...scriptPlaces,
      ...runnerConfigPlaces,
    ].flatMap((place) =>
      runnerFormats.map(
        (format) => `${place.replace("sample", `sample-${format}`)}.${format}`
      )
    );
    const configs = globSync("**/{vitest,playwright}{,.*}.config.*", {
      cwd: repository,
      exclude: (entry) => /(^|[\\/])node_modules$/.test(entry),
    });
    assert.ok(configs.length > 0, "no runner config found");
    assert.deepEqual(
      await outsideProjects(owner, [...samples, ...configs]),
      []
    );
  }
);

function filesOf(root, config) {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    path.join(root, config),
    undefined,
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new TestEvidenceFailure({
          code: "SETUP_FAILED",
          what: `${config} (${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")})`,
        });
      },
    }
  );
  return new Set(
    present(parsed, config).fileNames.map((file) =>
      path.relative(root, file).replaceAll("\\", "/")
    )
  );
}

/** @typedef {{ code: "CONFIG_MISSING", folder: string, configs: string[] } | { code: "TEST_NOT_IN_PROJECT", file: string } | { code: "TEST_NOT_IN_TEST_CONFIG", file: string } | { code: "TEST_IN_PRODUCT_CONFIG", file: string } | { code: "PRODUCT_NOT_IN_PRODUCT_CONFIG", file: string }} SplitGap */

/**
 * 시험 쪽 설정(tsconfig.test.json)에는 제품 파일이 들어도 된다: 시험 타입 검사는 가져오는 제품 파일을 어차피 함께 검사한다.
 * @type {(root: string, packages: string[], files: string[]) => SplitGap[]}
 */
function splitGaps(root, packages, files) {
  /** @type {SplitGap[]} */
  const gaps = [];
  const configs = ["tsconfig.json", "tsconfig.src.json", "tsconfig.test.json"];
  for (const folder of packages) {
    const absent = configs.filter(
      (config) => entryState(path.join(root, folder, config)) === "absent"
    );
    if (absent.length > 0) {
      gaps.push({ code: "CONFIG_MISSING", folder, configs: absent });
      continue;
    }
    const project = filesOf(root, `${folder}/tsconfig.json`);
    const product = filesOf(root, `${folder}/tsconfig.src.json`);
    const tests = filesOf(root, `${folder}/tsconfig.test.json`);
    const candidates = new Set([
      ...project,
      ...files.filter(
        (file) => file.startsWith(`${folder}/`) && testSide(file)
      ),
    ]);
    for (const file of candidates) {
      const isTest = testSide(file);
      if (isTest && !project.has(file))
        gaps.push({ code: "TEST_NOT_IN_PROJECT", file });
      if (isTest && !tests.has(file))
        gaps.push({ code: "TEST_NOT_IN_TEST_CONFIG", file });
      if (isTest && product.has(file))
        gaps.push({ code: "TEST_IN_PRODUCT_CONFIG", file });
      if (!isTest && !product.has(file))
        gaps.push({ code: "PRODUCT_NOT_IN_PRODUCT_CONFIG", file });
    }
  }
  return gaps;
}

function packagesToSplit(root) {
  return globSync("{apps,packages}/*/package.json", {
    cwd: root,
  }).map((file) => path.dirname(file).replaceAll("\\", "/"));
}

ownedTest(
  "the product and test type checks split files the way the test scope does",
  "quick",
  async (owner) => {
    // tsconfig는 JSON이라 시험 범위(codeFormats)를 가져올 수 없다. 저장소 파일과 형식마다 만든 표본으로 같은 범위인지 본다.
    const packages = packagesToSplit(repository);
    assert.ok(packages.length > 0, "no workspace package found");
    const files = repositoryFiles({ root: repository, env: gitEnvironment });
    assert.deepEqual(splitGaps(repository, packages, files), []);
    const samples = [
      ...packages.flatMap((folder) => [
        `${folder}/src/sample`,
        `${folder}/src/sample-support`,
        `${folder}/src/sample.test`,
        `${folder}/src/sample.spec`,
        `${folder}/vitest.sample.config`,
      ]),
      ...[...testPlaces, ...runnerConfigPlaces, ...productPlaces].filter(
        (place) => packages.some((folder) => place.startsWith(`${folder}/`))
      ),
    ]
      .filter((place, index, all) => all.indexOf(place) === index)
      .flatMap((place) =>
        runnerFormats.map(
          (format) => `${place.replace("sample", `sample-${format}`)}.${format}`
        )
      );
    assert.deepEqual(
      splitGaps(await mirrorOf(owner, samples), packages, samples),
      []
    );
  }
);

/** @param {TieredOwner} owner */
async function sampleRepository(owner, files) {
  const root = await owner.within(
    owner.make("lint-scope-split-"),
    "SCRIPT_TEST_FOLDER"
  );
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    writeFileSync(
      path.join(root, file),
      typeof content === "string" ? content : JSON.stringify(content)
    );
  }
  return root;
}
const sampleOptions = { allowJs: true, noEmit: true, types: [] };

ownedTest(
  "finds the packages to split by their package.json, not by a test config they may lack",
  "quick",
  async (owner) => {
    const root = await sampleRepository(owner, {
      "packages/fresh/package.json": { name: "@babojubot/fresh" },
      "packages/fresh/tsconfig.json": { compilerOptions: sampleOptions },
      "packages/fresh/src/a.test.ts": "export {};\n",
    });
    assert.deepEqual(packagesToSplit(root), ["packages/fresh"]);
  }
);

ownedTest(
  "reports a test file the lint project leaves out",
  "quick",
  async (owner) => {
    const root = await sampleRepository(owner, {
      "packages/fresh/package.json": { name: "@babojubot/fresh" },
      "packages/fresh/tsconfig.json": {
        compilerOptions: sampleOptions,
        include: ["src"],
        exclude: ["src/**/*.test.*"],
      },
      "packages/fresh/tsconfig.src.json": {
        compilerOptions: sampleOptions,
        include: ["src"],
        exclude: ["src/**/*.test.*"],
      },
      "packages/fresh/tsconfig.test.json": {
        compilerOptions: sampleOptions,
        include: ["src/**/*.test.*"],
      },
      "packages/fresh/src/a.ts": "export {};\n",
      "packages/fresh/src/a.test.ts": "export {};\n",
    });
    assert.deepEqual(
      splitGaps(
        root,
        ["packages/fresh"],
        ["packages/fresh/src/a.ts", "packages/fresh/src/a.test.ts"]
      ),
      [{ code: "TEST_NOT_IN_PROJECT", file: "packages/fresh/src/a.test.ts" }]
    );
  }
);

const formatName = `(?:${runnerFormats.join("|")})`;
const handWrittenFormats = [
  // 형식 이름만 적은 문자열(".ts", "mjs").
  new RegExp(`^(?:\\\\?\\.)?${formatName}$`),
  // 한 묶음({…}·(…))에 형식 이름이 둘 이상.
  new RegExp(
    `[{(](?:\\?:)?(?:[^{}()]*[,|])?\\s*(?:\\\\?\\.)?${formatName}\\s*[,|](?:[^{}()]*[,|])?\\s*(?:\\\\?\\.)?${formatName}\\s*[,|})]`
  ),
  // 형식을 줄여 적은 정규식·glob(`[jt]s`, `m?js`, `?(c|m)`, `tsx?`).
  /\[(?:jt|tj|cm|mc)\]|\b[cm]\?[jt]sx?\b|\b[jt]sx\?|\?\(c\|m\)/,
  // 아무 이름에 형식 하나를 붙인 glob·정규식(`*.ts`, `vitest*.config.ts`, `[^/]*\.ts$`, `[\w-]+-x\.mjs`).
  new RegExp(`[*+][^\\s/"'\`]*?\\\\?\\.${formatName}(?![\\w-])`),
];

function codeLiterals(file, text) {
  const literals = [];
  const visit = (node) => {
    if (ts.isRegularExpressionLiteral(node)) literals.push(node.text);
    else if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    )
      literals.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return literals;
}

/** 키는 이름이라 보지 않는다. */
function valueStrings(value) {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(valueStrings);
  if (value && typeof value === "object")
    return Object.values(value).flatMap(valueStrings);
  return [];
}

test("format lists and format globs are built from codeFormats", () => {
  // 형식 목록은 scripts/test-files.mjs의 codeFormats 하나다. 손으로 적은 형식 목록·glob은 형식이 빠진 사본이 되어 확장자만 바꾸면
  // 규칙·검사 밖이 된다. 시험 파일의 표본 이름·입력은 형식 목록이 아니어서 보지 않는다. agent 정의(.opencode)는 머리말(YAML)의 권한 경로를 본다.
  const files = trackedFiles({ root: repository, env: gitEnvironment }).filter(
    (file) =>
      !path.matchesGlob(file, `**/*.{test,spec}.${codeFormats}`) &&
      (/^(?:scripts|\.agents|\.github|\.opencode)\//.test(file) ||
        !file.includes("/") ||
        /(?:^|\/)(?:tsconfig[^/]*\.json|package\.json|(?:vitest|playwright)[^/]*\.config\.[^/]+)$/.test(
          file
        ))
  );
  const found = [];
  for (const file of files) {
    const text = readFileSync(path.join(repository, file), "utf8");
    let literals;
    if (path.matchesGlob(file, `**/*.${codeFormats}`))
      literals = codeLiterals(file, text);
    else if (file.endsWith(".json") || file.endsWith("rc"))
      literals = valueStrings(ts.parseConfigFileTextToJson(file, text).config);
    else if (/\.ya?ml$/.test(file))
      literals = valueStrings(parseDocument(text).toJS());
    else if (file.startsWith(".opencode/") && file.endsWith(".md"))
      // 생성 구간은 codeFormats에서 만든 규칙이다(.agents/scripts/protected-files.ts, 같은지는 worker-permissions.test.ts가 본다).
      literals = valueStrings(
        parseDocument(
          (/^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "").replace(
            / {2}# BEGIN generated check settings\n[\s\S]*? {2}# END generated check settings\n/,
            ""
          )
        ).toJS()
      );
    else continue;
    for (const literal of literals)
      if (handWrittenFormats.some((shape) => shape.test(literal)))
        found.push(`${file}: ${literal}`);
  }
  // 목록 자체(codeFormats)는 찾아야 한다. 못 찾으면 이 검사가 아무것도 보지 않는 것이다.
  assert.deepEqual(found, [`scripts/test-files.mjs: ${codeFormats}`]);
});
