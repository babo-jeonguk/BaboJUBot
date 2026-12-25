// The code worker may not edit tests (docs/agents/worker.md). Its permission file is not code, so it cannot import the
// test scope (scripts/test-files.mjs); this test keeps the denied files in line with it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { ownedTest } from "@babojubot/process/owned-test";
import { stageTierMs } from "@babojubot/process/test-support";
import { fileURLToPath } from "node:url";
import { isTestFile, testFiles } from "../../scripts/test-files.mjs";
import {
  moduleLoads,
  ModuleUnread,
  UnfollowableLoad,
  unfollowableText,
  type Unfollowable,
} from "../../scripts/module-imports.ts";
import { editRules, isProtected } from "./worker-permissions.ts";
import {
  SettingImportUnresolved,
  openCodeSettingBlock,
  protectedReason,
  protectedReasonText,
  repositorySettingModules,
  settingModules,
  unresolvedText,
  type ProtectedReason,
  type UnresolvedDetail,
} from "./protected-files.ts";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const rules = editRules(
  readFileSync(
    new URL("../../.opencode/agents/dev-worker.md", import.meta.url),
    "utf8"
  )
);
if (!rules) throw new Error("dev-worker.md has no frontmatter");
const tracked = execFileSync("git", ["ls-files", "-z"], {
  timeout: stageTierMs.step,
  killSignal: "SIGKILL",
  cwd: root,
  encoding: "utf8",
})
  .split("\0")
  .filter(Boolean);

function unresolvedFailureOf(load: () => unknown) {
  try {
    load();
  } catch (error) {
    if (error instanceof SettingImportUnresolved)
      return {
        from: error.from,
        specifier: error.specifier,
        detail: error.detail,
      };
    throw error;
  }
  return assert.fail("the setting import did not fail");
}

function unfollowableFailureOf(load: () => unknown) {
  try {
    load();
  } catch (error) {
    if (error instanceof UnfollowableLoad)
      return { file: error.file, detail: error.detail };
    throw error;
  }
  return assert.fail("the setting load was followed");
}

function expand(pattern: string): string[] {
  const group = /\{([^{}]*)\}/.exec(pattern);
  if (!group) return [pattern];
  return pattern
    .slice(group.index + 1, group.index + group[0].length - 1)
    .split(",")
    .flatMap((choice) =>
      expand(
        pattern.slice(0, group.index) +
          choice +
          pattern.slice(group.index + group[0].length)
      )
    );
}

function samples(pattern: string) {
  return expand(pattern).map((shape) =>
    shape
      .replace(/^\*\*\//, "packages/core/src/")
      .replace(/\/\*\*$/, "/sample/sample.ts")
      .replaceAll("**", "sample/sample")
      .replaceAll("*", "sample")
  );
}

test("the samples come from the test scope", () => {
  const all = testFiles.flatMap(samples);
  assert.ok(all.length > testFiles.length);
  assert.deepEqual(
    all.filter((file) => !isTestFile(file)),
    []
  );
});

test("the code worker may not edit any test file", () => {
  const files = [...testFiles.flatMap(samples), ...tracked.filter(isTestFile)];
  assert.deepEqual(
    files.filter((file) => !isProtected(rules, file)),
    []
  );
});

test("the code worker may edit product code", () => {
  const product = tracked.filter(
    (file) => /^(?:apps|packages)\/[^/]+\/src\//.test(file) && !isTestFile(file)
  );
  assert.ok(product.length > 0);
  assert.deepEqual(
    product.filter((file) => isProtected(rules, file)),
    []
  );
});

test("the code worker may edit a product file named like a test helper or placed like a test folder", () => {
  const sources = execFileSync("git", ["ls-files", "-z"], {
    timeout: stageTierMs.step,
    killSignal: "SIGKILL",
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean)
    .map((file) => /^(?:apps|packages)\/[^/]+\/src\//.exec(file)?.[0])
    .filter((folder, index, all) => folder && all.indexOf(folder) === index);
  assert.ok(sources.length > 1);
  const twins = testFiles.flatMap(samples).flatMap((file) => {
    const name = path.posix.basename(file);
    const tail = file.replace(/^(?:apps|packages)\/[^/]+\/(?:src\/)?/, "");
    return sources.flatMap((src) => [
      `${src}${name}`,
      `${src}sample/${name}`,
      `${src}${tail}`,
    ]);
  });
  // A folder whose name starts with a helper's name (`runtime-contract.schema/index.ts`) holds product code, but OpenCode's
  // `*` crosses `/`, so a helper rule such as `runtime-contract.*` also reaches into that folder.
  const helperFolders = testFiles.flatMap(samples).map((file) => {
    const stem = path.posix.basename(file).split(".")[0] ?? "";
    return `${path.posix.dirname(file)}/${stem}.schema/index.ts`;
  });
  const product = [...new Set([...twins, ...helperFolders])].filter(
    (file) => !isTestFile(file)
  );
  // Reopening sub folders must not reopen what the later rules deny there.
  for (const file of [
    "packages/process/src/sample/.env",
    "packages/runtime/src/providers/sample/package.json",
    "packages/runtime/src/providers/sample/sample.test.ts",
  ])
    assert.ok(isProtected(rules, file), file);
  assert.ok(product.length > 0);
  assert.deepEqual(
    product.filter((file) => isProtected(rules, file)),
    []
  );
});

// OpenCode의 `*`는 `/`도 넘는다(설치된 OpenCode의 판정: `*` → `.*`).
// 설정 파일 이름 패턴이 폴더 경계를 넘으면 이름에 그 글자가 든 폴더 안의 제품 파일까지 막으므로, 설정 파일은 파일 이름으로 판정해야 한다.
test("the code worker may edit product code in folders whose names hold a check setting's words", () => {
  const product = [
    "packages/core/src/vitest-tools/config.ts",
    "packages/core/src/vitest.helpers/run.ts",
    "packages/core/src/playwright-steps/config.ts",
    "packages/core/src/eslint.config.d/rules.ts",
    "packages/core/src/vite.config.parts/alias.ts",
    "packages/core/src/tsconfig-tools/data.json",
    "packages/core/src/prettierrc-rules/data.json",
    "packages/core/src/mypackage.json",
    "packages/core/src/release.github/notes.ts",
    "packages/core/src/agents.agents/list.ts",
  ];
  assert.deepEqual(
    product.filter((file) => isProtected(rules, file)),
    []
  );
  // 같은 이름의 실제 설정 파일은 어느 폴더에 있든 막힌다. 위에서 다시 연 폴더 안에 있어도 그렇다.
  const settings = [
    "packages/core/src/vitest.d/eslint.config.js",
    "packages/core/src/eslint.config.d/vitest.config.ts",
    "packages/core/src/tsconfig-tools/tsconfig.json",
    "packages/core/src/playwright.parts/vitest.alone.config.ts",
    "packages/core/src/vitest.helpers/package.json",
    "eslint.config.js",
    "apps/web/playwright.config.ts",
    "apps/web/vite.config.ts",
    "packages/core/vitest.config.ts",
    "packages/process/vitest.alone.config.ts",
    "packages/core/tsconfig.test.json",
    "alternate-tsconfig.json",
    "packages/core/package.json",
    "package.json",
    "pnpm-lock.yaml",
    ".prettierrc.json",
    "apps/web/.prettierrc",
    ".github/workflows/scaffold.yml",
    ".agents/scripts/run-worker.ts",
    "packages/core/src/sample.test.ts",
  ];
  assert.deepEqual(
    settings.filter((file) => !isProtected(rules, file)),
    []
  );
});

test("the check settings block of the permissions is the one generated from the definition", () => {
  const definition = readFileSync(
    new URL("../../.opencode/agents/dev-worker.md", import.meta.url),
    "utf8"
  );
  const block =
    /# BEGIN generated check settings\n([\s\S]*?) {2}# END generated check settings\n/.exec(
      definition
    )?.[1];
  assert.equal(
    block,
    openCodeSettingBlock(),
    "regenerate it with node .agents/scripts/protected-files.ts"
  );
});

test("the permissions deny every file the definition protects, and deny more only below doubly reopened folders", () => {
  const crafted = [
    "packages/core/src/vitest.d/eslint.config.js",
    "packages/core/src/eslint.config.d/rules.ts",
    "packages/core/src/tsconfig-tools/tsconfig.json",
    "packages/core/src/tsconfig-tools/data.json",
    "packages/core/src/playwright.parts/vitest.alone.config.ts",
    "packages/core/src/vitest.helpers/package.json",
    "packages/core/src/vitest.helpers/run.ts",
    "packages/core/src/.prettierrc.d/rules.ts",
    "packages/core/src/scripts-like/run.ts",
    "packages/core/src/.env.example",
    "packages/core/src/any-support.parts/index.ts",
    "packages/core/src/any-support.parts/nested-support.ts",
    "packages/core/src/vitest.a/b/vitest.c/d.config.ts",
  ];
  const all = [
    ...new Set([...tracked, ...testFiles.flatMap(samples), ...crafted]),
  ];
  assert.deepEqual(
    all.filter((file) => protectedReason(file) && !isProtected(rules, file)),
    []
  );
  assert.deepEqual(
    all.filter((file) => !protectedReason(file) && isProtected(rules, file)),
    ["packages/core/src/vitest.a/b/vitest.c/d.config.ts"]
  );
});

test("protects the repository modules the check settings import, in the permissions and the after-check", () => {
  for (const file of ["vitest.reports.ts", "scripts/test-suites.ts"]) {
    assert.ok(
      isProtected(rules, file),
      `${file} is editable in the permissions`
    );
    assert.ok(protectedReason(file), `${file} has no protection reason`);
  }
});

test("every repository module a check setting imports is denied and protected, and there are some", () => {
  const modules = [...repositorySettingModules().keys()];
  assert.ok(modules.includes("vitest.reports.ts"), modules.join(", "));
  assert.deepEqual(
    modules.filter(
      (file) => !isProtected(rules, file) || !protectedReason(file)
    ),
    []
  );
  // 닫힘은 제품 코드에서 멈춘다: 설정이 시험 도움을 거쳐 가져오는 제품 코드는 시험 대상이고 worker가 고친다.
  for (const file of [
    "packages/contracts/src/failure.ts",
    "packages/process/src/remove-folder.ts",
  ]) {
    assert.ok(!modules.includes(file), file);
    assert.equal(protectedReason(file), undefined, file);
    assert.ok(!isProtected(rules, file), file);
  }
});

ownedTest(
  "fails on a repository import of a check setting it cannot resolve or follow, naming the specifier and the importing file",
  "quick",
  async (owner) => {
    const sample = async (files: Record<string, string>) => {
      const root = await owner.within(
        owner.make("protected-files-"),
        "SCRIPT_TEST_FOLDER"
      );
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
        writeFileSync(path.join(root, file), text);
      }
      return () => settingModules(root, Object.keys(files));
    };
    assert.deepEqual(
      unresolvedFailureOf(
        await sample({
          "vitest.config.ts":
            'import { a } from "./shared.js";\nimport "vitest/config";\nvoid a;\n',
          "shared.ts": "export const a = 1;\n",
        })
      ),
      {
        from: "vitest.config.ts",
        specifier: "./shared.js",
        detail: { code: "NOT_A_REPOSITORY_FILE" },
      }
    );
    assert.deepEqual(
      unresolvedFailureOf(
        await sample({
          "packages/kit/package.json": JSON.stringify({
            name: "@babojubot/kit",
            exports: { "./hidden": null },
          }),
          "eslint.config.js": 'import "@babojubot/kit/hidden";\n',
        })
      ),
      {
        from: "eslint.config.js",
        specifier: "@babojubot/kit/hidden",
        detail: {
          code: "NODE_REFUSED",
          refused: "ERR_PACKAGE_PATH_NOT_EXPORTED",
        },
      }
    );
    const unfollowableCases: [string, string, Unfollowable][] = [
      [
        "vitest.config.ts",
        'const name = "./shared.ts";\nawait import(name);\n',
        { code: "DYNAMIC_IMPORT_NAME" },
      ],
      [
        "eslint.config.js",
        'import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("./shared.ts");\n',
        {
          code: "MODULE_LOADER_IMPORT",
          source: "node:module",
          imported: "createRequire",
        },
      ],
      [
        "eslint.config.js",
        'process.getBuiltinModule("module").createRequire(import.meta.url)("./shared.ts");\n',
        { code: "BUILTIN_MODULE_LOADER", source: "module" },
      ],
      [
        "eslint.config.cjs",
        'require("./shared.ts");\n',
        { code: "REQUIRE_CALL" },
      ],
    ];
    for (const [setting, text, detail] of unfollowableCases)
      assert.deepEqual(
        unfollowableFailureOf(
          await sample({
            [setting]: text,
            "shared.ts": "export const a = 1;\n",
          })
        ),
        { file: setting, detail },
        text
      );
    const viaModule: Unfollowable = {
      code: "BUILTIN_MODULE_LOADER",
      source: "module",
    };
    for (const text of [
      'import { getBuiltinModule } from "node:process";\ngetBuiltinModule("module").createRequire(import.meta.url)("./shared.ts");\n',
      'import { getBuiltinModule as load } from "node:process";\nload("module").createRequire(import.meta.url)("./shared.ts");\n',
      'const { getBuiltinModule } = process;\ngetBuiltinModule("module").createRequire(import.meta.url)("./shared.ts");\n',
      'globalThis.process.getBuiltinModule("module").createRequire(import.meta.url)("./shared.ts");\n',
    ])
      assert.deepEqual(
        unfollowableFailureOf(
          await sample({
            "eslint.config.js": text,
            "shared.ts": "export const a = 1;\n",
          })
        ),
        { file: "eslint.config.js", detail: viaModule },
        text
      );
    assert.deepEqual(
      unfollowableFailureOf(
        await sample({
          "eslint.config.js":
            'const loaders = [process.getBuiltinModule];\nloaders[0]("module").createRequire(import.meta.url)("./shared.ts");\n',
          "shared.ts": "export const a = 1;\n",
        })
      ),
      {
        file: "eslint.config.js",
        detail: {
          code: "LOADER_AS_VALUE",
          expression: "process.getBuiltinModule",
        },
      }
    );
    assert.deepEqual(
      [
        ...(
          await sample({
            "vitest.config.ts":
              'import data from "./suites.json" with { type: "json" };\nvoid data;\n',
            "suites.json": "{}\n",
          })
        )().keys(),
      ],
      ["suites.json"]
    );
    assert.deepEqual(
      [
        ...(
          await sample({
            "vitest.config.ts":
              'import "vitest/config";\nimport "node:path";\n',
          })
        )().keys(),
      ],
      []
    );
  }
);

test("keeps the parser message of a file it cannot read", () => {
  assert.throws(
    () => moduleLoads("broken.ts", "const = ;\n"),
    (error) => {
      assert.ok(error instanceof ModuleUnread);
      assert.deepEqual(
        { name: error.name, code: error.code, file: error.file },
        { name: "ModuleUnread", code: "MODULE_UNREAD", file: "broken.ts" }
      );
      assert.equal(error.cause.fatal, true);
      assert.equal(error.cause.ruleId, null);
      return true;
    }
  );
});

const protectedReasonValue = "scripts";
const protectedReasonLines: {
  [C in ProtectedReason["code"]]: {
    reason: Extract<ProtectedReason, { code: C }>;
    text: string;
  };
} = {
  TEST_FILE: { reason: { code: "TEST_FILE" }, text: "test file" },
  SECRET: { reason: { code: "SECRET" }, text: "secret" },
  INSIDE: {
    reason: { code: "INSIDE", folder: protectedReasonValue },
    text: `inside ${protectedReasonValue}/`,
  },
  CHECK_SETTING: {
    reason: { code: "CHECK_SETTING" },
    text: "check setting",
  },
  IMPORTED_BY_SETTING: {
    reason: { code: "IMPORTED_BY_SETTING", setting: protectedReasonValue },
    text: `imported by the check setting ${protectedReasonValue}`,
  },
  DOCUMENT: { reason: { code: "DOCUMENT" }, text: "document" },
};

const unresolvedLines: {
  [C in UnresolvedDetail["code"]]: {
    detail: Extract<UnresolvedDetail, { code: C }>;
    text: string;
  };
} = {
  NOT_A_REPOSITORY_FILE: {
    detail: { code: "NOT_A_REPOSITORY_FILE" },
    text: "does not resolve to a repository file",
  },
  PACKAGE_IMPORT: {
    detail: { code: "PACKAGE_IMPORT" },
    text: "is a package import this check does not resolve",
  },
  NODE_REFUSED: {
    detail: {
      code: "NODE_REFUSED",
      refused: "ERR_PACKAGE_PATH_NOT_EXPORTED",
    },
    text: "Node refuses (ERR_PACKAGE_PATH_NOT_EXPORTED)",
  },
  OUTSIDE_REPOSITORY: {
    detail: { code: "OUTSIDE_REPOSITORY", file: "outside.ts" },
    text: "resolves to outside.ts, which is not a repository file",
  },
};

const unfollowableValue = "loader";
const unfollowableLines: {
  [C in Unfollowable["code"]]: {
    detail: Extract<Unfollowable, { code: C }>;
    text: string;
  };
} = {
  BUILTIN_MODULE_LOADER: {
    detail: { code: "BUILTIN_MODULE_LOADER", source: unfollowableValue },
    text: `loads "${unfollowableValue}" through getBuiltinModule, which can load a module by rules this check does not follow`,
  },
  MODULE_LOADER_NAMESPACE: {
    detail: { code: "MODULE_LOADER_NAMESPACE", source: unfollowableValue },
    text: `takes the whole module from "${unfollowableValue}", which can load a module by rules this check does not follow`,
  },
  MODULE_LOADER_IMPORT: {
    detail: {
      code: "MODULE_LOADER_IMPORT",
      source: unfollowableValue,
      imported: unfollowableValue,
    },
    text: `takes "${unfollowableValue}" from "${unfollowableValue}", which can load a module by rules this check does not follow`,
  },
  REQUIRE_CALL: {
    detail: { code: "REQUIRE_CALL" },
    text: "calls require, which this check does not follow",
  },
  COMMONJS_LOAD: {
    detail: {
      code: "COMMONJS_LOAD",
      source: unfollowableValue,
      loader: unfollowableValue,
    },
    text: `loads "${unfollowableValue}" through ${unfollowableValue}, which resolves by CommonJS rules this check does not follow`,
  },
  LOADER_AS_VALUE: {
    detail: { code: "LOADER_AS_VALUE", expression: unfollowableValue },
    text: `hands on a module loader (${unfollowableValue}) as a value, which this check cannot follow`,
  },
  DYNAMIC_IMPORT_NAME: {
    detail: { code: "DYNAMIC_IMPORT_NAME" },
    text: "loads a module through import() with a name that is not a string literal, which this check does not follow",
  },
  DYNAMIC_LOADER_NAME: {
    detail: { code: "DYNAMIC_LOADER_NAME", loader: unfollowableValue },
    text: `calls ${unfollowableValue} with a name that is not a string literal, which this check does not follow`,
  },
};

test("renders each protected reason, unresolved setting import and unfollowable load as its exact text", () => {
  const reasons = Object.values(protectedReasonLines);
  for (const { reason, text } of reasons)
    assert.equal(protectedReasonText(reason), text, reason.code);
  const reasonTexts = reasons.map(({ text }) => text);
  assert.equal(new Set(reasonTexts).size, reasonTexts.length);

  const unresolved = Object.values(unresolvedLines);
  for (const { detail, text } of unresolved) {
    assert.equal(unresolvedText(detail), text, detail.code);
    const failure = new SettingImportUnresolved("from.ts", "specifier", detail);
    assert.equal(failure.name, "SettingImportUnresolved");
    assert.equal(failure.code, detail.code);
    assert.equal(failure.from, "from.ts");
    assert.equal(failure.specifier, "specifier");
    assert.deepEqual(failure.detail, detail);
    assert.equal(
      failure.message,
      `from.ts imports "specifier", which ${text}; the files a check setting imports must resolve to protect them (.agents/scripts/protected-files.ts)`
    );
  }
  const unresolvedTexts = unresolved.map(({ text }) => text);
  assert.equal(new Set(unresolvedTexts).size, unresolvedTexts.length);

  const unfollowable = Object.values(unfollowableLines);
  for (const { detail, text } of unfollowable) {
    assert.equal(unfollowableText(detail), text, detail.code);
    const failure = new UnfollowableLoad("file.ts", detail);
    assert.equal(failure.name, "UnfollowableLoad");
    assert.equal(failure.code, detail.code);
    assert.equal(failure.file, "file.ts");
    assert.deepEqual(failure.detail, detail);
    assert.equal(
      failure.message,
      `file.ts ${text}; load a repository file with import and a string literal so its target can be followed (scripts/module-imports.ts)`
    );
  }
  const unfollowableTexts = unfollowable.map(({ text }) => text);
  assert.equal(new Set(unfollowableTexts).size, unfollowableTexts.length);
});

test("a worker definition whose permissions cannot be read is refused by its code", () => {
  const refusals = [
    { frontmatter: "steps: 3", code: "PERMISSIONS_MISSING" },
    {
      frontmatter: "permissions:\n  - action: edit\n    resource: 1",
      code: "PERMISSION_MALFORMED",
    },
  ];
  for (const { frontmatter, code } of refusals)
    assert.throws(() => editRules(`---\n${frontmatter}\n---\n`), {
      name: "WorkerDefinitionUnreadable",
      code,
    });
});
