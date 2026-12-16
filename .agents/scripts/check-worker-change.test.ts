import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "@babojubot/process/launcher-setup-node";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  ownedTreeRun,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";

const script = fileURLToPath(
  new URL("./check-worker-change.ts", import.meta.url)
);
const passing = `"${process.execPath}" -e "console.log('noisy output')"`;

const workerDefinition = `---
description: test worker
permissions:
  - action: edit
    resource: "*"
    effect: allow
  - action: edit
    resource: "*.test.*"
    effect: deny
  - action: edit
    resource: "*eslint.config.*"
    effect: deny
---

Worker.
`;

// A Git hook sets variables such as GIT_DIR that would point these commands at the real repository.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))
);

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: stageTierMs.step,
    killSignal: "SIGKILL",
  }).trim();
}

function commit(cwd: string, message: string) {
  git(cwd, "add", ".");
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

function write(cwd: string, file: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), content);
}

async function repository(owner: TieredOwner, definition = workerDefinition) {
  const cwd = await owner.within(
    owner.make("babojubot-worker-change-"),
    "SCRIPT_TEST_FOLDER"
  );
  fs.mkdirSync(path.join(cwd, ".opencode/agents"), { recursive: true });
  fs.mkdirSync(path.join(cwd, "src"));
  write(cwd, ".opencode/agents/dev-worker.md", definition);
  write(cwd, ".gitignore", "ignored/\n");
  write(cwd, "src/a.ts", "export const a = 1;\n");
  write(cwd, "src/a.test.ts", "// test\n");
  write(cwd, "eslint.config.js", "export default [];\n");
  git(cwd, "init", "-q");
  commit(cwd, "base");
  return { cwd, base: git(cwd, "rev-parse", "HEAD") };
}

async function run(owner: TieredOwner, cwd: string, args: string[]) {
  const result = await ownedTreeRun(
    owner,
    {
      command: [process.execPath, script, ...args],
      args: [],
      cwd,
      env,
      limitMs: stageTierMs.step,
    },
    "the worker change check"
  );
  return { status: result.code, output: result.stdout + result.stderr };
}

function check(
  owner: TieredOwner,
  { cwd, base }: { cwd: string; base: string },
  {
    allow = ["src/*"],
    reported = ["src/a.ts"],
    tests = [passing],
  }: { allow?: string[]; reported?: string[]; tests?: string[] } = {}
) {
  return run(owner, cwd, [
    "--base",
    base,
    ...allow.flatMap((pattern) => ["--allow", pattern]),
    ...reported.flatMap((file) => ["--reported", file]),
    ...tests.flatMap((command) => ["--test", command]),
  ]);
}

function assertProblem(
  result: { status: number | null; output: string },
  reason: RegExp
) {
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, reason);
}

ownedTest(
  "passes a change inside the allowed files and reports it in one line",
  "process",
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    write(repo.cwd, "src/b.ts", "export const b = 1;\n");
    const result = await check(owner, repo, {
      allow: ["src/*.ts"],
      reported: ["src/b.ts", "src/a.ts"],
    });
    assert.equal(result.status, 0, result.output);
    assert.equal(result.output.trim().split("\n").length, 1);
    assert.match(result.output, /ok: 2 files, 1 test command/);
    assert.doesNotMatch(result.output, /noisy output/);
  }
);

ownedTest(
  "reports an edited test even when the allowed files include it",
  "process",
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.test.ts", "// weakened\n");
    const result = await check(owner, repo, {
      reported: ["src/a.test.ts"],
    });
    assertProblem(result, /protected file changed: src\/a\.test\.ts/);
  }
);

ownedTest(
  "reports a new test file and an edited check setting",
  "process",
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/new.test.ts", "// new\n");
    write(repo.cwd, "eslint.config.js", "export default {};\n");
    const result = await check(owner, repo, {
      allow: ["*"],
      reported: ["src/new.test.ts", "eslint.config.js"],
    });
    assertProblem(result, /protected file changed: src\/new\.test\.ts/);
    assertProblem(result, /protected file changed: eslint\.config\.js/);
  }
);

ownedTest("reports a deleted test", "process", async (owner) => {
  const repo = await repository(owner);
  fs.rmSync(path.join(repo.cwd, "src/a.test.ts"));
  const result = await check(owner, repo, {
    reported: ["src/a.test.ts"],
  });
  assertProblem(result, /protected file changed: src\/a\.test\.ts/);
});

ownedTest(
  "does not let a change to the worker's permissions loosen what it may change",
  "process",
  async (owner) => {
    const repo = await repository(owner);
    write(
      repo.cwd,
      ".opencode/agents/dev-worker.md",
      "---\npermissions: []\n---\n"
    );
    write(repo.cwd, "src/a.test.ts", "// weakened\n");
    const result = await check(owner, repo, {
      allow: ["*"],
      reported: [".opencode/agents/dev-worker.md", "src/a.test.ts"],
    });
    assertProblem(result, /protected file changed: src\/a\.test\.ts/);
  }
);

// OpenCode의 `*`는 `/`를 넘어 권한이 다시 연 폴더 안의 실제 설정을 놓칠 수 있어, 같은 판정기를 쓰면 사후 확인도 똑같이 놓친다.
ownedTest(
  "judges protected files by their names, not by OpenCode's patterns",
  "process",
  async (owner) => {
    const repo = await repository(
      owner,
      fs.readFileSync(
        path.join(import.meta.dirname, "../../.opencode/agents/dev-worker.md"),
        "utf8"
      )
    );
    write(repo.cwd, "src/vitest.d/eslint.config.js", "export default [];\n");
    write(repo.cwd, "src/tsconfig-tools/tsconfig.json", "{}\n");
    write(repo.cwd, "src/vitest-tools/config.ts", "export const a = 1;\n");
    const result = await check(owner, repo, {
      allow: ["src/*"],
      reported: [
        "src/tsconfig-tools/tsconfig.json",
        "src/vitest-tools/config.ts",
        "src/vitest.d/eslint.config.js",
      ],
    });
    assert.deepEqual(
      [result.status, result.output],
      [
        1,
        "problem: protected file changed: src/tsconfig-tools/tsconfig.json (check setting)\n" +
          "problem: protected file changed: src/vitest.d/eslint.config.js (check setting)\n",
      ]
    );
  }
);

ownedTest(
  "reports a staged change that the working tree no longer shows",
  "process",
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.test.ts", "// weakened\n");
    git(repo.cwd, "add", "src/a.test.ts");
    write(repo.cwd, "src/a.test.ts", "// test\n");
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    const result = await check(owner, repo);
    assertProblem(result, /protected file changed: src\/a\.test\.ts/);
  }
);

ownedTest(
  "reports a file outside the allowed files",
  "process",
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    const result = await check(owner, repo, {
      allow: ["src/b.ts"],
    });
    assertProblem(result, /outside the brief: src\/a\.ts/);
  }
);

ownedTest(
  "reports a report that differs from the actual change",
  "process",
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    write(repo.cwd, "src/b.ts", "export const b = 1;\n");
    const result = await check(owner, repo, {
      reported: ["src/a.ts", "src/c.ts"],
    });
    assertProblem(result, /changed but not reported: src\/b\.ts/);
    assertProblem(result, /reported but not changed: src\/c\.ts/);
  }
);

ownedTest(
  "reports a run that moved HEAD away from the base",
  "process",
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    commit(repo.cwd, "worker commit");
    assertProblem(await check(owner, repo), /HEAD moved/);
  }
);

ownedTest(
  "shows the output of a failing test command",
  "process",
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    const result = await check(owner, repo, {
      tests: [
        `"${process.execPath}" -e "console.error('why it failed'); process.exit(3)"`,
      ],
    });
    assertProblem(result, /test command failed \(exit 3\)/);
    assertProblem(result, /why it failed/);
  }
);

// 셸이 자기 자신을 끝내는 명령이라 POSIX만이다(check:agents는 Linux에서 돈다).
ownedTest(
  "names the signal that ended a test command",
  "process",
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    const result = await check(owner, repo, {
      tests: ["kill -KILL $$"],
    });
    assertProblem(result, /test command failed \(SIGKILL\): kill -KILL \$\$/);
  },
  {
    skip:
      process.platform === "win32"
        ? "Windows has no signal a shell sends itself"
        : false,
  }
);

ownedTest(
  "does not run test commands once a problem is found",
  "process",
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.test.ts", "// weakened\n");
    const marker = path.join(repo.cwd, "ignored-marker");
    const result = await check(owner, repo, {
      reported: ["src/a.test.ts"],
      tests: [
        `"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1], '')" "${marker}"`,
      ],
    });
    assert.equal(result.status, 1);
    assert.equal(fs.existsSync(marker), false);
  }
);

ownedTest(
  "reports a change that the test commands leave behind",
  "process",
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    const result = await check(owner, repo, {
      tests: [
        `"${process.execPath}" -e "require('fs').writeFileSync('src/a.test.ts', '// rewritten')"`,
      ],
    });
    assertProblem(result, /protected file changed: src\/a\.test\.ts/);
  }
);

const realDefinition = () =>
  fs.readFileSync(
    fileURLToPath(
      new URL("../../.opencode/agents/dev-worker.md", import.meta.url)
    ),
    "utf8"
  );
for (const file of [
  "scripts/ci-changes.mjs",
  "scripts/boot-check.mjs",
  "scripts/file-boundary-run.mjs",
  "scripts/live/chaos-run.mjs",
  "patches/some-package.patch",
])
  ownedTest(
    `the real worker permissions protect ${file}`,
    "process",
    async (owner) => {
      const repo = await repository(owner, realDefinition());
      write(repo.cwd, file, "// changed\n");
      const result = await check(owner, repo, {
        allow: ["*"],
        reported: [file],
      });
      assertProblem(result, new RegExp(`protected file changed: ${file}`));
    }
  );
for (const file of [
  "packages/core/src/approval.ts",
  "apps/server/src/main.ts",
  "apps/web/src/App.tsx",
])
  ownedTest(
    `the real worker permissions leave ${file} editable`,
    "process",
    async (owner) => {
      const repo = await repository(owner, realDefinition());
      write(repo.cwd, file, "// changed\n");
      const result = await check(owner, repo, {
        allow: ["*"],
        reported: [file],
      });
      assert.equal(result.status, 0, result.output);
    }
  );

ownedTest("reports a run that changed nothing", "process", async (owner) => {
  assertProblem(
    await check(owner, await repository(owner)),
    /no files changed/
  );
});

const required = ["--base", "--allow", "--reported", "--test"];
ownedTest(
  "requires a base, allowed files, the reported files and a test command",
  "process",
  async (owner) => {
    const { cwd, base } = await repository(owner);
    const complete = {
      "--base": base,
      "--allow": "src/*",
      "--reported": "src/a.ts",
      "--test": passing,
    };
    for (const missing of required) {
      const args = Object.entries(complete)
        .filter(([name]) => name !== missing)
        .flat();
      assert.equal((await run(owner, cwd, args)).status, 2, missing);
    }
  }
);
