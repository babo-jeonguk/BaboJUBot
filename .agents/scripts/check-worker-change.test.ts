import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import "@babojubot/process/launcher-setup-node";
import {
  childCommandMs,
  folderMakeMs,
  folderRemoveMs,
  ownedTreeRun,
  ownedTreeRunMs,
  ownedTreeRunOwner,
  type ResourceOwner,
  withOwner,
} from "@babojubot/process/test-cleanup";
import { outerMarginMs } from "@babojubot/process/test-support";
import { gitCommandMs, TEST_LIMIT_MS } from "./check-worker-change.ts";
import { repositoryFilesMs } from "./protected-files.ts";
import { workspaceEntryResolutions } from "../../scripts/eslint-imports.mjs";
import { entryResolveMs } from "../../scripts/package-exports.ts";

const script = fileURLToPath(
  new URL("./check-worker-change.ts", import.meta.url)
);
const passing = `"${process.execPath}" -e "console.log('noisy output')"`;

/**
 * check 한 번이 그 경로에서 거치는 도구 안의 이름 상한: git 명령 수(`gitCommandMs`), 원본 파일 판정이 읽는 저장소 파일 목록
 * (`repositoryFilesMs`) 수와 시험 명령 수(`TEST_LIMIT_MS`). 시험 명령의 상한은 도구의 실제 값 그대로 센다(시험 때문에 도구에 손잡이를
 * 두지 않는다).
 */
type CheckPath = { gits: number; repositoryFiles: number; tests: number };
/** 인수 거절: 도구를 불러온 뒤 인수를 읽고 git 전에 끝난다. */
const usagePath: CheckPath = { gits: 0, repositoryFiles: 0, tests: 0 };
/** HEAD가 기준에서 옮겨짐: 저장소·HEAD·기준을 찾는 git 셋 뒤에 끝난다. */
const headMovedPath: CheckPath = { gits: 3, repositoryFiles: 0, tests: 0 };
/**
 * 시험 명령 전에 문제를 찾음(바뀐 것 없음 포함): 찾기 셋과 바뀐 파일 목록 셋 뒤에 끝난다. 바뀐 파일의 원본 판정은 저장소 파일 목록을
 * 한 번 읽을 수 있다(바뀐 파일이 시험 파일·설정 이름·보호 폴더뿐이면 건너뛴다). 경로마다 위로 센다.
 */
const problemPath: CheckPath = { gits: 6, repositoryFiles: 1, tests: 0 };
/** 시험 명령이 실패함: 찾기 셋, 목록 셋, 원본 판정의 파일 목록 하나, 시험 명령 하나 뒤에 끝난다. */
const failedTestPath: CheckPath = { gits: 6, repositoryFiles: 1, tests: 1 };
/** 시험 명령까지 지남: 찾기 셋, 목록 셋, 원본 판정의 파일 목록 하나, 시험 명령 하나, 다시 목록 셋(시험 명령이 남긴 변경을 본다). */
const fullPath: CheckPath = { gits: 9, repositoryFiles: 1, tests: 1 };
/**
 * 도구를 불러올 때의 몫: 보호 판정이 불러오는 lint 가져오기 규칙이 저장소 패키지의 무늬 없는 입구마다 Node를 하나씩 띄워 푼다
 * (`workspaceEntryResolutions` × `entryResolveMs`). 모든 경로가 인수를 읽기 전에 거친다.
 */
const toolLoadMs = workspaceEntryResolutions * entryResolveMs;
/** check 한 번(도구와 그것이 띄우는 Node·git·시험 명령, 트리)의 상한: 불러올 때의 몫, 안쪽 상한의 차례 합과 도구 자기 몫(`childCommandMs`). */
const checkLimitMs = ({ gits, repositoryFiles, tests }: CheckPath) =>
  toolLoadMs +
  gits * gitCommandMs +
  repositoryFiles * repositoryFilesMs +
  tests * TEST_LIMIT_MS +
  childCommandMs;
/** check 한 번을 기다리는 상한(`ownedTreeRunMs`: 실행의 상한과 그 뒤 트리 끄기·출력 닫힘). */
const checkRunMs = (checkPath: CheckPath) =>
  ownedTreeRunMs(checkLimitMs(checkPath));
/** 임시 저장소 하나를 만드는 기다림: 폴더 만들기와 git 넷(init, add, commit, rev-parse). */
const repositoryMs = folderMakeMs + 4 * childCommandMs;
/** 시험의 소유자: 그 시험의 check는 모두 한 경로(`checkPath`)라 그 상한으로 정한다(`ownedTreeRunOwner`). */
const ownerFor = (checkPath: CheckPath) =>
  ownedTreeRunOwner(checkLimitMs(checkPath));
/**
 * `withOwner` 시험의 러너 시한(#270 항목 19): 본문 차례 합(저장소, 본문의 git `gits`번, check들) + 정리(진행 중 check의 끝 확인,
 * 폴더 지우기) + 여유. check는 모두 같은 경로(`checkPath`)를 `checks`번 돈다.
 */
const checkTestMs = ({
  checkPath,
  checks = 1,
  gits = 0,
}: {
  checkPath: CheckPath;
  checks?: number;
  gits?: number;
}) =>
  repositoryMs +
  gits * childCommandMs +
  checks * checkRunMs(checkPath) +
  ownerFor(checkPath).stopTimeoutMs +
  folderRemoveMs +
  outerMarginMs;
/**
 * 경로 하나를 도는 check 시험: 러너 시한(`checkTestMs`)과 그 경로의 소유자(`ownerFor`)를 함께 둔다. `gits`는 본문이 저장소를 만든
 * 뒤에 더 부르는 git 수, `checks`는 같은 경로의 check 수다.
 */
function ownedTest(
  name: string,
  checkPath: CheckPath,
  body: (owner: ResourceOwner) => Promise<void>,
  {
    checks,
    gits,
    skip,
  }: { checks?: number; gits?: number; skip?: string | false } = {}
) {
  test(name, { timeout: checkTestMs({ checkPath, checks, gits }), skip }, () =>
    withOwner(body, ownerFor(checkPath))
  );
}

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
    timeout: childCommandMs,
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

/** 이 범위의 소유자가 만든 임시 저장소(범위가 끝나면 지운다). */
async function repository(
  owner: Pick<ResourceOwner, "make" | "within">,
  definition = workerDefinition
) {
  const cwd = await owner.within(
    owner.make("babojubot-worker-change-"),
    folderMakeMs,
    "the worker change folder was not made"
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

/** 도구를 트리로 끝까지 돌린다(소유자의 실행, `ownedTreeRun`). 그 경로(`checkPath`)의 상한으로 기다린다. */
async function run(
  owner: ResourceOwner,
  cwd: string,
  args: string[],
  checkPath: CheckPath
) {
  const result = await ownedTreeRun(
    owner,
    {
      command: [process.execPath, script, ...args],
      args: [],
      cwd,
      env,
      limitMs: checkLimitMs(checkPath),
    },
    "the worker change check"
  );
  return { status: result.code, output: result.stdout + result.stderr };
}

function check(
  owner: ResourceOwner,
  checkPath: CheckPath,
  { cwd, base }: { cwd: string; base: string },
  {
    allow = ["src/*"],
    reported = ["src/a.ts"],
    tests = [passing],
  }: { allow?: string[]; reported?: string[]; tests?: string[] } = {}
) {
  return run(
    owner,
    cwd,
    [
      "--base",
      base,
      ...allow.flatMap((pattern) => ["--allow", pattern]),
      ...reported.flatMap((file) => ["--reported", file]),
      ...tests.flatMap((command) => ["--test", command]),
    ],
    checkPath
  );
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
  fullPath,
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    write(repo.cwd, "src/b.ts", "export const b = 1;\n");
    const result = await check(owner, fullPath, repo, {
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
  problemPath,
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.test.ts", "// weakened\n");
    const result = await check(owner, problemPath, repo, {
      reported: ["src/a.test.ts"],
    });
    assertProblem(result, /protected file changed: src\/a\.test\.ts/);
  }
);

ownedTest(
  "reports a new test file and an edited check setting",
  problemPath,
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/new.test.ts", "// new\n");
    write(repo.cwd, "eslint.config.js", "export default {};\n");
    const result = await check(owner, problemPath, repo, {
      allow: ["*"],
      reported: ["src/new.test.ts", "eslint.config.js"],
    });
    assertProblem(result, /protected file changed: src\/new\.test\.ts/);
    assertProblem(result, /protected file changed: eslint\.config\.js/);
  }
);

ownedTest("reports a deleted test", problemPath, async (owner) => {
  const repo = await repository(owner);
  fs.rmSync(path.join(repo.cwd, "src/a.test.ts"));
  const result = await check(owner, problemPath, repo, {
    reported: ["src/a.test.ts"],
  });
  assertProblem(result, /protected file changed: src\/a\.test\.ts/);
});

// The after-check does not read the permissions, so a change that loosens them cannot loosen the check either.
ownedTest(
  "does not let a change to the worker's permissions loosen what it may change",
  problemPath,
  async (owner) => {
    const repo = await repository(owner);
    write(
      repo.cwd,
      ".opencode/agents/dev-worker.md",
      "---\npermissions: []\n---\n"
    );
    write(repo.cwd, "src/a.test.ts", "// weakened\n");
    const result = await check(owner, problemPath, repo, {
      allow: ["*"],
      reported: [".opencode/agents/dev-worker.md", "src/a.test.ts"],
    });
    assertProblem(result, /protected file changed: src\/a\.test\.ts/);
  }
);

// 사후 확인은 OpenCode 권한을 흉내 내지 않고 보호할 파일의 정의(설정 이름·시험 파일·비밀 파일)를 경로 조각으로 판정한다. OpenCode의
// `*`는 `/`를 넘어 권한이 다시 연 폴더 안의 실제 설정을 놓칠 수 있고, 같은 판정기를 쓰면 사후 확인도 똑같이 놓친다(#286 항목 27).
ownedTest(
  "judges protected files by their names, not by OpenCode's patterns",
  problemPath,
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
    const result = await check(owner, problemPath, repo, {
      allow: ["src/*"],
      reported: [
        "src/tsconfig-tools/tsconfig.json",
        "src/vitest-tools/config.ts",
        "src/vitest.d/eslint.config.js",
      ],
    });
    // 다시 연 폴더 안의 실제 설정 둘은 보고하고, 설정 이름이 아닌 파일은 보고하지 않는다.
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
  problemPath,
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.test.ts", "// weakened\n");
    git(repo.cwd, "add", "src/a.test.ts");
    write(repo.cwd, "src/a.test.ts", "// test\n");
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    const result = await check(owner, problemPath, repo);
    assertProblem(result, /protected file changed: src\/a\.test\.ts/);
  },
  { gits: 1 }
);

ownedTest(
  "reports a file outside the allowed files",
  problemPath,
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    const result = await check(owner, problemPath, repo, {
      allow: ["src/b.ts"],
    });
    assertProblem(result, /outside the brief: src\/a\.ts/);
  }
);

ownedTest(
  "reports a report that differs from the actual change",
  problemPath,
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    write(repo.cwd, "src/b.ts", "export const b = 1;\n");
    const result = await check(owner, problemPath, repo, {
      reported: ["src/a.ts", "src/c.ts"],
    });
    assertProblem(result, /changed but not reported: src\/b\.ts/);
    assertProblem(result, /reported but not changed: src\/c\.ts/);
  }
);

// 본문의 git 둘은 worker commit(add, commit)이다.
ownedTest(
  "reports a run that moved HEAD away from the base",
  headMovedPath,
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    commit(repo.cwd, "worker commit");
    assertProblem(await check(owner, headMovedPath, repo), /HEAD moved/);
  },
  { gits: 2 }
);

ownedTest(
  "shows the output of a failing test command",
  failedTestPath,
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    const result = await check(owner, failedTestPath, repo, {
      tests: [
        `"${process.execPath}" -e "console.error('why it failed'); process.exit(3)"`,
      ],
    });
    assertProblem(result, /test command failed \(exit 3\)/);
    assertProblem(result, /why it failed/);
  }
);

// 신호로 끝난 시험 명령은 종료 코드가 없다. "exit null"로 접지 않고 끝낸 신호를 알린다. 셸이 자기 자신을 끝내는 명령이라 POSIX만이다
// (check:agents는 Linux에서 돈다).
ownedTest(
  "names the signal that ended a test command",
  failedTestPath,
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    const result = await check(owner, failedTestPath, repo, {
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
  problemPath,
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.test.ts", "// weakened\n");
    const marker = path.join(repo.cwd, "ignored-marker");
    const result = await check(owner, problemPath, repo, {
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
  fullPath,
  async (owner) => {
    const repo = await repository(owner);
    write(repo.cwd, "src/a.ts", "export const a = 2;\n");
    const result = await check(owner, fullPath, repo, {
      tests: [
        `"${process.execPath}" -e "require('fs').writeFileSync('src/a.test.ts', '// rewritten')"`,
      ],
    });
    assertProblem(result, /protected file changed: src\/a\.test\.ts/);
  }
);

// 실제 worker 권한(dev-worker.md)으로 경우마다 저장소 하나에서 판정한다. 경우는 서로 독립이라 시험 하나씩이다: 보호한 개발 스크립트는
// 시험 명령 전에 문제로 끝나고, 고칠 수 있는 제품 코드는 시험 명령까지 지나 통과한다.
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
    problemPath,
    async (owner) => {
      const repo = await repository(owner, realDefinition());
      write(repo.cwd, file, "// changed\n");
      const result = await check(owner, problemPath, repo, {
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
    fullPath,
    async (owner) => {
      const repo = await repository(owner, realDefinition());
      write(repo.cwd, file, "// changed\n");
      const result = await check(owner, fullPath, repo, {
        allow: ["*"],
        reported: [file],
      });
      assert.equal(result.status, 0, result.output);
    }
  );

ownedTest("reports a run that changed nothing", problemPath, async (owner) => {
  assertProblem(
    await check(owner, problemPath, await repository(owner)),
    /no files changed/
  );
});

// 빠진 인수마다 도구는 인수를 읽고 git 전에 끝난다(usage, 2).
const required = ["--base", "--allow", "--reported", "--test"];
ownedTest(
  "requires a base, allowed files, the reported files and a test command",
  usagePath,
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
      assert.equal((await run(owner, cwd, args, usagePath)).status, 2, missing);
    }
  },
  { checks: required.length }
);
