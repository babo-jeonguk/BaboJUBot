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
  withOwner,
} from "@babojubot/process/test-cleanup";
import { outerMarginMs } from "@babojubot/process/test-support";
import { fileListMs } from "./check-project.mjs";

const repository = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

function copyFromRepository(relative, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(path.join(repository, relative), destination);
}

/**
 * 검사기 한 번(check-project.mjs와 그것이 띄우는 git, 트리)의 상한: 파일 목록 git 한 번(`fileListMs`)과 도구 자기 몫(`childCommandMs`).
 * 검사기는 있는 로컬 링크마다 `git check-ignore`(`ignoreCheckMs`)를 부르지만, 이 시험들의 문서에는 있는 로컬 링크가 없다(깨진 링크는
 * 그 전에 실패한다).
 */
const checkerLimitMs = fileListMs + childCommandMs;
/** 시험의 소유자: 진행 중인 검사기의 끝 확인은 본문이 검사기를 기다리는 상한을 덮고, 폴더는 지우기의 이름 상한으로 지운다. */
const checkerOwner = ownedTreeRunOwner(checkerLimitMs);
/**
 * 시험의 러너 시한(#270 항목 19): 본문 차례 합(폴더 만들기, git `gits`번, 검사기 `runs`번) + 정리(진행 중인 검사기의 끝 확인, 폴더
 * 지우기) + 여유.
 */
const checkerTestMs = ({ gits, runs }) =>
  folderMakeMs +
  gits * childCommandMs +
  runs * ownedTreeRunMs(checkerLimitMs) +
  checkerOwner.stopTimeoutMs +
  folderRemoveMs +
  outerMarginMs;

/** 검사기를 트리로 끝까지 돌린다(git을 띄우므로 `ownedTreeRun`). */
function runCheckerOnce(owner, fixture) {
  return ownedTreeRun(
    owner,
    {
      command: [process.execPath, "scripts/check-project.mjs"],
      args: [],
      cwd: fixture,
      env: process.env,
      limitMs: checkerLimitMs,
    },
    "check-project.mjs"
  );
}

async function runChecker(owner, fixture) {
  const result = await runCheckerOnce(owner, fixture);
  assert.equal(result.code, 0, `${result.stdout}${result.stderr}`);
  return result.stdout;
}

async function runCheckerFailure(owner, fixture) {
  const result = await runCheckerOnce(owner, fixture);
  assert.notEqual(result.code, 0, "check-project.mjs unexpectedly succeeded");
  return { status: result.code, output: `${result.stdout}${result.stderr}` };
}

/** check-project.mjs를 돌릴 임시 저장소. 필수 파일과 스크립트를 넣고 저장소의 node_modules를 잇는다. */
async function createFixture(owner) {
  const fixture = await owner.within(
    owner.make("babojubot-check-project-"),
    folderMakeMs,
    "the check-project folder was not made"
  );
  for (const relative of [
    "scripts/check-project.mjs",
    "scripts/ignored-dot-folders.mjs",
    "scripts/markdown.mjs",
    ".agents/scripts/run-worker.ts",
    ".agents/scripts/worker-permissions.ts",
    ".opencode/agents/dev-worker.md",
  ])
    copyFromRepository(relative, path.join(fixture, relative));
  // 복사한 스크립트가 저장소의 Markdown 파서를 가져가도록 node_modules를 잇는다.
  fs.symlinkSync(
    path.join(repository, "node_modules"),
    path.join(fixture, "node_modules"),
    "junction"
  );
  fs.writeFileSync(
    path.join(fixture, ".gitignore"),
    ".worktrees/\nnode_modules\n"
  );
  fs.writeFileSync(path.join(fixture, "AGENTS.md"), "# AGENTS\n");
  fs.writeFileSync(path.join(fixture, "GLOSSARY.md"), "# GLOSSARY\n");
  fs.mkdirSync(path.join(fixture, "docs"), { recursive: true });
  fs.writeFileSync(path.join(fixture, "docs/features.md"), "# Features\n");
  return fixture;
}

test(
  "check-project checks Git's file list without scanning ignored worktrees",
  { timeout: checkerTestMs({ gits: 3, runs: 3 }) },
  async () => {
    await withOwner(async (owner) => {
      const fixture = await createFixture(owner);

      // Git이 무시하는 worktree의 깨진 문서·점 폴더 언급은 검사 대상이 아니다.
      fs.mkdirSync(path.join(fixture, ".worktrees/other"), { recursive: true });
      fs.writeFileSync(
        path.join(fixture, ".worktrees/other/broken.md"),
        "[missing](./missing.md)\n\n이 폴더는 `.worktrees/other/`에 있다.\n"
      );

      execFileSync("git", ["init"], {
        timeout: childCommandMs,
        killSignal: "SIGKILL",
        cwd: fixture,
        stdio: "ignore",
      });
      execFileSync("git", ["add", "."], {
        timeout: childCommandMs,
        killSignal: "SIGKILL",
        cwd: fixture,
        stdio: "ignore",
      });

      assert.match(await runChecker(owner, fixture), /Checked local links/);

      // 무시되지 않은 untracked 문서(공백 있는 이름)도 검사한다.
      fs.writeFileSync(
        path.join(fixture, "broken link.md"),
        "[missing](./missing.md)\n"
      );
      const untracked = await runCheckerFailure(owner, fixture);
      assert.notEqual(untracked.status, 0);
      assert.match(untracked.output, /Broken local link/);

      fs.rmSync(path.join(fixture, "broken link.md"));
      // index에 든 문서를 깨진 링크로 바꾸면 unstaged 수정도 읽어 실패한다.
      fs.writeFileSync(path.join(fixture, "docs/tracked.md"), "# Tracked\n");
      execFileSync("git", ["add", "docs/tracked.md"], {
        timeout: childCommandMs,
        killSignal: "SIGKILL",
        cwd: fixture,
        stdio: "ignore",
      });
      fs.writeFileSync(
        path.join(fixture, "docs/tracked.md"),
        "[missing](./missing.md)\n"
      );
      const tracked = await runCheckerFailure(owner, fixture);
      assert.notEqual(tracked.status, 0);
      assert.match(tracked.output, /Broken local link/);
    }, checkerOwner);
  }
);

test(
  "check-project reads links by CommonMark: reference definitions count, code does not",
  { timeout: checkerTestMs({ gits: 1, runs: 2 }) },
  async () => {
    await withOwner(async (owner) => {
      const fixture = await createFixture(owner);
      execFileSync("git", ["init"], {
        timeout: childCommandMs,
        killSignal: "SIGKILL",
        cwd: fixture,
        stdio: "ignore",
      });

      // 코드 블록·코드 스팬 안 글은 링크가 아니다(CommonMark §4.5·§6.1).
      fs.writeFileSync(
        path.join(fixture, "docs/code.md"),
        "```md\n[예시](./missing.md)\n```\n\n`[예시](./missing.md)`\n"
      );
      assert.match(await runChecker(owner, fixture), /Checked local links/);

      // 참조식 링크 정의(§4.7)는 링크다.
      fs.writeFileSync(
        path.join(fixture, "docs/reference.md"),
        "[예시][r]\n\n[r]: ./missing.md\n"
      );
      const reference = await runCheckerFailure(owner, fixture);
      assert.notEqual(reference.status, 0);
      assert.match(
        reference.output,
        /Broken local link .*docs\/reference\.md:3: \.\/missing\.md/
      );
    }, checkerOwner);
  }
);

// 문법이 태그로 읽지 못한 `<a/href=…>`를 건너뛰면 브라우저가 여는 링크를 검사하지 않는다. 판정할 수 없음으로 실패한다
// (#286 병합분 감사 항목 1).
test(
  "check-project fails on an HTML link it cannot read",
  { timeout: checkerTestMs({ gits: 1, runs: 1 }) },
  async () => {
    await withOwner(async (owner) => {
      const fixture = await createFixture(owner);
      execFileSync("git", ["init"], {
        timeout: childCommandMs,
        killSignal: "SIGKILL",
        cwd: fixture,
        stdio: "ignore",
      });
      fs.writeFileSync(
        path.join(fixture, "docs/html.md"),
        '<div>\n<a/href="./missing.md">예시</a>\n</div>\n'
      );
      const result = await runCheckerFailure(owner, fixture);
      assert.match(
        result.output,
        /Cannot tell where an HTML link points .*docs\/html\.md:2: /
      );
    }, checkerOwner);
  }
);
