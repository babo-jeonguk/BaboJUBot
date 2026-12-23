import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import "@babojubot/process/launcher-setup-node";
import { ownedTest } from "@babojubot/process/owned-test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import {
  advance,
  chooseBase,
  startState,
  verifiedRef,
  type Base,
  type GitPlace,
  type Hold,
  type Start,
} from "./verify-base.ts";

const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))
);

function write(cwd: string, file: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), content);
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: stageTierMs.step,
    killSignal: "SIGKILL",
  }).trim();
}

type Repo = {
  cwd: string;
  git: GitPlace;
  commit: (message: string) => string;
};

async function initRepository(owner: TieredOwner): Promise<Repo> {
  const cwd = await owner.within(
    owner.make("babojubot-base-"),
    "SCRIPT_TEST_FOLDER"
  );
  const commit = (message: string) => {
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
    return git(cwd, "rev-parse", "HEAD");
  };
  git(cwd, "init", "-q");
  return { cwd, git: { root: cwd, env }, commit };
}

async function twoCommitRepository(owner: TieredOwner) {
  const repo = await initRepository(owner);
  write(repo.cwd, "tracked.txt", "one\n");
  const old = repo.commit("old");
  write(repo.cwd, "tracked.txt", "two\n");
  const head = repo.commit("head");
  return { ...repo, old, head };
}

const verifiedAt = (repo: Repo) =>
  git(repo.cwd, "for-each-ref", "--format=%(objectname)", verifiedRef);

function checkHeld(
  repo: Repo,
  start: Start,
  outcome: { dryRun: boolean; passed: boolean },
  reason: Hold,
  old: string
) {
  assert.equal(verifiedAt(repo), "");
  assert.deepEqual(advance(repo.git, start, outcome), {
    code: "HELD",
    reason,
  });
  assert.equal(verifiedAt(repo), "");
  git(repo.cwd, "update-ref", verifiedRef, old);
  assert.deepEqual(advance(repo.git, start, outcome), {
    code: "HELD",
    reason,
  });
  assert.equal(verifiedAt(repo), old);
}

ownedTest(
  "chooseBase compares with origin/main when no verified ref exists",
  "process",
  async (owner) => {
    const repo = await initRepository(owner);
    write(repo.cwd, "base.txt", "base\n");
    const main = repo.commit("base");
    git(repo.cwd, "update-ref", "refs/remotes/origin/main", main);
    write(repo.cwd, "next.txt", "next\n");
    const head = repo.commit("next");
    assert.equal(git(repo.cwd, "rev-parse", "HEAD"), head);
    assert.deepEqual(chooseBase(repo.git, undefined), {
      commit: main,
      source: "merge-base",
    });
  }
);

ownedTest(
  "chooseBase uses the verified ref when it is an ancestor of HEAD",
  "process",
  async (owner) => {
    const repo = await initRepository(owner);
    write(repo.cwd, "base.txt", "base\n");
    const base = repo.commit("base");
    write(repo.cwd, "ref.txt", "ref\n");
    const ref = repo.commit("ref");
    git(repo.cwd, "update-ref", verifiedRef, ref);
    write(repo.cwd, "next.txt", "next\n");
    const head = repo.commit("next");
    git(repo.cwd, "update-ref", "refs/remotes/origin/main", head);
    assert.deepEqual(chooseBase(repo.git, undefined), {
      commit: ref,
      source: "ref",
    });
    assert.notEqual(base, head);
  }
);

ownedTest(
  "chooseBase falls back to merge-base when the verified ref is not an ancestor",
  "process",
  async (owner) => {
    const repo = await initRepository(owner);
    write(repo.cwd, "base.txt", "base\n");
    const base = repo.commit("base");
    git(repo.cwd, "update-ref", "refs/remotes/origin/main", base);
    write(repo.cwd, "ref.txt", "ref\n");
    const ref = repo.commit("ref");
    git(repo.cwd, "update-ref", verifiedRef, ref);
    git(
      repo.cwd,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--amend",
      "--allow-empty",
      "-qm",
      "amended"
    );
    assert.notEqual(git(repo.cwd, "rev-parse", "HEAD"), ref);
    assert.deepEqual(chooseBase(repo.git, undefined), {
      commit: base,
      source: "merge-base",
    });
  }
);

ownedTest(
  "chooseBase uses the option even when a verified ref exists",
  "process",
  async (owner) => {
    const repo = await initRepository(owner);
    write(repo.cwd, "base.txt", "base\n");
    const option = repo.commit("option");
    git(repo.cwd, "update-ref", "refs/remotes/origin/main", option);
    write(repo.cwd, "next.txt", "next\n");
    const head = repo.commit("head");
    git(repo.cwd, "update-ref", verifiedRef, head);
    assert.deepEqual(chooseBase(repo.git, option), {
      commit: option,
      source: "option",
    });
  }
);

ownedTest(
  "chooseBase returns the common ancestor for a divergent option commit",
  "process",
  async (owner) => {
    const repo = await initRepository(owner);
    write(repo.cwd, "base.txt", "base\n");
    const base = repo.commit("base");
    git(repo.cwd, "checkout", "-q", "-b", "other", base);
    write(repo.cwd, "other.txt", "other\n");
    const other = repo.commit("other");
    git(repo.cwd, "checkout", "-q", "-b", "topic", base);
    write(repo.cwd, "topic.txt", "topic\n");
    const head = repo.commit("topic");
    assert.notEqual(head, other);
    assert.deepEqual(chooseBase(repo.git, other), {
      commit: base,
      source: "option",
    });
  }
);

ownedTest(
  "chooseBase keeps the old verified ref after merging origin/main into its branch",
  "process",
  async (owner) => {
    const repo = await initRepository(owner);
    write(repo.cwd, "base.txt", "base\n");
    const base = repo.commit("base");
    write(repo.cwd, "main.txt", "main\n");
    const main = repo.commit("main");
    git(repo.cwd, "update-ref", "refs/remotes/origin/main", main);
    git(repo.cwd, "checkout", "-q", "-b", "feature", base);
    write(repo.cwd, "feature.txt", "feature\n");
    const ref = repo.commit("feature");
    git(repo.cwd, "update-ref", verifiedRef, ref);
    git(
      repo.cwd,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "core.hooksPath=/dev/null",
      "merge",
      "--no-edit",
      "-q",
      "origin/main"
    );
    assert.notEqual(git(repo.cwd, "rev-parse", "HEAD"), ref);
    assert.deepEqual(chooseBase(repo.git, undefined), {
      commit: ref,
      source: "ref",
    });
  }
);

ownedTest(
  "advance records the verified ref at HEAD when clean and passed",
  "process",
  async (owner) => {
    const repo = await twoCommitRepository(owner);
    const base: Base = { commit: repo.head, source: "merge-base" };
    const start = startState(repo.git, base);
    assert.deepEqual(start, { head: repo.head, clean: true, base });
    assert.equal(verifiedAt(repo), "");
    assert.deepEqual(
      advance(repo.git, start, { dryRun: false, passed: true }),
      {
        code: "ADVANCED",
        commit: repo.head,
      }
    );
    assert.equal(verifiedAt(repo), repo.head);
    git(repo.cwd, "update-ref", verifiedRef, repo.old);
    assert.deepEqual(
      advance(repo.git, start, { dryRun: false, passed: true }),
      {
        code: "ADVANCED",
        commit: repo.head,
      }
    );
    assert.equal(verifiedAt(repo), repo.head);
  }
);

ownedTest(
  "advance holds for dry runs without touching the ref",
  "process",
  async (owner) => {
    const repo = await twoCommitRepository(owner);
    const start = startState(repo.git, {
      commit: repo.head,
      source: "merge-base",
    });
    checkHeld(
      repo,
      start,
      { dryRun: true, passed: false },
      "DRY_RUN",
      repo.old
    );
  }
);

ownedTest(
  "advance holds for an option base without touching the ref",
  "process",
  async (owner) => {
    const repo = await twoCommitRepository(owner);
    const start = startState(repo.git, {
      commit: repo.head,
      source: "option",
    });
    checkHeld(
      repo,
      start,
      { dryRun: false, passed: true },
      "BASE_OPTION",
      repo.old
    );
  }
);

ownedTest(
  "advance holds when the start has an untracked file",
  "process",
  async (owner) => {
    const repo = await twoCommitRepository(owner);
    write(repo.cwd, "untracked.txt", "untracked\n");
    const start = startState(repo.git, {
      commit: repo.head,
      source: "merge-base",
    });
    assert.equal(start.clean, false);
    checkHeld(
      repo,
      start,
      { dryRun: false, passed: true },
      "DIRTY_AT_START",
      repo.old
    );
  }
);

ownedTest("advance holds when the checks failed", "process", async (owner) => {
  const repo = await twoCommitRepository(owner);
  const start = startState(repo.git, {
    commit: repo.head,
    source: "merge-base",
  });
  checkHeld(repo, start, { dryRun: false, passed: false }, "FAILED", repo.old);
});

ownedTest(
  "advance holds when HEAD moved after start",
  "process",
  async (owner) => {
    const repo = await twoCommitRepository(owner);
    const start = startState(repo.git, {
      commit: repo.head,
      source: "merge-base",
    });
    write(repo.cwd, "moved.txt", "moved\n");
    const moved = repo.commit("moved");
    assert.notEqual(moved, repo.head);
    checkHeld(
      repo,
      start,
      { dryRun: false, passed: true },
      "HEAD_MOVED",
      repo.old
    );
  }
);

ownedTest(
  "advance holds when the tree is dirty after the checks",
  "process",
  async (owner) => {
    const repo = await twoCommitRepository(owner);
    const start = startState(repo.git, {
      commit: repo.head,
      source: "merge-base",
    });
    write(repo.cwd, "tracked.txt", "changed\n");
    checkHeld(
      repo,
      start,
      { dryRun: false, passed: true },
      "DIRTY_AT_END",
      repo.old
    );
  }
);
