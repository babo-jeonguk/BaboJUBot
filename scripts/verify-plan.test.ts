import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import "@babojubot/process/launcher-setup-node";
import { ownedTest } from "@babojubot/process/owned-test";
import { entryState } from "@babojubot/process/test-support";
import { repositoryFiles } from "./git.ts";
import { gitEnvironment, gitRepository } from "./git-fixture.ts";
import { importedSpecifiers, moduleLoads } from "./module-imports.ts";
import { testSuites } from "./test-suites.ts";
import { codeFormatNames } from "./test-files.mjs";
import {
  ciOnlySuites,
  plan,
  referencesIn,
  repositoryAt,
  type Repository,
} from "./verify-plan.ts";

const lint = (...files: string[]) =>
  `pnpm exec eslint --no-warn-ignored ${files.join(" ")}`;
const typecheck = "pnpm typecheck";
const docs = "pnpm check:docs";
const comments = "pnpm check:comments";
const mockLoads = "pnpm check:mock-loads";
const rules = "pnpm check:rules";
const exitCode = "node scripts/check-test-exit-code.mjs";
const scope =
  "node scripts/run-node-tests.mjs check-rules scripts/lint-scope.test.mjs";
const related = (folder: string, config: string, ...files: string[]) =>
  `pnpm --dir ${folder} exec vitest related --run --config ${config} ${files.join(" ")}`;
const whole = (folder: string, config: string) =>
  `pnpm --dir ${folder} exec vitest run --config ${config}`;
const node = (suite: string, ...files: string[]) =>
  files.length
    ? `node scripts/run-node-tests.mjs ${suite} ${files.join(" ")}`
    : `node scripts/run-node-tests.mjs ${suite}`;

const suiteNames = testSuites.map((suite) => suite.name);
const withoutSuites = (...excluded: string[]) =>
  suiteNames.filter((name) => !excluded.includes(name));

function memoryRepository({
  files = [],
  texts = {},
  exists = files,
  added = [],
  packages = {},
  configInputs = [],
}: {
  files?: readonly string[];
  texts?: Record<string, string>;
  exists?: readonly string[];
  added?: readonly string[];
  packages?: Record<string, string>;
  configInputs?: readonly string[];
} = {}): Repository {
  const byFile = new Map(Object.entries(texts));
  const present = new Set(exists);
  const read = (file: string) => byFile.get(file) ?? "";
  const entries = new Map(Object.entries(packages));
  return {
    files,
    read,
    references: referencesIn(read),
    exists: (file) => present.has(file),
    added: new Set(added),
    packageFile: (specifier) => entries.get(specifier),
    configInputs: new Set(configInputs),
  };
}

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const repositoryPlace = { root: repositoryRoot, env: gitEnvironment };
let cachedRealRepository: Repository | undefined;
const realRepository = () => {
  cachedRealRepository ??= repositoryAt(
    repositoryPlace,
    repositoryFiles(repositoryPlace),
    new Set()
  );
  return cachedRealRepository;
};

test("moduleLoads reads literal and expression-free template URL targets for import.meta.url", () => {
  const text = [
    'export const literal = new URL("./literal.ts", import.meta.url);',
    "export const template = new URL(`./template.ts`, import.meta.url);",
    "export const dynamic = new URL(`./${name}.ts`, import.meta.url);",
    'export const other = new URL("./other.ts", import.meta.url.href);',
    'export const base = new URL("./base.ts", baseUrl);',
    'export const last = new URL("./last.ts", import.meta.url);',
  ].join("\n");
  assert.deepEqual(moduleLoads("scripts/url-targets.ts", text).urls, [
    "./literal.ts",
    "./template.ts",
    "./last.ts",
  ]);
});

test("runs only the document check for document changes", () => {
  assert.deepEqual(
    plan(
      ["README.md", "docs/x.md"],
      memoryRepository({ files: ["README.md", "docs/x.md"] })
    ),
    {
      commands: [docs, comments],
      deferred: { suites: suiteNames, files: [] },
    }
  );
});

test("runs only the document check when nothing changed", () => {
  assert.deepEqual(plan([], memoryRepository()), {
    commands: [docs, comments],
    deferred: { suites: suiteNames, files: [] },
  });
});

test("runs only the document check for a document inside a package", () => {
  const file = "packages/runtime/README.md";
  assert.deepEqual(
    plan([file], memoryRepository({ files: [file], exists: [file] })),
    {
      commands: [docs, comments],
      deferred: { suites: suiteNames, files: [] },
    }
  );
});

test("runs the checks of a changed test file and only its suite's related tests", () => {
  const file = "packages/runtime/src/x.test.ts";
  assert.deepEqual(
    plan([file], memoryRepository({ files: [file], exists: [file] })),
    {
      commands: [
        lint(file),
        typecheck,
        docs,
        comments,
        mockLoads,
        related("packages/runtime", "vitest.config.ts", "src/x.test.ts"),
      ],
      deferred: { suites: suiteNames, files: [] },
    }
  );
});

test("runs the checks of a changed product file and related tests of both runtime suites", () => {
  const file = "packages/runtime/src/providers/codex.ts";
  assert.deepEqual(
    plan([file], memoryRepository({ files: [file], exists: [file] })),
    {
      commands: [
        lint(file),
        typecheck,
        docs,
        comments,
        mockLoads,
        rules,
        related(
          "packages/runtime",
          "vitest.config.ts",
          "src/providers/codex.ts"
        ),
        related(
          "packages/runtime",
          "vitest.alone.config.ts",
          "src/providers/codex.ts"
        ),
      ],
      deferred: {
        suites: withoutSuites("check-rules"),
        files: [],
      },
    }
  );
});

test("selects related server and chaos tests for the real server entry point", () => {
  const file = "apps/server/src/main.ts";
  assert.deepEqual(plan([file], realRepository()), {
    commands: [
      lint(file),
      typecheck,
      docs,
      comments,
      mockLoads,
      rules,
      related(
        "apps/server",
        "vitest.config.ts",
        "src/main.ts",
        "test/main.test.ts"
      ),
      related(
        "apps/server",
        "vitest.chaos.config.ts",
        "src/main.ts",
        "test/main.test.ts"
      ),
    ],
    deferred: {
      suites: withoutSuites("check-rules"),
      files: [],
    },
  });
});

test("runs a deleted product file's whole suite and keeps its checks", () => {
  const file = "packages/core/src/gone.ts";
  assert.deepEqual(plan([file], memoryRepository()), {
    commands: [
      typecheck,
      docs,
      comments,
      mockLoads,
      rules,
      whole("packages/core", "vitest.config.ts"),
    ],
    deferred: {
      suites: withoutSuites("core", "check-rules"),
      files: [],
    },
  });
});

test("runs the lint scope test and no other suite command for a deleted test file", () => {
  const file = "packages/core/src/gone.test.ts";
  assert.deepEqual(plan([file], memoryRepository()), {
    commands: [typecheck, docs, comments, mockLoads, scope],
    deferred: { suites: suiteNames, files: [] },
  });
});

test("runs related tests and the lint scope test for a renamed test file", () => {
  const old = "packages/core/src/old.test.ts";
  const now = "packages/core/src/new.test.ts";
  assert.deepEqual(
    plan(
      [old, now],
      memoryRepository({
        files: [now],
        exists: [now],
        added: [now],
        texts: { [now]: "" },
      })
    ),
    {
      commands: [
        lint(now),
        typecheck,
        docs,
        comments,
        mockLoads,
        related("packages/core", "vitest.config.ts", "src/new.test.ts"),
        scope,
      ],
      deferred: { suites: suiteNames, files: [] },
    }
  );
});

test("runs the whole suite for a renamed product file", () => {
  const old = "packages/core/src/old.ts";
  const now = "packages/core/src/new.ts";
  assert.deepEqual(
    plan(
      [old, now],
      memoryRepository({ files: [now], exists: [now], texts: { [now]: "" } })
    ),
    {
      commands: [
        lint(now),
        typecheck,
        docs,
        comments,
        mockLoads,
        rules,
        whole("packages/core", "vitest.config.ts"),
      ],
      deferred: {
        suites: withoutSuites("core", "check-rules"),
        files: [],
      },
    }
  );
});

test("runs the whole db suite for a migration without code-only checks", () => {
  const file = "packages/db/migrations/0099_x.sql";
  assert.deepEqual(
    plan([file], memoryRepository({ files: [file], exists: [file] })),
    {
      commands: [
        typecheck,
        docs,
        comments,
        whole("packages/db", "vitest.config.ts"),
      ],
      deferred: { suites: withoutSuites("db"), files: [] },
    }
  );
});

test("runs both runtime suites whole for a JSON change", () => {
  const file = "packages/runtime/src/providers/data.json";
  assert.deepEqual(
    plan([file], memoryRepository({ files: [file], exists: [file] })),
    {
      commands: [
        typecheck,
        docs,
        comments,
        whole("packages/runtime", "vitest.config.ts"),
        whole("packages/runtime", "vitest.alone.config.ts"),
      ],
      deferred: {
        suites: withoutSuites("runtime", "runtime-alone"),
        files: [],
      },
    }
  );
});

test("runs both process suites whole for a package-root runner config", () => {
  const file = "packages/process/vitest.alone.config.ts";
  assert.deepEqual(
    plan([file], memoryRepository({ files: [file], exists: [file] })),
    {
      commands: [
        lint(file),
        typecheck,
        docs,
        comments,
        mockLoads,
        whole("packages/process", "vitest.config.ts"),
        whole("packages/process", "vitest.alone.config.ts"),
        scope,
      ],
      deferred: {
        suites: withoutSuites("process", "process-alone"),
        files: [],
      },
    }
  );
});

test("runs the lint scope test for an added test file, not for an edited one", () => {
  const file = "packages/core/src/a.test.ts";
  const planned = (added: readonly string[]) =>
    plan([file], memoryRepository({ files: [file], added })).commands;
  const edited = planned([]);
  assert.ok(edited.includes(lint(file)));
  assert.ok(!edited.includes(scope));
  assert.deepEqual(planned([file]), [...edited, scope]);
});

test("runs the lint scope test once with the rule test that changed", () => {
  const ruleTest = "scripts/eslint-imports.test.mjs";
  const added = "packages/core/src/new.test.ts";
  const { commands } = plan(
    [ruleTest, added],
    memoryRepository({ files: [ruleTest, added], added: [added] })
  );
  assert.deepEqual(
    commands.filter((command) => command.includes("check-rules")),
    [node("check-rules", ruleTest, "scripts/lint-scope.test.mjs")]
  );
});

test("runs every rule test when test code that one of them loads through a package changed", () => {
  const ruleTest = "scripts/lint-access-shapes.test.mjs";
  const entry = "packages/process/src/owned-test.ts";
  const helper = "packages/process/src/test-cleanup.ts";
  const unrelated = "packages/process/src/other-support.ts";
  const repository = memoryRepository({
    files: [ruleTest, entry, helper, unrelated],
    packages: { "@babojubot/process/owned-test": entry },
    texts: {
      [ruleTest]: 'import "@babojubot/process/owned-test";\n',
      [entry]: 'import "./test-cleanup.ts";\n',
    },
  });
  for (const file of [entry, helper]) {
    const result = plan([file], repository);
    assert.deepEqual(
      result.commands.filter((command) => command.includes("rules")),
      [rules],
      file
    );
    assert.deepEqual(
      result.deferred.suites.includes("check-rules"),
      false,
      file
    );
  }
  assert.deepEqual(
    plan([unrelated], repository).commands.filter((command) =>
      command.includes("rules")
    ),
    []
  );
});

ownedTest(
  "follows workspace packages past a broken package.json that is no workspace",
  "process",
  async (owner) => {
    const root = fs.realpathSync(
      await owner.within(owner.make("verify-plan-"), "SCRIPT_TEST_FOLDER")
    );
    const { place } = gitRepository(root);
    const ruleTest = "scripts/lint-access-shapes.test.mjs";
    const helper = "packages/a/src/sample-support.ts";
    for (const [file, text] of Object.entries({
      [ruleTest]: 'import "@sample/a/support";\n',
      [helper]: "export const a = 1;\n",
      "packages/a/package.json": JSON.stringify({
        name: "@sample/a",
        exports: { "./support": "./src/sample-support.ts" },
      }),
      "docs/examples/broken/package.json": "{ broken\n",
    })) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    const repository = repositoryAt(place, repositoryFiles(place), new Set());
    assert.ok(repository.files.includes("docs/examples/broken/package.json"));
    assert.ok(plan([helper], repository).commands.includes(rules));
  }
);

test("a package a script test loads selects that test only for check-rules", () => {
  const testFile = "scripts/ci-changes.test.mjs";
  const entry = "packages/contracts/src/testing.ts";
  const repository = memoryRepository({
    files: [testFile, entry],
    packages: { "@babojubot/contracts/testing": entry },
    texts: { [testFile]: 'import "@babojubot/contracts/testing";\n' },
  });
  assert.ok(
    plan([testFile], repository).commands.includes(
      node("check-scripts", testFile)
    )
  );
  assert.ok(
    !plan([entry], repository).commands.some((command) =>
      command.includes("run-node-tests")
    )
  );
});

for (const file of [
  "packages/process/src/test-cleanup.ts",
  "packages/process/src/test-folders.ts",
])
  test(`the rule tests load or read ${file}, so its change runs them all`, () => {
    assert.ok(plan([file], realRepository()).commands.includes(rules));
  });

test("runs the whole core suite and rules for a package manifest", () => {
  const file = "packages/core/package.json";
  assert.deepEqual(
    plan([file], memoryRepository({ files: [file], exists: [file] })),
    {
      commands: [
        typecheck,
        docs,
        comments,
        rules,
        whole("packages/core", "vitest.config.ts"),
      ],
      deferred: {
        suites: withoutSuites("core", "check-rules"),
        files: [],
      },
    }
  );
});

const sharedSettings = [
  "eslint.config.js",
  "tsconfig.base.json",
  "scripts/tsconfig.json",
  ".agents/tsconfig.json",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "scripts/test-suites.ts",
  "vitest.reports.ts",
  "scripts/test-files.mjs",
  "scripts/eslint-test-rules.mjs",
  "scripts/eslint-product-rules.mjs",
  "scripts/eslint-imports.mjs",
  "scripts/package-exports.ts",
  "scripts/comment-judgment.ts",
  "patches/some-package.patch",
];
const sharedPlan = {
  commands: ["pnpm lint --concurrency 3", "pnpm typecheck", "pnpm check"],
  deferred: {
    suites: withoutSuites("check-rules", "check-agents", "check-scripts"),
    files: [],
  },
};

for (const file of sharedSettings)
  test(`checks everything when shared setting ${file} changed`, () => {
    assert.deepEqual(
      plan(
        [file, "packages/core/src/a.test.ts"],
        memoryRepository({
          files: ["packages/core/src/a.test.ts"],
          exists: ["packages/core/src/a.test.ts"],
        })
      ),
      sharedPlan
    );
  });

function lintSettingModules() {
  const found = new Set<string>();
  const pending = ["eslint.config.js"];
  for (let file = pending.pop(); file; file = pending.pop())
    for (const specifier of importedSpecifiers(
      file,
      fs.readFileSync(path.join(repositoryRoot, file), "utf8")
    )) {
      if (!specifier.startsWith(".")) continue;
      const module = path.posix.join(path.posix.dirname(file), specifier);
      assert.equal(
        entryState(path.join(repositoryRoot, module)),
        "present",
        module
      );
      if (found.has(module)) continue;
      found.add(module);
      pending.push(module);
    }
  return [...found].sort();
}

test("checks everything when a module the lint settings load changed", () => {
  const modules = lintSettingModules();
  assert.ok(
    modules.includes("scripts/eslint-product-rules.mjs"),
    modules.join()
  );
  for (const file of modules)
    assert.deepEqual(
      plan(
        [file, "packages/core/src/a.test.ts"],
        memoryRepository({
          files: ["packages/core/src/a.test.ts"],
          exists: ["packages/core/src/a.test.ts"],
        })
      ),
      sharedPlan,
      file
    );
});

test("runs mock-loads for code files including deleted ones, not for JSON or documents", () => {
  const present = (file: string) =>
    memoryRepository({ files: [file], exists: [file] });
  const gone = () => memoryRepository();
  assert.ok(
    plan(["scripts/x.ts"], present("scripts/x.ts")).commands.includes(mockLoads)
  );
  assert.ok(plan(["scripts/x.ts"], gone()).commands.includes(mockLoads));
  assert.ok(
    !plan(["scripts/x.json"], present("scripts/x.json")).commands.includes(
      mockLoads
    )
  );
  assert.ok(
    !plan(["docs/x.md"], present("docs/x.md")).commands.includes(mockLoads)
  );
});

test("selects a node test whose URL target changed", () => {
  const testFile = "scripts/ci-changes.test.mjs";
  const source = "scripts/ci-changes.mjs";
  const repository = memoryRepository({
    files: [testFile, source],
    texts: {
      [testFile]:
        'export const target = new URL("./ci-changes.mjs", import.meta.url);\n',
    },
  });
  assert.deepEqual(plan([source], repository), {
    commands: [
      lint(source),
      typecheck,
      docs,
      comments,
      mockLoads,
      rules,
      node("check-scripts", testFile),
    ],
    deferred: {
      suites: withoutSuites("check-rules"),
      files: [],
    },
  });
});

test("follows imports and URL targets through code files to a changed module", () => {
  const testFile = "scripts/ci-changes.test.mjs";
  const a = "scripts/a.ts";
  const b = "scripts/b.ts";
  const c = "scripts/c.ts";
  const repository = memoryRepository({
    files: [testFile, a, b, c],
    texts: {
      [testFile]: 'import "./a.ts";\n',
      [a]: 'export const b = new URL("./b.ts", import.meta.url);\n',
      [b]: 'import "./c.ts";\n',
      [c]: "export const c = 1;\n",
    },
  });
  assert.deepEqual(plan([c], repository), {
    commands: [
      lint(c),
      typecheck,
      docs,
      comments,
      mockLoads,
      rules,
      node("check-scripts", testFile),
    ],
    deferred: {
      suites: withoutSuites("check-rules"),
      files: [],
    },
  });
});

test("selects a node test when the test file itself changed", () => {
  const file = "scripts/ci-changes.test.mjs";
  const repository = memoryRepository({
    files: [file],
    texts: { [file]: "export {};\n" },
  });
  assert.deepEqual(plan([file], repository), {
    commands: [
      lint(file),
      typecheck,
      docs,
      comments,
      mockLoads,
      node("check-scripts", file),
    ],
    deferred: { suites: suiteNames, files: [] },
  });
});

test("defers a changed code file that no local test selects", () => {
  const file = "scripts/lonely.ts";
  const repository = memoryRepository({ files: [file], exists: [file] });
  assert.deepEqual(plan([file], repository), {
    commands: [lint(file), typecheck, docs, comments, mockLoads, rules],
    deferred: {
      suites: withoutSuites("check-rules"),
      files: [file],
    },
  });
});

test("plans over one repository parse each file once", () => {
  const testFile = "scripts/ci-changes.test.mjs";
  const helper = "scripts/helper.ts";
  const files = [testFile, helper];
  const read: string[] = [];
  const texts = memoryRepository({
    texts: { [testFile]: 'import "./helper.ts";\n' },
  });
  const repository = {
    ...memoryRepository({ files }),
    references: referencesIn((file) => {
      read.push(file);
      return texts.read(file);
    }),
  };
  const [first, second] = files.map((file) => plan([file], repository));
  for (const planned of [first, second])
    assert.ok(planned?.commands.includes(node("check-scripts", testFile)));
  assert.deepEqual(read.filter((file) => files.includes(file)).sort(), files);
});

test("a URL to a folder is not an edge for node tests", () => {
  const testFile = "scripts/ci-changes.test.mjs";
  const other = "scripts/other.ts";
  const repository = memoryRepository({
    files: [testFile, other],
    texts: {
      [testFile]: 'export const folder = new URL("..", import.meta.url);\n',
    },
  });
  assert.deepEqual(plan([other], repository), {
    commands: [lint(other), typecheck, docs, comments, mockLoads, rules],
    deferred: {
      suites: withoutSuites("check-rules"),
      files: [other],
    },
  });
});

test("the CI workflow URL selects the check-scripts tests that read it", () => {
  const file = ".github/workflows/scaffold.yml";
  assert.deepEqual(plan([file], realRepository()), {
    commands: [
      docs,
      comments,
      node(
        "check-scripts",
        "scripts/ci-test-gate.test.mjs",
        "scripts/ci-downloads.test.mjs",
        "scripts/javascript-files.test.ts"
      ),
    ],
    deferred: { suites: suiteNames, files: [] },
  });
});

test("the worker agent document URL selects its check-agents tests", () => {
  const file = ".opencode/agents/dev-worker.md";
  assert.deepEqual(plan([file], realRepository()), {
    commands: [
      docs,
      comments,
      node(
        "check-agents",
        ".agents/scripts/check-worker-change.test.ts",
        ".agents/scripts/worker-permissions.test.ts"
      ),
    ],
    deferred: { suites: suiteNames, files: [] },
  });
});

test("boot-check URL edge selects the boot-check test for the boot-check script", () => {
  const result = plan(["scripts/boot-check.mjs"], realRepository());
  assert.ok(
    result.commands.includes(node("boot-check", "scripts/boot-check.test.mjs")),
    result.commands.join("\n")
  );
});

for (const suite of testSuites) {
  if (suite.runner !== "node" || ciOnlySuites.has(suite.name)) continue;
  for (const file of suite.files)
    test(`${file} runs ${suite.name} when changed`, () => {
      const result = plan([file], realRepository());
      assert.ok(
        result.commands.includes(node(suite.name, file)),
        `${file} does not run ${suite.name}`
      );
      assert.ok(
        !result.commands.includes(node(suite.name)),
        `${file} runs all of ${suite.name}`
      );
      if (suite.name === "check-rules")
        assert.ok(
          !result.commands.includes(rules),
          `${file} runs check:rules whole`
        );
    });
}

test("runs check-test-exit-code when its script or fixtures changed", () => {
  for (const file of [
    "scripts/check-test-exit-code.mjs",
    "scripts/fixtures/test-exit-code/x.mjs",
  ]) {
    const repository = memoryRepository({ files: [file], exists: [file] });
    assert.deepEqual(
      plan([file], repository),
      {
        commands: [
          lint(file),
          typecheck,
          docs,
          comments,
          mockLoads,
          rules,
          exitCode,
        ],
        deferred: {
          suites: withoutSuites("check-rules"),
          files: [],
        },
      },
      file
    );
  }
});

test("quotes paths with spaces and quotes in lint and related commands", () => {
  const file = "packages/core/src/a b'c.ts";
  const repository = memoryRepository({ files: [file], exists: [file] });
  assert.deepEqual(plan([file], repository), {
    commands: [
      lint("'packages/core/src/a b'\\''c.ts'"),
      typecheck,
      docs,
      comments,
      mockLoads,
      rules,
      related("packages/core", "vitest.config.ts", "'src/a b'\\''c.ts'"),
    ],
    deferred: {
      suites: withoutSuites("check-rules"),
      files: [],
    },
  });
});

test("ciOnlySuites names only suites defined in testSuites", () => {
  const names = testSuites.map((suite) => suite.name);
  for (const name of ciOnlySuites) assert.ok(names.includes(name), name);
  assert.deepEqual([...ciOnlySuites].sort(), [
    "ci-gate",
    "db-sudden-end",
    "server-files",
    "server-opencode",
    "server-stop",
    "worker-runner",
  ]);
});

test("lints each file once, in path order, and follows every code format", () => {
  const files = [
    "packages/core/src/b.ts",
    "packages/core/src/a.ts",
    "packages/core/src/b.ts",
  ];
  const repository = memoryRepository({
    files: ["packages/core/src/a.ts", "packages/core/src/b.ts"],
    exists: ["packages/core/src/a.ts", "packages/core/src/b.ts"],
  });
  assert.deepEqual(plan(files, repository), {
    commands: [
      lint("packages/core/src/a.ts", "packages/core/src/b.ts"),
      typecheck,
      docs,
      comments,
      mockLoads,
      rules,
      related("packages/core", "vitest.config.ts", "src/a.ts", "src/b.ts"),
    ],
    deferred: {
      suites: withoutSuites("check-rules"),
      files: [],
    },
  });
  for (const format of codeFormatNames) {
    const file = `packages/core/src/a.${format}`;
    const formatRepository = memoryRepository({
      files: [file],
      exists: [file],
    });
    assert.equal(plan([file], formatRepository).commands[0], lint(file), file);
  }
});

test("typechecks and runs rules when a config the JS check reads changed, whatever its name", () => {
  assert.deepEqual(
    plan(
      ["alternate-tsconfig.json"],
      memoryRepository({
        files: ["alternate-tsconfig.json"],
        exists: ["alternate-tsconfig.json"],
      })
    ),
    {
      commands: [typecheck, docs, comments, rules],
      deferred: {
        suites: withoutSuites("check-rules"),
        files: ["alternate-tsconfig.json"],
      },
    }
  );
  const config = "config/strict.json";
  assert.deepEqual(
    plan(
      [config],
      memoryRepository({
        files: [config],
        exists: [config],
        configInputs: ["tsconfig.json", "config/strict.json"],
      })
    ),
    {
      commands: [typecheck, docs, comments],
      deferred: { suites: suiteNames, files: [config] },
    }
  );
  const packageConfig = "packages/core/tsconfig.js.json";
  assert.deepEqual(
    plan(
      [packageConfig],
      memoryRepository({
        files: [packageConfig],
        exists: [packageConfig],
      })
    ),
    {
      commands: [
        typecheck,
        docs,
        comments,
        rules,
        whole("packages/core", "vitest.config.ts"),
      ],
      deferred: {
        suites: withoutSuites("core", "check-rules"),
        files: [],
      },
    }
  );
  const fixtureConfig = "scripts/fixtures/test-exit-code/tsconfig.json";
  assert.deepEqual(
    plan(
      [fixtureConfig],
      memoryRepository({
        files: [fixtureConfig],
        exists: [fixtureConfig],
      })
    ),
    {
      commands: [typecheck, docs, comments, rules, exitCode],
      deferred: {
        suites: withoutSuites("check-rules"),
        files: [],
      },
    }
  );
});

test("does not lint a changed file ESLint does not read", () => {
  const file = "packages/core/src/data.json";
  assert.deepEqual(
    plan([file], memoryRepository({ files: [file], exists: [file] })),
    {
      commands: [
        typecheck,
        docs,
        comments,
        whole("packages/core", "vitest.config.ts"),
      ],
      deferred: { suites: withoutSuites("core"), files: [] },
    }
  );
});
