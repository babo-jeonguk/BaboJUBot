import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import "@babojubot/process/launcher-setup-node";
import { needs, ownedTest } from "@babojubot/process/owned-test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import {
  addedFiles,
  changedFiles,
  checkoutRoot,
  commitOf,
  GitFailure,
  type GitFailureDetail,
  headCommit,
  headContains,
  ignoredPaths,
  ignores,
  indexEntries,
  nameChanges,
  originContains,
  originUrl,
  readNameChanges,
  readPaths,
  refCommit,
  repositoryFiles,
  stagedFiles,
  trackedFiles,
  untrackedFiles,
} from "./git.ts";
import { gitEnvironment, gitRepository } from "./git-fixture.ts";

const folder = (owner: TieredOwner) =>
  owner.within(owner.make("babojubot-git-"), "SCRIPT_TEST_FOLDER");

function write(root: string, file: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

function failureOf(ask: () => unknown): GitFailure {
  try {
    ask();
  } catch (error) {
    if (error instanceof GitFailure) return error;
    throw error;
  }
  return assert.fail("git answered");
}

const unread = (ask: () => unknown): GitFailureDetail => failureOf(ask).detail;

test("a list of paths is read as a whole or refused", () => {
  assert.deepEqual(readPaths(Buffer.from("")), []);
  assert.deepEqual(readPaths(Buffer.from('a b\0새\n줄\0"q"\0')), [
    "a b",
    "새\n줄",
    '"q"',
  ]);
  const code = "GIT_OUTPUT_UNREAD";
  assert.deepEqual(
    unread(() => readPaths(Buffer.from("a\0b"))),
    { code, problem: "NO_FINAL_NUL" }
  );
  assert.deepEqual(
    unread(() => readPaths(Buffer.from("a\0\0b\0"))),
    { code, problem: "EMPTY_FIELD" }
  );
  const refused = failureOf(() => readPaths(Buffer.from([0x61, 0xff, 0])));
  assert.deepEqual(refused.detail, { code, problem: "NOT_UTF8" });
  assert.ok(refused.cause instanceof TypeError);
});

test("a name-status list is read by its letters or refused", () => {
  const read = (...fields: string[]) =>
    readNameChanges(Buffer.from(fields.map((each) => `${each}\0`).join("")));
  assert.deepEqual(
    read("A", "a", "R090", "b", "c", "C75", "d", "e", "M", "f", "D", "A"),
    [
      { kind: "added", path: "a" },
      { kind: "renamed", from: "b", path: "c" },
      { kind: "copied", from: "d", path: "e" },
      { kind: "other", path: "f" },
      { kind: "other", path: "A" },
    ]
  );
  const code = "GIT_OUTPUT_UNREAD";
  assert.deepEqual(
    unread(() => read("Z", "a")),
    { code, problem: "UNKNOWN_STATUS", field: "Z" }
  );
  assert.deepEqual(
    unread(() => read("A")),
    { code, problem: "NO_PATH", field: "A" }
  );
  assert.deepEqual(
    unread(() => read("R100", "a")),
    { code, problem: "NO_PATH", field: "R100" }
  );
});

const oddNames = ["a b.ts", 'quote"d.ts', "tab\tname.ts", "새\n줄.ts"];

ownedTest(
  "every file list gives the names as they are on disk",
  "process",
  async (owner) => {
    const root = await folder(owner);
    const git = gitRepository(root);
    for (const name of [...oddNames, "gone.ts"]) write(root, name, "1\n");
    write(root, ".gitignore", "ignored/\n");
    const base = git.commit("base");
    write(root, "ignored/x.ts", "1\n");
    fs.rmSync(path.join(root, "gone.ts"));
    write(root, "새 파일.ts", "2\n");

    const kept = [".gitignore", ...oddNames].sort();
    assert.deepEqual(trackedFiles(git.place).sort(), kept);
    assert.deepEqual(untrackedFiles(git.place), ["새 파일.ts"]);
    assert.deepEqual(
      repositoryFiles(git.place).sort(),
      [...kept, "gone.ts", "새 파일.ts"].sort()
    );
    assert.deepEqual(
      indexEntries(git.place)
        .map((entry) => ("path" in entry ? entry.path : entry))
        .sort(),
      kept
    );

    for (const name of oddNames) write(root, name, "2\n");
    assert.deepEqual(
      changedFiles(git.place, base).sort(),
      [...oddNames, "gone.ts"].sort()
    );
    assert.deepEqual(ignores(git.place, "ignored/x.ts"), true);
    assert.deepEqual(ignores(git.place, "a b.ts"), false);
  },
  needs("quotes-in-file-names")
);

ownedTest(
  "ignored paths are asked at once and answered as one by one",
  "process",
  async (owner) => {
    const root = await folder(owner);
    const git = gitRepository(root);
    write(root, ".gitignore", "ignored/\n*.log\n");
    write(root, "kept.log", "1\n");
    git.add();
    const odd = " 새\n줄 -a.log ";
    const paths = [
      "a.ts",
      "ignored/x.ts",
      "kept.log",
      path.join(root, "ignored/y.ts"),
      `ignored/${odd}`,
      odd,
      "--stdin",
      "a.ts",
    ];
    assert.deepEqual(
      [...ignoredPaths(git.place, paths)],
      [...new Set(paths)].filter((each) => ignores(git.place, each))
    );
    assert.equal(ignoredPaths(git.place, paths).size, 4);
    assert.equal(ignoredPaths(git.place, ["a.ts"]).size, 0);
    assert.equal(ignoredPaths(git.place, []).size, 0);
    const { detail } = failureOf(() =>
      ignoredPaths(git.place, ["ignored/x.ts", path.dirname(root)])
    );
    assert.ok(detail.code === "GIT_FAILED", detail.code);
    assert.equal(detail.status, 128);
  },
  needs("quotes-in-file-names")
);

ownedTest(
  "an answer about ignored paths that does not fit its exit code or question is refused",
  "process",
  async (owner) => {
    const root = await folder(owner);
    const code = "GIT_OUTPUT_UNREAD";
    for (const [body, detail] of [
      ["exit 0", { code, problem: "STATUS_MISMATCH", field: "0" }],
      [
        "printf 'a\\0'; exit 1",
        { code, problem: "STATUS_MISMATCH", field: "1" },
      ],
      ["printf 'b\\0'", { code, problem: "UNASKED_PATH", field: "b" }],
      ["printf 'a'", { code, problem: "NO_FINAL_NUL" }],
    ] as const)
      assert.deepEqual(
        unread(() =>
          ignoredPaths(fakeGit(root, `cat >/dev/null; ${body}`), ["a"])
        ),
        detail
      );
  },
  needs("posix-shell")
);

ownedTest(
  "a staged edit that the tree no longer shows is only in the staged list",
  "process",
  async (owner) => {
    const root = await folder(owner);
    const git = gitRepository(root);
    write(root, "a.ts", "1\n");
    const base = git.commit("base");
    write(root, "a.ts", "2\n");
    git.add("a.ts");
    write(root, "a.ts", "1\n");
    assert.deepEqual(changedFiles(git.place, base), []);
    assert.deepEqual(stagedFiles(git.place, base), ["a.ts"]);
  }
);

ownedTest(
  "a moved file is one renamed change, and both its paths are changed files",
  "process",
  async (owner) => {
    const root = await folder(owner);
    const git = gitRepository(root);
    write(root, "old.mjs", "export const text = 'long enough to match';\n");
    const base = git.commit("base");
    fs.renameSync(path.join(root, "old.mjs"), path.join(root, "new.ts"));
    write(root, "added.ts", "1\n");
    git.commit("move");
    assert.deepEqual(nameChanges(git.place, base), [
      { kind: "added", path: "added.ts" },
      { kind: "renamed", from: "old.mjs", path: "new.ts" },
    ]);
    assert.deepEqual(changedFiles(git.place, base), [
      "added.ts",
      "new.ts",
      "old.mjs",
    ]);
    write(root, "added.ts", "2\n");
    assert.deepEqual(addedFiles(git.place, base), ["added.ts", "new.ts"]);
    assert.deepEqual(addedFiles(git.place, git.head()), []);
  }
);

ownedTest(
  "a file in a conflicted merge is listed once",
  "process",
  async (owner) => {
    const root = await folder(owner);
    const git = gitRepository(root);
    write(root, "a.ts", "0\n");
    const base = git.commit("base");
    write(root, "a.ts", "1\n");
    const ours = git.commit("ours");
    git.switchToNew("theirs", base);
    write(root, "a.ts", "2\n");
    git.commit("theirs");
    assert.throws(() => git.merge(ours));
    assert.equal(indexEntries(git.place).length, 3);
    assert.deepEqual(trackedFiles(git.place), ["a.ts"]);
    assert.deepEqual(repositoryFiles(git.place), ["a.ts"]);
  }
);

ownedTest("commits are named by what git holds", "process", async (owner) => {
  const root = await folder(owner);
  const git = gitRepository(root);
  write(root, "a/b.ts", "1\n");
  const first = git.commit("first");
  write(root, "a/b.ts", "2\n");
  const second = git.commit("second");
  assert.equal(
    fs.realpathSync(checkoutRoot({ ...git.place, root: path.join(root, "a") })),
    fs.realpathSync(root)
  );
  assert.equal(headCommit(git.place), second);
  assert.equal(commitOf(git.place, "HEAD~1"), first);
  assert.equal(headContains(git.place, first), true);
  assert.equal(headContains(git.place, git.strayCommit("stray")), false);
  assert.equal(refCommit(git.place, "refs/heads/main"), second);
  assert.equal(refCommit(git.place, "refs/heads/none"), undefined);
  git.setRef("refs/heads/topic/one", first);
  git.setRef("refs/heads/topic/two", second);
  assert.equal(refCommit(git.place, "refs/heads/topic/one"), first);
  // 아래에 다른 ref를 둔 이름은 ref가 아니다.
  assert.equal(refCommit(git.place, "refs/heads/topic"), undefined);

  assert.equal(originUrl(git.place), undefined);
  git.setOrigin("https://github.com/acme/demo.git");
  assert.equal(originUrl(git.place), "https://github.com/acme/demo.git");
  git.setRef("refs/remotes/origin/main", first);
  assert.equal(originContains(git.place, first), true);
  assert.equal(originContains(git.place, second), false);
  // 이 checkout에 없는 커밋은 origin에 있는지 확인되지 않는다.
  assert.equal(originContains(git.place, "1".repeat(40)), false);
});

/** `git` 자리에 놓은 셸 글. */
function fakeGit(root: string, body: string) {
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\n${body}\n`, {
    mode: 0o755,
  });
  return {
    root,
    env: { ...gitEnvironment, PATH: `${bin}:${process.env.PATH}` },
  };
}

ownedTest(
  "a git that did not finish answers no question",
  "process",
  async (owner) => {
    const root = await folder(owner);
    const killed = fakeGit(root, "echo said >&2; kill -TERM $$");
    // 종료 코드가 답인 물음과 빈 목록이 답인 물음 모두 실패다.
    for (const ask of [
      () => ignores(killed, "a"),
      () => headContains(killed, "a"),
      () => originUrl(killed),
      () => originContains(killed, "a"),
      () => refCommit(killed, "a"),
      () => repositoryFiles(killed),
    ]) {
      const { detail, cause } = failureOf(ask);
      assert.ok(detail.code === "GIT_NOT_COMPLETED", detail.code);
      assert.deepEqual(
        { signal: detail.signal, stderr: detail.stderr, cause },
        { signal: "SIGTERM", stderr: "said", cause: undefined }
      );
    }

    const stopped = unread(() => ignoredPaths(killed, ["a"]));
    assert.ok(stopped.code === "GIT_NOT_COMPLETED", stopped.code);
    assert.equal(stopped.signal, "SIGTERM");

    const flooding = fakeGit(root, "exec head -c 70000000 /dev/zero");
    const flooded = failureOf(() => repositoryFiles(flooding));
    assert.equal(flooded.code, "GIT_NOT_COMPLETED");
    assert.ok(flooded.cause instanceof Error && "code" in flooded.cause);
    assert.equal(flooded.cause.code, "ENOBUFS");

    const absent = failureOf(() =>
      ignores({ root, env: { PATH: path.join(root, "none") } }, "a")
    );
    assert.equal(absent.code, "GIT_NOT_COMPLETED");
    assert.ok(absent.cause instanceof Error && "code" in absent.cause);
    assert.equal(absent.cause.code, "ENOENT");
  },
  needs("posix-shell")
);

ownedTest(
  "an index record that cannot be read is handed on and the rest are still read",
  "process",
  async (owner) => {
    const root = await folder(owner);
    const listing = fakeGit(
      root,
      `case "$*" in
*--deleted*) printf '%s\\0' gone.ts ;;
*) printf '%s\\0' '100644 a1 0\ta.ts' '100644 b.ts' '100644 c1 0\tgone.ts' '100755 d1 0\td.sh' ;;
esac`
    );
    assert.deepEqual(indexEntries(listing), [
      { mode: "100644", path: "a.ts" },
      { unread: "100644 b.ts" },
      { mode: "100755", path: "d.sh" },
    ]);
  },
  needs("posix-shell")
);

ownedTest(
  "an exit code that is no answer is a failure with what git said",
  "process",
  async (owner) => {
    const root = await folder(owner);
    const refusing = fakeGit(root, "echo refused >&2; exit 3");
    assert.deepEqual(
      unread(() => ignores(refusing, "a")),
      {
        code: "GIT_FAILED",
        args: ["check-ignore", "--no-index", "-q", "a"],
        status: 3,
        stderr: "refused",
      }
    );
    // stdin을 읽지 않고 끝나도, 거절은 거절이고 답인 종료 코드는 답이 아니다.
    const many = Array.from({ length: 50_000 }, (_, index) => `file-${index}`);
    const refused = unread(() => ignoredPaths(refusing, many));
    assert.ok(refused.code === "GIT_FAILED", refused.code);
    assert.equal(refused.status, 3);
    assert.equal(
      failureOf(() => ignoredPaths(fakeGit(root, "exit 1"), many)).code,
      "GIT_NOT_COMPLETED"
    );
    // 다른 물음의 답인 종료 코드는 목록의 답이 아니다.
    assert.equal(
      failureOf(() => trackedFiles(fakeGit(root, "exit 1"))).code,
      "GIT_FAILED"
    );
  },
  needs("posix-shell")
);
