// 새 JS 파일 금지(#270 PR 3b-1). 스크립트·시험·도구는 TypeScript로 쓴다. 바뀐 파일 목록(merge-base와의 `git diff`, 이름 바꾸기
// 포함)에서 새로 더해진 JS를 찾는다. JS를 TypeScript로 옮기기(이름 바꾸기)와 기존 JS 고치기·옮기기·지우기는 받는다. 예외 목록은 없다.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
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
import { field } from "../.agents/scripts/json-field.ts";
import { addedJavaScript, isJavaScript } from "./javascript-files.ts";

const script = fileURLToPath(new URL("./javascript-files.ts", import.meta.url));
const workflow = fileURLToPath(
  new URL("../.github/workflows/scaffold.yml", import.meta.url)
);

/** `git diff -z --name-status --find-renames`의 출력 모양: 상태와 경로(이름 바꾸기·복사는 원래 경로와 새 경로)를 NUL로 잇는다. */
const diff = (...entries: string[][]) =>
  entries.map((fields) => `${fields.join("\0")}\0`).join("");

/** 명령에 바뀐 파일 목록을 표준 입력으로 준다. */
const check = (input: string) => {
  const result = spawnSync(process.execPath, [script], {
    input,
    encoding: "utf8",
    timeout: childCommandMs,
    killSignal: "SIGKILL",
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  return result;
};

test("JavaScript is every format TypeScript reads as JavaScript", () => {
  assert.deepEqual(
    [
      "a.js",
      "a.jsx",
      "a.mjs",
      "a.cjs",
      "a.ts",
      "a.tsx",
      "a.mts",
      "a.cts",
      "a.d.ts",
      "a.json",
      "a.md",
    ].filter(isJavaScript),
    ["a.js", "a.jsx", "a.mjs", "a.cjs"]
  );
});

test("a JavaScript file that is added, copied or renamed from another format is new JavaScript", () => {
  assert.deepEqual(
    addedJavaScript(
      diff(
        ["A", "scripts/new.mjs"],
        ["C75", "scripts/old.mjs", "scripts/copy.mjs"],
        ["R90", "scripts/typed.ts", "scripts/back.mjs"],
        ["A", "apps/web/e2e/support/server.cjs"],
        ["A", "scripts/new.ts"]
      )
    ),
    [
      "scripts/new.mjs",
      "scripts/copy.mjs",
      "scripts/back.mjs",
      "apps/web/e2e/support/server.cjs",
    ]
  );
});

test("moving JavaScript to TypeScript and editing, moving or deleting existing JavaScript add none", () => {
  assert.deepEqual(
    addedJavaScript(
      diff(
        [
          "R080",
          ".agents/scripts/run-worker.mjs",
          ".agents/scripts/run-worker.ts",
        ],
        ["M", "scripts/gh-post.mjs"],
        ["R100", "scripts/a.mjs", "scripts/live/a.mjs"],
        ["D", "scripts/old.mjs"],
        ["T", "scripts/link.mjs"]
      )
    ),
    []
  );
  assert.deepEqual(addedJavaScript(""), []);
});

test("the command names each new JavaScript file and fails, and passes when there is none", () => {
  const refused = check(
    diff(["A", "scripts/new.mjs"], ["A", "a folder/b.cjs"], ["A", "c.ts"])
  );
  assert.equal(refused.status, 1, refused.stderr);
  assert.deepEqual(
    refused.stdout
      .split("\n")
      .filter((line) => line.startsWith("::error"))
      .map((line) => line.slice(0, line.indexOf("::", 2))),
    ["::error file=scripts/new.mjs", "::error file=a folder/b.cjs"]
  );
  assert.match(refused.stdout, /TypeScript/);

  const passed = check(diff(["M", "scripts/gh-post.mjs"], ["A", "c.ts"]));
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(passed.stdout, "");
});

// CI는 바뀐 파일을 고르는 job(changes)에서 같은 기준으로 본다: pull request는 base와의 merge-base, push는 앞 push와의 merge-base다.
// 이벤트가 기준을 주지 않는 실행(수동 실행, 첫 push)도 건너뛰지 않고 main과의 merge-base로 보며, main이 없으면 실패한다(#285 리뷰
// SPEC-1). 그 job은 타입을 지우고 .ts를 바로 돌리는 Node 24를 준비한다. 단계의 셸 스크립트를 임시 저장소에서 GitHub과 같은 셸
// 옵션으로 실제로 돌린다.
const changesJob = () => {
  const jobs = field(parse(readFileSync(workflow, "utf8")), "jobs");
  return field(jobs, "changes");
};

test("the job that picks the changes prepares Node 24", () => {
  const steps = field(changesJob(), "steps");
  assert.ok(Array.isArray(steps), "no changes steps");
  assert.ok(
    steps.some(
      (step) =>
        /^actions\/setup-node@/.test(String(field(step, "uses"))) &&
        field(field(step, "with"), "node-version") === "24"
    ),
    "the changes job does not set up Node 24"
  );
});

/** changes job의 바뀐 파일 단계(id: diff) 스크립트. */
function diffStep() {
  const steps = field(changesJob(), "steps");
  assert.ok(Array.isArray(steps), "no changes steps");
  const step = steps.find((each) => field(each, "id") === "diff");
  const run = field(step, "run");
  assert.equal(typeof run, "string", "no diff step");
  return String(run);
}

/** 임시 저장소: 검사 스크립트를 두고 기준 commit을 만든다. `main`이면 origin/main을 그 commit에 둔다. */
async function changesRepository(
  owner: ResourceOwner,
  { main }: { main: boolean }
) {
  const cwd = await owner.within(
    owner.make("babojubot-changes-step-"),
    folderMakeMs,
    "the babojubot-changes-step folder was not made"
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: childCommandMs,
      killSignal: "SIGKILL",
      env: gitEnvironment,
    }).trim();
  mkdirSync(path.join(cwd, "scripts"));
  for (const file of [
    "ci-changes.mjs",
    "javascript-files.ts",
    "test-files.mjs",
  ])
    copyFileSync(
      fileURLToPath(new URL(`./${file}`, import.meta.url)),
      path.join(cwd, "scripts", file)
    );
  writeFileSync(path.join(cwd, "package.json"), '{ "type": "module" }\n');
  git("init", "-q");
  const commit = (message: string) => {
    git("add", "--all");
    git(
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
    return git("rev-parse", "HEAD");
  };
  const base = commit("base");
  if (main) git("update-ref", "refs/remotes/origin/main", base);
  return {
    cwd,
    base,
    /** 파일 하나를 더한 commit을 만든다. */
    add: (file: string) => {
      writeFileSync(path.join(cwd, file), "export const a = 1;\n");
      return commit(`add ${file}`);
    },
  };
}

// Git hook이 GIT_DIR 같은 변수를 두면 임시 저장소 대신 실제 저장소를 본다.
const gitEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))
);

/**
 * 단계 한 번(bash와 그것이 띄우는 git·node, 트리)의 상한. 셸 단계라 안에 이름 있는 상한이 없어 차례로 거치는 단계마다
 * `childCommandMs`를 더한다. 가장 긴 길은 기준 확인(git cat-file), 분류(node ci-changes.mjs), main 찾기(git rev-parse), 새 JS
 * 판정(git diff | node javascript-files.ts)의 넷이다. 파이프의 프로그램들은 함께 돌아 한 단계로 센다. 여기에 bash 자기 몫을 더한다.
 */
const diffStepLimitMs = 4 * childCommandMs + childCommandMs;
/** 기준 저장소를 만드는 git 횟수: init과 첫 commit(add·commit·rev-parse). `main`이면 update-ref가 하나 더 든다. */
const repositoryGits = (main: boolean) => 4 + (main ? 1 : 0);
/** 파일 하나를 더한 commit의 git 횟수(add·commit·rev-parse). */
const addGits = 3;
/** 단계 시험의 소유자: 진행 중인 단계의 끝 확인은 본문이 단계를 기다리는 상한을 덮고, 폴더는 지우기의 이름 상한으로 지운다. */
const stepOwner = ownedTreeRunOwner(diffStepLimitMs);
/**
 * 단계 시험의 러너 시한(#270 항목 19): 본문 차례 합(폴더 만들기, git `gits`번, 단계 `runs`번) + 정리(진행 중인 단계의 끝 확인,
 * 폴더 지우기) + 여유.
 */
const stepTestMs = ({ gits, runs }: { gits: number; runs: number }) =>
  folderMakeMs +
  gits * childCommandMs +
  runs * ownedTreeRunMs(diffStepLimitMs) +
  stepOwner.stopTimeoutMs +
  folderRemoveMs +
  outerMarginMs;

/** 단계를 GitHub처럼(bash --noprofile --norc -eo pipefail) 돌린다. 단계는 git·node를 띄우므로 트리로 끝까지 돌린다. */
async function runDiffStep(
  owner: ResourceOwner,
  cwd: string,
  base: string | undefined
) {
  const output = path.join(cwd, "github-output");
  writeFileSync(output, "");
  const result = await ownedTreeRun(
    owner,
    {
      command: ["bash"],
      args: ["--noprofile", "--norc", "-eo", "pipefail", "-c", diffStep()],
      cwd,
      env: {
        ...gitEnvironment,
        GITHUB_OUTPUT: output,
        ...(base === undefined ? {} : { BASE: base }),
      },
      limitMs: diffStepLimitMs,
    },
    "the changes step"
  );
  return {
    ...result,
    status: result.code,
    outputs: readFileSync(output, "utf8"),
  };
}

const bashOnly =
  process.platform === "win32" ? "the CI step is a bash script" : false;

test(
  "the changes step refuses new JavaScript against the base the event gives",
  {
    skip: bashOnly,
    timeout: stepTestMs({ gits: repositoryGits(false) + 2 * addGits, runs: 2 }),
  },
  () =>
    withOwner(async (owner) => {
      // 분류도 NUL 구분 목록을 받는다(scripts/ci-changes.mjs).
      assert.match(
        diffStep(),
        /git diff -z --name-only "\$BASE" HEAD \| node scripts\/ci-changes\.mjs/
      );
      const repo = await changesRepository(owner, { main: false });
      repo.add("typed.ts");
      const passed = await runDiffStep(owner, repo.cwd, repo.base);
      assert.equal(passed.status, 0, passed.stdout + passed.stderr);
      assert.match(passed.outputs, /^code=true$/m);

      repo.add("new.mjs");
      const refused = await runDiffStep(owner, repo.cwd, repo.base);
      assert.equal(refused.status, 1, refused.stdout + refused.stderr);
      assert.match(refused.stdout, /^::error file=new\.mjs::/m);
    }, stepOwner)
);

test(
  "the changes step compares a run without a base (manual, first push) with main",
  {
    skip: bashOnly,
    timeout: stepTestMs({ gits: repositoryGits(true) + addGits, runs: 4 }),
  },
  () =>
    withOwner(async (owner) => {
      const repo = await changesRepository(owner, { main: true });
      repo.add("new.mjs");
      for (const base of [
        undefined,
        "",
        "0000000000000000000000000000000000000000",
        "1234567890123456789012345678901234567890",
      ]) {
        const refused = await runDiffStep(owner, repo.cwd, base);
        assert.equal(
          refused.status,
          1,
          `${base}: ${refused.stdout}${refused.stderr}`
        );
        assert.match(refused.stdout, /^::error file=new\.mjs::/m, `${base}`);
        // 기준이 없으면 모든 검사를 돈다.
        assert.match(refused.outputs, /^code=true\nfiles=true$/m, `${base}`);
      }
    }, stepOwner)
);

test(
  "the changes step fails when a run without a base has no main to compare with",
  {
    skip: bashOnly,
    timeout: stepTestMs({ gits: repositoryGits(false) + addGits, runs: 1 }),
  },
  () =>
    withOwner(async (owner) => {
      const repo = await changesRepository(owner, { main: false });
      repo.add("typed.ts");
      const result = await runDiffStep(owner, repo.cwd, undefined);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout, /^::error::no base to check new JavaScript/m);
    }, stepOwner)
);
