import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import "@babojubot/process/launcher-setup-node";
import { ownedTest } from "@babojubot/process/owned-test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { type GitFixture, gitRepository } from "./git-fixture.ts";
import {
  advance,
  chooseBase,
  startState,
  verifiedRef,
  type Base,
  type Hold,
  type Start,
} from "./verify-base.ts";

function write(cwd: string, file: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), content);
}

type Repo = { cwd: string; git: GitFixture };

async function initRepository(owner: TieredOwner): Promise<Repo> {
  const cwd = await owner.within(
    owner.make("babojubot-base-"),
    "SCRIPT_TEST_FOLDER"
  );
  return { cwd, git: gitRepository(cwd) };
}

async function twoCommitRepository(owner: TieredOwner) {
  const repo = await initRepository(owner);
  write(repo.cwd, "tracked.txt", "one\n");
  const old = repo.git.commit("old");
  write(repo.cwd, "tracked.txt", "two\n");
  const head = repo.git.commit("head");
  return { ...repo, old, head };
}

const verifiedAt = (repo: Repo) => repo.git.refCommit(verifiedRef);

function checkHeld(
  repo: Repo,
  start: Start,
  outcome: { dryRun: boolean; passed: boolean },
  reason: Hold,
  old: string
) {
  assert.equal(verifiedAt(repo), "");
  assert.deepEqual(advance(repo.git.place, start, outcome), {
    code: "HELD",
    reason,
  });
  assert.equal(verifiedAt(repo), "");
  repo.git.setRef(verifiedRef, old);
  assert.deepEqual(advance(repo.git.place, start, outcome), {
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
    const main = repo.git.commit("base");
    repo.git.setRef("refs/remotes/origin/main", main);
    write(repo.cwd, "next.txt", "next\n");
    const head = repo.git.commit("next");
    assert.equal(repo.git.head(), head);
    assert.deepEqual(chooseBase(repo.git.place, undefined), {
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
    const base = repo.git.commit("base");
    write(repo.cwd, "ref.txt", "ref\n");
    const ref = repo.git.commit("ref");
    repo.git.setRef(verifiedRef, ref);
    write(repo.cwd, "next.txt", "next\n");
    const head = repo.git.commit("next");
    repo.git.setRef("refs/remotes/origin/main", head);
    assert.deepEqual(chooseBase(repo.git.place, undefined), {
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
    const base = repo.git.commit("base");
    repo.git.setRef("refs/remotes/origin/main", base);
    write(repo.cwd, "ref.txt", "ref\n");
    const ref = repo.git.commit("ref");
    repo.git.setRef(verifiedRef, ref);
    repo.git.amend("amended");
    assert.notEqual(repo.git.head(), ref);
    assert.deepEqual(chooseBase(repo.git.place, undefined), {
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
    const option = repo.git.commit("option");
    repo.git.setRef("refs/remotes/origin/main", option);
    write(repo.cwd, "next.txt", "next\n");
    const head = repo.git.commit("head");
    repo.git.setRef(verifiedRef, head);
    assert.deepEqual(chooseBase(repo.git.place, option), {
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
    const base = repo.git.commit("base");
    repo.git.switchToNew("other", base);
    write(repo.cwd, "other.txt", "other\n");
    const other = repo.git.commit("other");
    repo.git.switchToNew("topic", base);
    write(repo.cwd, "topic.txt", "topic\n");
    const head = repo.git.commit("topic");
    assert.notEqual(head, other);
    assert.deepEqual(chooseBase(repo.git.place, other), {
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
    const base = repo.git.commit("base");
    write(repo.cwd, "main.txt", "main\n");
    const main = repo.git.commit("main");
    repo.git.setRef("refs/remotes/origin/main", main);
    repo.git.switchToNew("feature", base);
    write(repo.cwd, "feature.txt", "feature\n");
    const ref = repo.git.commit("feature");
    repo.git.setRef(verifiedRef, ref);
    repo.git.merge("origin/main");
    assert.notEqual(repo.git.head(), ref);
    assert.deepEqual(chooseBase(repo.git.place, undefined), {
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
    const start = startState(repo.git.place, base);
    assert.deepEqual(start, { head: repo.head, clean: true, base });
    assert.equal(verifiedAt(repo), "");
    assert.deepEqual(
      advance(repo.git.place, start, { dryRun: false, passed: true }),
      {
        code: "ADVANCED",
        commit: repo.head,
      }
    );
    assert.equal(verifiedAt(repo), repo.head);
    repo.git.setRef(verifiedRef, repo.old);
    assert.deepEqual(
      advance(repo.git.place, start, { dryRun: false, passed: true }),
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
    const start = startState(repo.git.place, {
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
    const start = startState(repo.git.place, {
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
    const start = startState(repo.git.place, {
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
  const start = startState(repo.git.place, {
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
    const start = startState(repo.git.place, {
      commit: repo.head,
      source: "merge-base",
    });
    write(repo.cwd, "moved.txt", "moved\n");
    const moved = repo.git.commit("moved");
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
    const start = startState(repo.git.place, {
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
