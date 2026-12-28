import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import "@babojubot/process/launcher-setup-node";
import { needs, ownedTest } from "@babojubot/process/owned-test";
import { ownedTreeRun } from "@babojubot/process/test-cleanup";
import { entryState, stageTierMs } from "@babojubot/process/test-support";
import { testSuites } from "./test-suites.ts";
import { isTestFile } from "./test-files.mjs";
import { renderAdvance, renderBase, verifiedRef } from "./verify-base.ts";
import {
  VerifyUsage,
  failureText,
  renderNewJavaScript,
  renderOutcome,
  renderPlan,
  renderUsage,
} from "./verify-changed.mjs";

/** @import { TieredOwner } from "@babojubot/process/test-cleanup" */

const script = fileURLToPath(new URL("./verify-changed.mjs", import.meta.url));

const lint = (...files) =>
  `pnpm exec eslint --no-warn-ignored ${files.join(" ")}`;
const typecheck = "pnpm typecheck";
const docs = "pnpm check:docs";
const comments = "pnpm check:comments";
const mockLoads = "pnpm check:mock-loads";
const rules = "pnpm check:rules";
const suiteNames = testSuites.map((suite) => suite.name);
const deferredWithoutCheckRules = suiteNames.filter(
  (name) => name !== "check-rules"
);

/** @typedef {import("./verify-changed.mjs").VerifyUsageDetail} VerifyUsageDetail */
/** @type {{ [C in VerifyUsageDetail["code"]]: { detail: VerifyUsageDetail & { code: C }, text: string } }} */
const usageLines = {
  BASE_NEEDS_VALUE: {
    detail: { code: "BASE_NEEDS_VALUE" },
    text: "--base requires a value",
  },
  UNKNOWN_OPTION: {
    detail: { code: "UNKNOWN_OPTION", argument: "--bogus" },
    text: "unknown option: --bogus",
  },
};

test("renders each argument refusal and names its code", () => {
  const entries = Object.values(usageLines);
  for (const { detail, text } of entries) {
    assert.equal(renderUsage(detail), `${text}\n`, detail.code);
    const refused = new VerifyUsage(detail);
    assert.equal(refused.name, "VerifyUsage");
    assert.equal(refused.code, detail.code);
    assert.deepEqual(refused.detail, detail);
    assert.equal(refused.message, text);
  }
  const texts = entries.map(({ text }) => text);
  assert.equal(new Set(texts).size, texts.length);
});

/** @typedef {import("./verify-changed.mjs").VerifyFailure} VerifyFailure */
/** @type {{ [C in VerifyFailure["code"]]: { failure: Extract<VerifyFailure, { code: C }>, text: string } }} */
const failureLines = {
  NOT_A_REPOSITORY: {
    failure: {
      code: "NOT_A_REPOSITORY",
      cause: Object.assign(new Error("not a git repository"), { status: 128 }),
    },
    text: "not inside a Git repository (not a git repository)",
  },
  BASE_UNCOMPARABLE: {
    failure: {
      code: "BASE_UNCOMPARABLE",
      base: "origin/main",
      cause: Object.assign(new Error("bad revision"), { status: 128 }),
    },
    text: "cannot compare HEAD with origin/main (bad revision)",
  },
  COMMAND_NOT_FINISHED: {
    failure: {
      code: "COMMAND_NOT_FINISHED",
      command: "pnpm check",
      cause: Object.assign(new Error("spawnSync pnpm ENOENT"), {
        code: "ENOENT",
      }),
    },
    text: "pnpm check: spawnSync pnpm ENOENT",
  },
  COMMAND_SIGNALED: {
    failure: {
      code: "COMMAND_SIGNALED",
      command: "pnpm test",
      signal: "SIGKILL",
    },
    text: "pnpm test: stopped by SIGKILL",
  },
};

test("renders each verify failure and the outcome as its exact text", () => {
  const entries = Object.values(failureLines);
  for (const { failure, text } of entries)
    assert.equal(failureText(failure), text, failure.code);
  const texts = entries.map(({ text }) => text);
  assert.equal(new Set(texts).size, texts.length);

  assert.equal(renderOutcome([]), "모든 검사를 통과했습니다.\n");
  assert.equal(
    renderOutcome(["pnpm lint", "pnpm test"]),
    "실패한 명령:\npnpm lint\npnpm test\n"
  );
});

test("renders the plan, base and advance as their exact text", () => {
  assert.equal(
    renderPlan({ commit: "abc1234", source: "ref" }, 2, {
      commands: ["pnpm check:docs"],
      deferred: {
        suites: ["server"],
        files: ["docker/runner/Dockerfile"],
      },
    }),
    "기준: abc1234 (마지막 검증 기준)\n바뀐 파일 2개 → 명령 1개\npnpm check:docs\nCI에 맡긴 묶음: server\nCI에 맡긴 파일: docker/runner/Dockerfile\n"
  );
  assert.equal(
    renderAdvance({ code: "HELD", reason: "FAILED" }),
    "검증 기준 유지: FAILED\n"
  );
  assert.equal(
    renderAdvance({ code: "ADVANCED", commit: "abc1234" }),
    "검증 기준 갱신: abc1234\n"
  );
  assert.equal(
    renderBase({ commit: "abc1234", source: "ref" }),
    "기준: abc1234 (마지막 검증 기준)\n"
  );
  assert.equal(
    renderBase({ commit: "abc1234", source: "option" }),
    "기준: abc1234 (--base 옵션)\n"
  );
  assert.equal(
    renderBase({ commit: "abc1234", source: "merge-base" }),
    "기준: abc1234 (origin/main 공통 조상)\n"
  );
});

test("pnpm check runs every group", () => {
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
  "packages/process/src/ready-line-support.ts",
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
    timeout: stageTierMs.step,
    killSignal: "SIGKILL",
  }).trim();
}

function write(cwd, file, content) {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), content);
}

/** @param {TieredOwner} owner */
async function repository(owner) {
  const cwd = await owner.within(
    owner.make("babojubot-verify-"),
    "SCRIPT_TEST_FOLDER"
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

/** @param {TieredOwner} owner */
async function docsRepository(owner, { checkDocs, checkComments }) {
  const cwd = await owner.within(
    owner.make("babojubot-verify-ref-"),
    "SCRIPT_TEST_FOLDER"
  );
  write(
    cwd,
    "package.json",
    `${JSON.stringify({
      name: "root",
      scripts: { "check:docs": checkDocs, "check:comments": checkComments },
    })}\n`
  );
  git(cwd, "init", "-q");
  commit(cwd, "base");
  const base = git(cwd, "rev-parse", "HEAD");
  git(cwd, "update-ref", "refs/remotes/origin/main", base);
  write(cwd, "docs/a.md", "# a\n");
  commit(cwd, "docs");
  return { cwd, base, head: git(cwd, "rev-parse", "HEAD") };
}

const verified = (cwd) =>
  git(cwd, "for-each-ref", "--format=%(objectname)", verifiedRef);

/** @param {import("@babojubot/process/test-cleanup").TieredOwner} owner */
async function run(owner, cwd, args) {
  const result = await ownedTreeRun(
    owner,
    {
      command: [process.execPath, script, ...args],
      args: [],
      cwd,
      env,
      limitMs: stageTierMs.step,
    },
    "verify-changed.mjs"
  );
  return {
    status: result.code,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

ownedTest(
  "prints the plan for uncommitted, untracked and deleted files against the base",
  "process",
  async (owner) => {
    const { cwd, base } = await repository(owner);
    write(cwd, "packages/a/src/a.ts", "export const a = 2;\n");
    write(cwd, "packages/a/src/new.ts", "export const b = 1;\n");
    fs.rmSync(path.join(cwd, "packages/a/src/gone.ts"));
    write(cwd, "docs/a.md", "# a\n");

    const result = await run(owner, cwd, ["--dry-run", "--base", base]);

    assert.deepEqual(result, {
      status: 0,
      signal: null,
      stdout:
        renderPlan({ commit: base, source: "option" }, 4, {
          commands: [
            lint("packages/a/src/a.ts", "packages/a/src/new.ts"),
            typecheck,
            docs,
            comments,
            mockLoads,
            rules,
          ],
          deferred: {
            suites: deferredWithoutCheckRules,
            files: [
              "packages/a/src/a.ts",
              "packages/a/src/gone.ts",
              "packages/a/src/new.ts",
            ],
          },
        }) + renderAdvance({ code: "HELD", reason: "DRY_RUN" }),
      stderr: "",
    });
  }
);

ownedTest("rejects --tests as an unknown option", "process", async (owner) => {
  const { cwd } = await repository(owner);
  assert.deepEqual(await run(owner, cwd, ["--dry-run", "--tests"]), {
    status: 2,
    signal: null,
    stdout: "",
    stderr: renderUsage({ code: "UNKNOWN_OPTION", argument: "--tests" }),
  });
});

ownedTest("rejects an unknown option", "process", async (owner) => {
  const { cwd } = await repository(owner);
  assert.deepEqual(await run(owner, cwd, ["--bogus"]), {
    status: 2,
    signal: null,
    stdout: "",
    stderr: renderUsage({ code: "UNKNOWN_OPTION", argument: "--bogus" }),
  });
});

ownedTest(
  "refuses new JavaScript files, committed or not, naming each",
  "process",
  async (owner) => {
    const { cwd, base } = await repository(owner);
    write(cwd, "scripts/committed.mjs", "export const a = 1;\n");
    commit(cwd, "add a script");
    write(cwd, "scripts/untracked.cjs", "exports.a = 1;\n");

    for (const args of [
      ["--dry-run", "--base", base],
      ["--base", base],
    ]) {
      assert.deepEqual(await run(owner, cwd, args), {
        status: 1,
        signal: null,
        stdout: "",
        stderr: renderNewJavaScript([
          "scripts/committed.mjs",
          "scripts/untracked.cjs",
        ]),
      });
    }
  }
);

ownedTest(
  "takes JavaScript moved to TypeScript and edited JavaScript",
  "process",
  async (owner) => {
    const { cwd, base } = await repository(owner);
    fs.renameSync(
      path.join(cwd, "scripts/old.mjs"),
      path.join(cwd, "scripts/old.ts")
    );
    commit(cwd, "move to TypeScript");
    write(cwd, "scripts/kept.mjs", "export const kept = 2;\n");

    const result = await run(owner, cwd, ["--dry-run", "--base", base]);
    assert.deepEqual(result, {
      status: 0,
      signal: null,
      stdout:
        renderPlan({ commit: base, source: "option" }, 3, {
          commands: [
            lint("scripts/kept.mjs", "scripts/old.ts"),
            typecheck,
            docs,
            comments,
            mockLoads,
            rules,
          ],
          deferred: {
            suites: deferredWithoutCheckRules,
            files: ["scripts/kept.mjs", "scripts/old.mjs", "scripts/old.ts"],
          },
        }) + renderAdvance({ code: "HELD", reason: "DRY_RUN" }),
      stderr: "",
    });
  }
);

// Git은 줄바꿈·따옴표·탭이 든 이름을 줄 단위 출력에서 따옴표로 감싸 이스케이프한다(core.quotePath를 꺼도).
// 그런 이름을 줄 단위로 읽으면 확장자가 `.mjs"`가 되어 새 JS를 놓치고, 검사 계획에 없는 경로를 넣는다.
ownedTest(
  "refuses new JavaScript whose name Git would quote, committed or not",
  "process",
  async (owner) => {
    const { cwd, base } = await repository(owner);
    write(cwd, 'scripts/quote"d.mjs', "export const a = 1;\n");
    commit(cwd, "add a script");
    write(cwd, "scripts/new\nline.mjs", "export const b = 1;\n");

    assert.deepEqual(await run(owner, cwd, ["--dry-run", "--base", base]), {
      status: 1,
      signal: null,
      stdout: "",
      stderr: renderNewJavaScript([
        'scripts/quote"d.mjs',
        "scripts/new\nline.mjs",
      ]),
    });
  },
  needs("quotes-in-file-names")
);

ownedTest(
  "plans the checks of a changed file whose name Git would quote by its real name",
  "process",
  async (owner) => {
    const { cwd } = await repository(owner);
    write(cwd, "packages/a/src/tab\tname.ts", "export const c = 1;\n");
    commit(cwd, "add a file");
    const base = git(cwd, "rev-parse", "HEAD");
    write(cwd, "packages/a/src/tab\tname.ts", "export const c = 2;\n");

    const result = await run(owner, cwd, ["--dry-run", "--base", base]);
    assert.deepEqual(result, {
      status: 0,
      signal: null,
      stdout:
        renderPlan({ commit: base, source: "option" }, 1, {
          commands: [
            lint("'packages/a/src/tab\tname.ts'"),
            typecheck,
            docs,
            comments,
            mockLoads,
            rules,
          ],
          deferred: {
            suites: deferredWithoutCheckRules,
            files: ["packages/a/src/tab\tname.ts"],
          },
        }) + renderAdvance({ code: "HELD", reason: "DRY_RUN" }),
      stderr: "",
    });
  },
  needs("quotes-in-file-names")
);

ownedTest(
  "verifies a docs-only commit and records the verified ref only when clean and passed",
  "process",
  async (owner) => {
    const passing = await docsRepository(owner, {
      checkDocs: "node -e 0",
      checkComments: "node -e 0",
    });
    const passed = await run(owner, passing.cwd, []);
    assert.equal(passed.status, 0);
    assert.equal(passed.signal, null);
    assert.equal(verified(passing.cwd), passing.head);

    const failing = await docsRepository(owner, {
      checkDocs: 'node -e "process.exit(1)"',
      checkComments: `node -e "require('node:fs').writeFileSync('.git/comments-ran', '')"`,
    });
    const failed = await run(owner, failing.cwd, []);
    assert.equal(failed.status, 1);
    assert.equal(verified(failing.cwd), "");
    assert.equal(
      entryState(path.join(failing.cwd, ".git/comments-ran")),
      "present"
    );
    // 사이에는 pnpm이 자식 명령의 머리말을 같은 stdout에 쓰므로 앞·끝만 exact로 본다.
    const start = renderPlan(
      { commit: failing.base, source: "merge-base" },
      1,
      {
        commands: [docs, comments],
        deferred: { suites: suiteNames, files: [] },
      }
    );
    const end =
      renderOutcome(["pnpm check:docs"]) +
      renderAdvance({ code: "HELD", reason: "FAILED" });
    assert.equal(failed.stdout.slice(0, start.length), start);
    assert.equal(failed.stdout.slice(-end.length), end);

    const moving = await docsRepository(owner, {
      checkDocs: "node -e 0",
      checkComments:
        "git -c user.name=t -c user.email=t@e commit --allow-empty -qm moved",
    });
    const moved = await run(owner, moving.cwd, []);
    assert.equal(moved.status, 0);
    assert.notEqual(git(moving.cwd, "rev-parse", "HEAD"), moving.head);
    assert.equal(verified(moving.cwd), "");
  }
);
