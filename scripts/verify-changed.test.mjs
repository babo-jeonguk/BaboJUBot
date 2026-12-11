import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import "@babojubot/process/launcher-setup-node";
import {
  childCommandMs,
  folderMakeMs,
  folderRemoveMs,
  ownedTreeRun,
  ownedTreeRunMs,
  ownedTreeRunOwner,
  withOwner,
} from "@babojubot/process/test-cleanup";
import { outerMarginMs } from "@babojubot/process/test-support";
import { importedSpecifiers } from "./module-imports.ts";
import { codeFormats, isTestFile } from "./test-files.mjs";
import { fileListMs } from "./typecheck-js.mjs";
import { checkImports, gitCommandMs, plan } from "./verify-changed.mjs";

const script = fileURLToPath(new URL("./verify-changed.mjs", import.meta.url));

const graph = {
  "@babojubot/contracts": { dir: "packages/contracts", deps: [] },
  "@babojubot/core": {
    dir: "packages/core",
    deps: ["@babojubot/contracts"],
  },
  "@babojubot/runtime": {
    dir: "packages/runtime",
    deps: ["@babojubot/contracts"],
  },
  "@babojubot/server": {
    dir: "apps/server",
    deps: ["@babojubot/core", "@babojubot/runtime"],
  },
  "@babojubot/web": { dir: "apps/web", deps: ["@babojubot/runtime"] },
  // 저장소 뿌리 패키지: scripts·.agents의 시험이 쓰는 패키지를 의존성으로 둔다.
  babojubot: { dir: ".", deps: ["@babojubot/runtime"] },
};

const lint = (...files) =>
  `pnpm exec eslint --no-warn-ignored ${files.join(" ")}`;
const typecheck = (name, kind = "") =>
  `pnpm --filter ${name} run typecheck${kind ? `:${kind}` : ""}`;
const docs = "pnpm check:docs";
const comments = "pnpm check:comments";
const outsidePackages = ["pnpm typecheck:tools", "pnpm typecheck:js"];
const rules = "pnpm check:rules";
const agents = "pnpm check:agents";
const scripts = "pnpm check:scripts";

test("runs only the document check for document changes", () => {
  assert.deepEqual(plan(["README.md", "docs/agents/worker.md"], graph), [
    docs,
    comments,
  ]);
});

test("runs only the document check when nothing changed", () => {
  assert.deepEqual(plan([], graph), [docs, comments]);
});

test("type-checks only the test side when only tests changed", () => {
  assert.deepEqual(plan(["apps/server/test/a.test.ts"], graph), [
    lint("apps/server/test/a.test.ts"),
    typecheck("@babojubot/server", "test"),
    ...outsidePackages,
    docs,
    comments,
  ]);
});

test("type-checks the changed package and every package that uses it when product code changed", () => {
  assert.deepEqual(plan(["packages/core/src/policy.ts"], graph), [
    lint("packages/core/src/policy.ts"),
    typecheck("@babojubot/core"),
    typecheck("@babojubot/server"),
    ...outsidePackages,
    docs,
    comments,
  ]);
});

test("follows users of users", () => {
  assert.deepEqual(plan(["packages/contracts/src/task.ts"], graph), [
    lint("packages/contracts/src/task.ts"),
    typecheck("@babojubot/contracts"),
    typecheck("@babojubot/core"),
    typecheck("@babojubot/runtime"),
    typecheck("@babojubot/server"),
    typecheck("@babojubot/web"),
    ...outsidePackages,
    docs,
    comments,
    rules,
    agents,
    scripts,
  ]);
});

test("type-checks the test side of users when a shared test helper changed", () => {
  assert.deepEqual(plan(["packages/runtime/src/testing.ts"], graph), [
    lint("packages/runtime/src/testing.ts"),
    typecheck("@babojubot/runtime", "test"),
    typecheck("@babojubot/server", "test"),
    typecheck("@babojubot/web", "test"),
    ...outsidePackages,
    docs,
    comments,
    rules,
    agents,
    scripts,
  ]);
});

test("a full type check wins over a test-side one for the same package", () => {
  assert.deepEqual(
    plan(["apps/server/test/a.test.ts", "packages/runtime/src/run.ts"], graph),
    [
      lint("apps/server/test/a.test.ts", "packages/runtime/src/run.ts"),
      typecheck("@babojubot/runtime"),
      typecheck("@babojubot/server"),
      typecheck("@babojubot/web"),
      ...outsidePackages,
      docs,
      comments,
      rules,
      agents,
      scripts,
    ]
  );
});

test("treats package settings outside src as product changes", () => {
  assert.deepEqual(
    plan(["packages/core/package.json", "apps/web/vite.config.ts"], graph),
    [
      lint("apps/web/vite.config.ts"),
      typecheck("@babojubot/core"),
      typecheck("@babojubot/server"),
      typecheck("@babojubot/web"),
      ...outsidePackages,
      docs,
      comments,
    ]
  );
});

for (const file of [
  "eslint.config.js",
  "scripts/test-files.mjs",
  "scripts/test-suites.ts",
  "vitest.reports.ts",
  "scripts/eslint-test-rules.mjs",
  "scripts/eslint-product-rules.mjs",
  "tsconfig.base.json",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "patches/some-package.patch",
]) {
  test(`checks everything when shared setting ${file} changed`, () => {
    assert.deepEqual(plan([file, "packages/core/src/policy.ts"], graph), [
      "pnpm lint",
      "pnpm typecheck",
      "pnpm check",
    ]);
  });
}

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

function lintSettingModules() {
  const found = new Set();
  const pending = ["eslint.config.js"];
  for (let file = pending.pop(); file; file = pending.pop())
    for (const specifier of importedSpecifiers(
      file,
      fs.readFileSync(path.join(repositoryRoot, file), "utf8")
    )) {
      if (!specifier.startsWith(".")) continue;
      const module = path.posix.join(path.posix.dirname(file), specifier);
      assert.ok(fs.existsSync(path.join(repositoryRoot, module)), module);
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
      plan([file, "packages/core/src/policy.ts"], graph),
      ["pnpm lint", "pnpm typecheck", "pnpm check"],
      file
    );
});

test("runs a check group when a module its tests load changed, whichever group's folder holds it", () => {
  const imports = checkImports(repositoryRoot);
  assert.ok(
    imports.get("rules")?.has("scripts/comment-cases.ts"),
    [...(imports.get("rules") ?? [])].join()
  );
  for (const [group, modules] of imports)
    for (const file of modules) {
      const commands = plan([file], graph, { checkImports: imports });
      assert.ok(
        commands.includes(`pnpm check:${group}`) ||
          commands.includes("pnpm check"),
        `${group}: ${file}`
      );
    }
});

test("lints scripts outside packages without type-checking a package", () => {
  assert.deepEqual(
    plan(["scripts/ci-changes.mjs", ".agents/scripts/run-worker.ts"], graph),
    [
      lint(".agents/scripts/run-worker.ts", "scripts/ci-changes.mjs"),
      ...outsidePackages,
      docs,
      comments,
      agents,
      scripts,
    ]
  );
});

test("lints a changed code file in every format", () => {
  for (const format of codeFormats.slice(1, -1).split(",")) {
    const file = `packages/core/src/a.${format}`;
    assert.equal(plan([file], graph)[0], lint(file), file);
  }
});

test("runs the lint rule tests when a lint rule or its test changed", () => {
  for (const file of [
    "scripts/lint-access-shapes.mjs",
    "scripts/lint-rule-testing.mjs",
    "scripts/lint-rules.test.mjs",
    "scripts/product-lint-rules.test.mjs",
  ])
    assert.deepEqual(
      plan([file], graph),
      [lint(file), ...outsidePackages, docs, comments, rules],
      file
    );
});

test("runs the worker tests when the agent tools changed", () => {
  assert.deepEqual(plan([".agents/agents/dev-worker.md"], graph), [
    docs,
    comments,
    agents,
  ]);
  assert.deepEqual(plan([".opencode/agents/dev-worker.md"], graph), [
    docs,
    comments,
    agents,
  ]);
});

test("runs the script tests when a script or the CI workflow changed", () => {
  assert.deepEqual(plan([".github/workflows/scaffold.yml"], graph), [
    docs,
    comments,
    scripts,
  ]);
  assert.deepEqual(plan(["scripts/live/check-server.mjs"], graph), [
    lint("scripts/live/check-server.mjs"),
    ...outsidePackages,
    docs,
    comments,
    scripts,
  ]);
});

test("runs the rule, worker and script tests when a package the root uses changed", () => {
  assert.deepEqual(plan(["packages/runtime/src/run.ts"], graph), [
    lint("packages/runtime/src/run.ts"),
    typecheck("@babojubot/runtime"),
    typecheck("@babojubot/server"),
    typecheck("@babojubot/web"),
    ...outsidePackages,
    docs,
    comments,
    rules,
    agents,
    scripts,
  ]);
});

test("pnpm check runs every group, and changing a group's test file runs that group", () => {
  // 묶음에 시험을 더하고 고르는 규칙을 고치지 않으면 그 시험만 바꿔도 묶음이 돌지 않는다.
  const { scripts: commands } = JSON.parse(
    fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")
  );
  const groups = Object.keys(commands)
    .filter((name) => name.startsWith("check:"))
    .map((name) => name.slice("check:".length));
  assert.deepEqual(
    commands.check.split("&&").map((part) => part.trim()),
    groups.map((group) => `pnpm run check:${group}`)
  );
  for (const group of groups.filter((group) => group !== "docs"))
    for (const file of commands[`check:${group}`]
      .split(/\s+/)
      .filter((word) => word.endsWith(".test.mjs")))
      assert.ok(
        plan([file], graph).includes(`pnpm check:${group}`),
        `${file} does not run check:${group}`
      );
});

test("with tests, runs the tests of the changed packages and the packages that use them", () => {
  assert.deepEqual(
    plan(["packages/core/src/policy.ts"], graph, { tests: true }),
    [
      lint("packages/core/src/policy.ts"),
      typecheck("@babojubot/core"),
      typecheck("@babojubot/server"),
      ...outsidePackages,
      docs,
      comments,
      "pnpm --filter @babojubot/core --filter @babojubot/server run test",
    ]
  );
  // 뿌리 패키지가 쓰는 패키지가 바뀌면 뿌리의 시험(boot-check, 시험 실패 종료 코드)도 돈다.
  assert.deepEqual(
    plan(["packages/runtime/src/testing.ts"], graph, { tests: true }),
    [
      lint("packages/runtime/src/testing.ts"),
      typecheck("@babojubot/runtime", "test"),
      typecheck("@babojubot/server", "test"),
      typecheck("@babojubot/web", "test"),
      ...outsidePackages,
      docs,
      comments,
      rules,
      agents,
      scripts,
      "pnpm --filter @babojubot/runtime --filter @babojubot/server --filter @babojubot/web run test",
      "pnpm test:root",
    ]
  );
});

test("with tests, runs the root tests when a root test or its script changed", () => {
  for (const file of [
    "scripts/boot-check.mjs",
    "scripts/boot-check-flow.test.mjs",
    "scripts/check-test-exit-code.mjs",
    "scripts/fixtures/test-exit-code/broken-setup.mjs",
  ])
    assert.deepEqual(
      plan([file], graph, { tests: true }),
      [
        lint(file),
        ...outsidePackages,
        docs,
        comments,
        scripts,
        "pnpm test:root",
      ],
      file
    );
});

test("with tests, runs no test for document changes and every test for shared settings", () => {
  assert.deepEqual(plan(["docs/agents/worker.md"], graph, { tests: true }), [
    docs,
    comments,
  ]);
  assert.deepEqual(plan(["pnpm-lock.yaml"], graph, { tests: true }), [
    "pnpm lint",
    "pnpm typecheck",
    "pnpm check",
    "pnpm test",
  ]);
});

test("pnpm test runs every package's tests and then the root tests", () => {
  const { scripts: commands } = JSON.parse(
    fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")
  );
  assert.equal(
    commands.test,
    "pnpm -r --if-present run test && pnpm run test:root"
  );
});

test("does not lint deleted files but still type-checks their package", () => {
  const exists = (file) => file !== "packages/core/src/old.ts";
  assert.deepEqual(
    plan(["packages/core/src/old.ts", "packages/core/src/new.ts"], graph, {
      exists,
    }),
    [
      lint("packages/core/src/new.ts"),
      typecheck("@babojubot/core"),
      typecheck("@babojubot/server"),
      ...outsidePackages,
      docs,
      comments,
    ]
  );
});

test("lints each file once, in path order", () => {
  assert.deepEqual(
    plan(
      [
        "packages/core/src/b.ts",
        "packages/core/src/a.ts",
        "packages/core/src/b.ts",
      ],
      graph
    ),
    [
      lint("packages/core/src/a.ts", "packages/core/src/b.ts"),
      typecheck("@babojubot/core"),
      typecheck("@babojubot/server"),
      ...outsidePackages,
      docs,
      comments,
    ]
  );
});

test("type-checks the JS files when a code file or a tsconfig changed, also when the file was deleted", () => {
  // JS는 패키지의 TypeScript 타입을 가져오므로 TypeScript만 바뀌어도 JS 검사 결과가 달라진다.
  assert.deepEqual(
    plan(["packages/core/src/gone.ts"], graph, { exists: () => false }),
    [
      typecheck("@babojubot/core"),
      typecheck("@babojubot/server"),
      ...outsidePackages,
      docs,
      comments,
    ]
  );
  assert.deepEqual(plan(["packages/core/tsconfig.js.json"], graph), [
    typecheck("@babojubot/core"),
    typecheck("@babojubot/server"),
    ...outsidePackages,
    docs,
    comments,
  ]);
  assert.deepEqual(
    plan(["scripts/fixtures/test-exit-code/tsconfig.json"], graph),
    [...outsidePackages, docs, comments, scripts]
  );
});

// JS 검사기(scripts/typecheck-js.mjs)는 이름에 `tsconfig`가 든 JSON을 모두 설정으로 읽고, 설정이 `extends`로 읽는 JSON도 그 결과를 바꾼다.
test("type-checks the JS files when a config the JS check reads changed, whatever its name", () => {
  assert.deepEqual(plan(["alternate-tsconfig.json"], graph), [
    ...outsidePackages,
    docs,
    comments,
  ]);
  assert.deepEqual(
    plan(["config/strict.json"], graph, {
      configInputs: new Set(["tsconfig.json", "config/strict.json"]),
    }),
    [...outsidePackages, docs, comments]
  );
});

test("does not lint files ESLint does not read", () => {
  assert.deepEqual(plan(["packages/core/src/data.json"], graph), [
    typecheck("@babojubot/core"),
    typecheck("@babojubot/server"),
    docs,
    comments,
  ]);
});

for (const file of [
  "apps/web/src/markdown.test.tsx",
  "apps/web/e2e/support/organization.ts",
  "apps/web/test/playwright-config.test.ts",
  "apps/server/test/support.ts",
  "packages/runtime/src/testing.ts",
  "packages/runtime/src/providers/test-support.ts",
  "packages/runtime/src/providers/test-folders.ts",
  "packages/runtime/src/providers/cli-tolerance-support.ts",
  "packages/process/src/testing.ts",
  "packages/process/src/test-cleanup.ts",
  "packages/process/src/test-support.ts",
  "packages/process/src/test-folders.ts",
  "packages/process/src/lifeline-support.ts",
  "packages/process/src/process-test-support.ts",
  "packages/process/src/launcher-setup-support.ts",
  "packages/db/src/testing.ts",
  "packages/db/src/test-cluster.ts",
  "scripts/ci-changes.test.mjs",
]) {
  test(`counts ${file} as test code`, () => {
    assert.equal(isTestFile(file), true);
  });
}

for (const file of [
  "apps/web/src/App.tsx",
  "apps/server/src/main.ts",
  "packages/runtime/src/providers/process.ts",
  "packages/process/src/launch.ts",
  "packages/process/src/remove-folder.ts",
  "packages/process/src/recovery.ts",
  "apps/server/test-fixtures/fake-cli.mjs",
]) {
  test(`counts ${file} as non-test code`, () => {
    assert.equal(isTestFile(file), false);
  });
}

// A Git hook sets variables such as GIT_DIR that would point these commands at the real repository.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))
);

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: childCommandMs,
    killSignal: "SIGKILL",
  }).trim();
}

function write(cwd, file, content) {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), content);
}

async function repository(owner) {
  const cwd = await owner.within(
    owner.make("babojubot-verify-"),
    folderMakeMs,
    "the babojubot-verify folder was not made"
  );
  write(cwd, "package.json", '{ "name": "root" }\n');
  write(cwd, "packages/a/package.json", '{ "name": "@x/a" }\n');
  write(
    cwd,
    "apps/b/package.json",
    '{ "name": "@x/b", "dependencies": { "@x/a": "workspace:*", "left-pad": "1.0.0" } }\n'
  );
  write(cwd, "apps/c/package.json", '{ "name": "@x/c" }\n');
  write(cwd, "packages/a/src/a.ts", "export const a = 1;\n");
  write(cwd, "packages/a/src/gone.ts", "export const gone = 1;\n");
  write(cwd, "scripts/old.mjs", "export const old = 1;\n");
  write(cwd, "scripts/kept.mjs", "export const kept = 1;\n");
  git(cwd, "init", "-q");
  commit(cwd, "base");
  return { cwd, base: git(cwd, "rev-parse", "HEAD") };
}

function commit(cwd, message) {
  git(cwd, "add", "--all");
  git(
    cwd,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-qm",
    message
  );
}

// 명령 한 번(verify-changed.mjs와 그것이 띄우는 git, 트리)의 상한: 그 경로에서 차례로 도는 도구의 이름 상한 합 + 도구 자기 몫(`childCommandMs`).
/**
 * 검사 계획을 내는 경로(`--dry-run`): git 다섯(뿌리 찾기, 기준 비교, 새 파일 목록, 이름 바꿈을 센 차이, 바뀐 파일 차이; `gitCommandMs`)과
 * tsconfig 목록(typecheck-js의 `fileListMs`).
 */
const planLimitMs = 5 * gitCommandMs + fileListMs + childCommandMs;
/** 새 JS를 거절하는 경로: git 넷(뿌리 찾기, 기준 비교, 새 파일 목록, 이름 바꿈을 센 차이) 뒤에 검사를 돌리기 전에 거절한다. */
const refusedLimitMs = 4 * gitCommandMs + childCommandMs;
/** 인수 거절: 인수를 읽고 git 전에 끝난다. */
const usageLimitMs = childCommandMs;
/** 임시 저장소 하나를 만드는 기다림: 폴더 만들기와 git 넷(init, add, commit, rev-parse). */
const repositoryMs = folderMakeMs + 4 * childCommandMs;
/** @type {(name: string, limitMs: number, body: (owner: import("@babojubot/process/test-cleanup").ResourceOwner) => Promise<void>, options?: { runs?: number; gits?: number; skip?: string | false }) => void} */
function ownedTest(name, limitMs, body, { runs = 1, gits = 0, skip } = {}) {
  const owner = ownedTreeRunOwner(limitMs);
  test(
    name,
    {
      timeout:
        repositoryMs +
        gits * childCommandMs +
        runs * ownedTreeRunMs(limitMs) +
        owner.stopTimeoutMs +
        folderRemoveMs +
        outerMarginMs,
      skip,
    },
    () => withOwner(body, owner)
  );
}

async function run(owner, cwd, args, limitMs) {
  const result = await ownedTreeRun(
    owner,
    {
      command: [process.execPath, script, ...args],
      args: [],
      cwd,
      env,
      limitMs,
    },
    "verify-changed.mjs"
  );
  return { status: result.code, stdout: result.stdout, stderr: result.stderr };
}

ownedTest(
  "prints the plan for uncommitted, untracked and deleted files against the base",
  planLimitMs,
  async (owner) => {
    const { cwd, base } = await repository(owner);
    write(cwd, "packages/a/src/a.ts", "export const a = 2;\n");
    write(cwd, "packages/a/src/new.ts", "export const b = 1;\n");
    fs.rmSync(path.join(cwd, "packages/a/src/gone.ts"));
    write(cwd, "docs/a.md", "# a\n");

    const result = await run(
      owner,
      cwd,
      ["--dry-run", "--base", base],
      planLimitMs
    );

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trimEnd().split("\n"), [
      "pnpm exec eslint --no-warn-ignored packages/a/src/a.ts packages/a/src/new.ts",
      "pnpm --filter @x/a run typecheck",
      "pnpm --filter @x/b run typecheck",
      "pnpm typecheck:tools",
      "pnpm typecheck:js",
      "pnpm check:docs",
      "pnpm check:comments",
    ]);
  }
);

ownedTest(
  "adds the tests of the changed packages with --tests",
  planLimitMs,
  async (owner) => {
    const { cwd, base } = await repository(owner);
    write(cwd, "packages/a/src/a.ts", "export const a = 2;\n");

    const result = await run(
      owner,
      cwd,
      ["--dry-run", "--tests", "--base", base],
      planLimitMs
    );

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trimEnd().split("\n"), [
      "pnpm exec eslint --no-warn-ignored packages/a/src/a.ts",
      "pnpm --filter @x/a run typecheck",
      "pnpm --filter @x/b run typecheck",
      "pnpm typecheck:tools",
      "pnpm typecheck:js",
      "pnpm check:docs",
      "pnpm check:comments",
      "pnpm --filter @x/a --filter @x/b run test",
    ]);
  }
);

ownedTest("rejects an unknown option", usageLimitMs, async (owner) => {
  const { cwd } = await repository(owner);
  const result = await run(owner, cwd, ["--bogus"], usageLimitMs);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--bogus/);
});

// 두 명령 모두 검사를 돌리기 전에 거절한다(검사 명령의 상한은 이 경로에 없다). 본문의 git 둘은 커밋(add, commit)이다.
ownedTest(
  "refuses new JavaScript files, committed or not, naming each",
  refusedLimitMs,
  async (owner) => {
    const { cwd, base } = await repository(owner);
    write(cwd, "scripts/committed.mjs", "export const a = 1;\n");
    commit(cwd, "add a script");
    write(cwd, "scripts/untracked.cjs", "exports.a = 1;\n");

    for (const args of [
      ["--dry-run", "--base", base],
      ["--base", base],
    ]) {
      const result = await run(owner, cwd, args, refusedLimitMs);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /scripts\/committed\.mjs/);
      assert.match(result.stderr, /scripts\/untracked\.cjs/);
      assert.match(result.stderr, /TypeScript/);
      assert.equal(result.stdout, "", "ran checks after refusing");
    }
  },
  { runs: 2, gits: 2 }
);

ownedTest(
  "takes JavaScript moved to TypeScript and edited JavaScript",
  planLimitMs,
  async (owner) => {
    const { cwd, base } = await repository(owner);
    fs.renameSync(
      path.join(cwd, "scripts/old.mjs"),
      path.join(cwd, "scripts/old.ts")
    );
    commit(cwd, "move to TypeScript");
    write(cwd, "scripts/kept.mjs", "export const kept = 2;\n");

    const result = await run(
      owner,
      cwd,
      ["--dry-run", "--base", base],
      planLimitMs
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /pnpm typecheck:tools/);
  },
  { gits: 2 }
);

// Git은 줄바꿈·따옴표·탭이 든 이름을 줄 단위 출력에서 따옴표로 감싸 이스케이프한다(core.quotePath를 꺼도).
// 그런 이름을 줄 단위로 읽으면 확장자가 `.mjs"`가 되어 새 JS를 놓치고, 검사 계획에 없는 경로를 넣는다.
const quotedNames =
  process.platform === "win32"
    ? "Windows file names cannot hold these characters"
    : false;

ownedTest(
  "refuses new JavaScript whose name Git would quote, committed or not",
  refusedLimitMs,
  async (owner) => {
    const { cwd, base } = await repository(owner);
    write(cwd, 'scripts/quote"d.mjs', "export const a = 1;\n");
    commit(cwd, "add a script");
    write(cwd, "scripts/new\nline.mjs", "export const b = 1;\n");

    const result = await run(
      owner,
      cwd,
      ["--dry-run", "--base", base],
      refusedLimitMs
    );
    assert.equal(result.status, 1, result.stdout);
    assert.ok(
      result.stderr.includes('scripts/quote"d.mjs: a new JavaScript file'),
      result.stderr
    );
    assert.ok(
      result.stderr.includes("scripts/new\nline.mjs: a new JavaScript file"),
      result.stderr
    );
  },
  { gits: 2, skip: quotedNames }
);

// 본문의 git 셋은 커밋(add, commit)과 기준 찾기(rev-parse)다.
ownedTest(
  "plans the checks of a changed file whose name Git would quote by its real name",
  planLimitMs,
  async (owner) => {
    const { cwd } = await repository(owner);
    write(cwd, "packages/a/src/tab\tname.ts", "export const c = 1;\n");
    commit(cwd, "add a file");
    const base = git(cwd, "rev-parse", "HEAD");
    write(cwd, "packages/a/src/tab\tname.ts", "export const c = 2;\n");

    const result = await run(
      owner,
      cwd,
      ["--dry-run", "--base", base],
      planLimitMs
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout.split("\n")[0],
      "pnpm exec eslint --no-warn-ignored 'packages/a/src/tab\tname.ts'"
    );
    assert.ok(
      result.stdout.split("\n").includes("pnpm --filter @x/a run typecheck"),
      result.stdout
    );
  },
  { gits: 3, skip: quotedNames }
);
