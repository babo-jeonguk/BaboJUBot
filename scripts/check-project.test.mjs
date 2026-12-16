import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "@babojubot/process/launcher-setup-node";
import { ownedTest } from "@babojubot/process/owned-test";
import { ownedTreeRun } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";

const repository = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

function copyFromRepository(relative, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(path.join(repository, relative), destination);
}

/** @param {import("@babojubot/process/test-cleanup").TieredOwner} owner */
function runCheckerOnce(owner, fixture) {
  return ownedTreeRun(
    owner,
    {
      command: [process.execPath, "scripts/check-project.mjs"],
      args: [],
      cwd: fixture,
      env: process.env,
      limitMs: stageTierMs.step,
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

async function createFixture(owner) {
  const fixture = await owner.within(
    owner.make("babojubot-check-project-"),
    "SCRIPT_TEST_FOLDER"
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

ownedTest(
  "check-project checks Git's file list without scanning ignored worktrees",
  "process",
  async (owner) => {
    const fixture = await createFixture(owner);

    fs.mkdirSync(path.join(fixture, ".worktrees/other"), { recursive: true });
    fs.writeFileSync(
      path.join(fixture, ".worktrees/other/broken.md"),
      "[missing](./missing.md)\n\n이 폴더는 `.worktrees/other/`에 있다.\n"
    );

    execFileSync("git", ["init"], {
      timeout: stageTierMs.step,
      killSignal: "SIGKILL",
      cwd: fixture,
      stdio: "ignore",
    });
    execFileSync("git", ["add", "."], {
      timeout: stageTierMs.step,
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
      timeout: stageTierMs.step,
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
  }
);

ownedTest(
  "check-project reads links by CommonMark: reference definitions count, code does not",
  "process",
  async (owner) => {
    const fixture = await createFixture(owner);
    execFileSync("git", ["init"], {
      timeout: stageTierMs.step,
      killSignal: "SIGKILL",
      cwd: fixture,
      stdio: "ignore",
    });

    fs.writeFileSync(
      path.join(fixture, "docs/code.md"),
      "```md\n[예시](./missing.md)\n```\n\n`[예시](./missing.md)`\n"
    );
    assert.match(await runChecker(owner, fixture), /Checked local links/);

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
  }
);

// Markdown 파서가 태그로 읽지 못하는 `<a/href=…>`도 브라우저는 링크로 연다.
ownedTest(
  "check-project fails on an HTML link it cannot read",
  "process",
  async (owner) => {
    const fixture = await createFixture(owner);
    execFileSync("git", ["init"], {
      timeout: stageTierMs.step,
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
  }
);
