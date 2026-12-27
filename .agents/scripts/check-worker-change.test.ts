import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import "@babojubot/process/launcher-setup-node";
import { needs, ownedTest } from "@babojubot/process/owned-test";
import {
  ownedTreeRun,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import {
  endsItselfBy,
  entryState,
  python3,
  stageTierMs,
} from "@babojubot/process/test-support";
import {
  renderOk,
  renderProblems,
  renderUsage,
  type ChangeProblem,
  type ChangeUsage,
  type TestEnding,
} from "./check-worker-change.ts";
import type { ProtectedReason } from "./protected-files.ts";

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
  return {
    status: result.code,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
  };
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
  result: {
    status: number | null;
    signal: string | null;
    stdout: string;
    stderr: string;
  },
  problems: readonly ChangeProblem[]
) {
  assert.deepEqual(result, {
    status: 1,
    signal: null,
    stdout: "",
    stderr: renderProblems(problems),
  });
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
    assert.deepEqual(result, {
      status: 0,
      signal: null,
      stdout: renderOk(2, 1),
      stderr: "",
    });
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
    assertProblem(result, [
      {
        code: "PROTECTED_FILE",
        file: "src/a.test.ts",
        reason: { code: "TEST_FILE" },
      },
    ]);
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
    assertProblem(result, [
      {
        code: "PROTECTED_FILE",
        file: "eslint.config.js",
        reason: { code: "CHECK_SETTING" },
      },
      {
        code: "PROTECTED_FILE",
        file: "src/new.test.ts",
        reason: { code: "TEST_FILE" },
      },
    ]);
  }
);

ownedTest("reports a deleted test", "process", async (owner) => {
  const repo = await repository(owner);
  fs.rmSync(path.join(repo.cwd, "src/a.test.ts"));
  const result = await check(owner, repo, {
    reported: ["src/a.test.ts"],
  });
  assertProblem(result, [
    {
      code: "PROTECTED_FILE",
      file: "src/a.test.ts",
      reason: { code: "TEST_FILE" },
    },
  ]);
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
    assertProblem(result, [
      {
        code: "PROTECTED_FILE",
        file: ".opencode/agents/dev-worker.md",
        reason: { code: "INSIDE", folder: ".opencode" },
      },
      {
        code: "PROTECTED_FILE",
        file: "src/a.test.ts",
        reason: { code: "TEST_FILE" },
      },
    ]);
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
    assertProblem(result, [
      {
        code: "PROTECTED_FILE",
        file: "src/tsconfig-tools/tsconfig.json",
        reason: { code: "CHECK_SETTING" },
      },
      {
        code: "PROTECTED_FILE",
        file: "src/vitest.d/eslint.config.js",
        reason: { code: "CHECK_SETTING" },
      },
    ]);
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
    assertProblem(result, [
      {
        code: "PROTECTED_FILE",
        file: "src/a.test.ts",
        reason: { code: "TEST_FILE" },
      },
      { code: "UNREPORTED", file: "src/a.test.ts" },
    ]);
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
    assertProblem(result, [{ code: "OUTSIDE_BRIEF", file: "src/a.ts" }]);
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
    assertProblem(result, [
      { code: "UNREPORTED", file: "src/b.ts" },
      { code: "REPORTED_UNCHANGED", file: "src/c.ts" },
    ]);
  }
);

ownedTest(
  "reports a run that moved HEAD away from the base",
  "process",
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    commit(repo.cwd, "worker commit");
    const head = git(repo.cwd, "rev-parse", "HEAD");
    assertProblem(await check(owner, repo), [
      { code: "HEAD_MOVED", base: repo.base, head },
    ]);
  }
);

ownedTest(
  "shows the output of a failing test command",
  "process",
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    const command = `"${process.execPath}" -e "console.error('why it failed'); process.exit(3)"`;
    const result = await check(owner, repo, { tests: [command] });
    assertProblem(result, [
      {
        code: "TEST_FAILED",
        command,
        ending: { code: "EXIT", status: 3 },
        output: "why it failed",
      },
    ]);
  }
);

const python = python3();
const [killed, ...killedBy] = endsItselfBy(python.value ?? "", "SIGKILL");
// 셸이 그 명령으로 바뀌므로 신호는 시험 명령 자체의 끝이다.
const endedByKill = `exec ${killed} ${killedBy.map((arg) => `'${arg}'`).join(" ")}`;
ownedTest(
  "names the signal that ended a test command",
  "process",
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    const result = await check(owner, repo, {
      tests: [endedByKill],
    });
    assertProblem(result, [
      {
        code: "TEST_FAILED",
        command: endedByKill,
        ending: { code: "SIGNAL", signal: "SIGKILL" },
        output: "",
      },
    ]);
  },
  needs(python)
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
    assertProblem(result, [
      {
        code: "PROTECTED_FILE",
        file: "src/a.test.ts",
        reason: { code: "TEST_FILE" },
      },
    ]);
    assert.equal(entryState(marker), "absent");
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
    assertProblem(result, [
      {
        code: "PROTECTED_FILE",
        file: "src/a.test.ts",
        reason: { code: "TEST_FILE" },
      },
      { code: "UNREPORTED", file: "src/a.test.ts" },
    ]);
  }
);

const realDefinition = () =>
  fs.readFileSync(
    fileURLToPath(
      new URL("../../.opencode/agents/dev-worker.md", import.meta.url)
    ),
    "utf8"
  );
const protectedFiles: { file: string; reason: ProtectedReason }[] = [
  {
    file: "scripts/ci-changes.mjs",
    reason: { code: "INSIDE", folder: "scripts" },
  },
  {
    file: "scripts/boot-check.mjs",
    reason: { code: "INSIDE", folder: "scripts" },
  },
  {
    file: "scripts/file-boundary-run.mjs",
    reason: { code: "INSIDE", folder: "scripts" },
  },
  {
    file: "scripts/live/chaos-run.mjs",
    reason: { code: "INSIDE", folder: "scripts" },
  },
  {
    file: "patches/some-package.patch",
    reason: { code: "INSIDE", folder: "patches" },
  },
];
for (const { file, reason } of protectedFiles)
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
      assertProblem(result, [{ code: "PROTECTED_FILE", file, reason }]);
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
      assert.deepEqual(result, {
        status: 0,
        signal: null,
        stdout: renderOk(1, 1),
        stderr: "",
      });
    }
  );

ownedTest("reports a run that changed nothing", "process", async (owner) => {
  assertProblem(await check(owner, await repository(owner)), [
    { code: "NO_FILES_CHANGED" },
  ]);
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
      assert.deepEqual(
        await run(owner, cwd, args),
        {
          status: 2,
          signal: null,
          stdout: "",
          stderr: renderUsage({ code: "REQUIRED_MISSING" }),
        },
        missing
      );
    }
  }
);

const problemLines: {
  [C in ChangeProblem["code"]]: {
    problem: Extract<ChangeProblem, { code: C }>;
    text: string;
  };
} = {
  NO_FILES_CHANGED: {
    problem: { code: "NO_FILES_CHANGED" },
    text: "no files changed",
  },
  PROTECTED_FILE: {
    problem: {
      code: "PROTECTED_FILE",
      file: "src/a.ts",
      reason: { code: "TEST_FILE" },
    },
    text: "protected file changed: src/a.ts (test file)",
  },
  OUTSIDE_BRIEF: {
    problem: { code: "OUTSIDE_BRIEF", file: "src/a.ts" },
    text: "outside the brief: src/a.ts",
  },
  UNREPORTED: {
    problem: { code: "UNREPORTED", file: "src/a.ts" },
    text: "changed but not reported: src/a.ts",
  },
  REPORTED_UNCHANGED: {
    problem: { code: "REPORTED_UNCHANGED", file: "src/a.ts" },
    text: "reported but not changed: src/a.ts",
  },
  HEAD_MOVED: {
    problem: { code: "HEAD_MOVED", base: "aaa", head: "bbb" },
    text: "HEAD moved from aaa to bbb",
  },
  TEST_FAILED: {
    problem: {
      code: "TEST_FAILED",
      command: "pnpm test",
      ending: { code: "EXIT", status: 1 },
      output: "why it failed",
    },
    text: "test command failed (exit 1): pnpm test\nwhy it failed",
  },
};

const endingLines: {
  [C in TestEnding["code"]]: {
    ending: Extract<TestEnding, { code: C }>;
    text: string;
  };
} = {
  EXIT: { ending: { code: "EXIT", status: 3 }, text: "exit 3" },
  SIGNAL: { ending: { code: "SIGNAL", signal: "SIGKILL" }, text: "SIGKILL" },
  NOT_RUN: {
    ending: {
      code: "NOT_RUN",
      cause: Object.assign(new Error("spawnSync missing ENOENT"), {
        code: "ENOENT",
      }),
    },
    text: "spawnSync missing ENOENT",
  },
};

const usageLine =
  "usage: check-worker-change.ts --base <sha> --allow <pattern>... --reported <file>... --test <command>...";

const usageLines: {
  [C in ChangeUsage["code"]]: {
    usage: Extract<ChangeUsage, { code: C }>;
    text: string;
  };
} = {
  BAD_ARGUMENT: {
    usage: { code: "BAD_ARGUMENT", argument: "--bogus" },
    text: `bad argument: --bogus\n${usageLine}\n`,
  },
  REQUIRED_MISSING: {
    usage: { code: "REQUIRED_MISSING" },
    text: `--base, --allow, --reported and --test are required\n${usageLine}\n`,
  },
};

test("renders each change problem, test ending and usage refusal as its exact text", () => {
  const problems = Object.values(problemLines);
  for (const { problem, text } of problems)
    assert.equal(renderProblems([problem]), `problem: ${text}\n`, problem.code);
  const problemTexts = problems.map(({ text }) => text);
  assert.equal(new Set(problemTexts).size, problemTexts.length);
  const shown = [problemLines.PROTECTED_FILE, problemLines.NO_FILES_CHANGED];
  assert.equal(
    renderProblems(shown.map(({ problem }) => problem)),
    shown.map(({ text }) => `problem: ${text}\n`).join("")
  );

  const endings = Object.values(endingLines);
  for (const { ending, text } of endings)
    assert.equal(
      renderProblems([
        {
          code: "TEST_FAILED",
          command: "pnpm test",
          ending,
          output: "out",
        },
      ]),
      `problem: test command failed (${text}): pnpm test\nout\n`,
      ending.code
    );
  const endingTexts = endings.map(({ text }) => text);
  assert.equal(new Set(endingTexts).size, endingTexts.length);

  const usages = Object.values(usageLines);
  for (const { usage, text } of usages)
    assert.equal(renderUsage(usage), text, usage.code);
  const usageTexts = usages.map(({ text }) => text);
  assert.equal(new Set(usageTexts).size, usageTexts.length);
});
