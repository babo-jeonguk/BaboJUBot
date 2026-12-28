// 시험이 쓰는 임시 저장소. 제품이 묻는 답(scripts/git.ts)과 따로, 저장소를 만들고 바꾸는 일만 둔다.
import { execFileSync } from "node:child_process";
import { stageTierMs } from "@babojubot/process/test-tiers";

/** Git hook이 둔 GIT_DIR 같은 변수는 임시 저장소 대신 실제 저장소를 가리킨다. */
export const gitEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))
);

const identity = [
  ...["-c", "user.name=test"],
  ...["-c", "user.email=test@example.com"],
  ...["-c", "core.hooksPath=/dev/null"],
];

export type GitFixture = ReturnType<typeof gitRepository>;

/** `root`에 새 저장소를 만든다. */
export function gitRepository(root: string) {
  const git = (...args: string[]) =>
    execFileSync("git", [...identity, ...args], {
      cwd: root,
      env: gitEnvironment,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: stageTierMs.step,
      killSignal: "SIGKILL",
    }).trim();
  const head = () => git("rev-parse", "HEAD");
  const add = (...paths: string[]) => {
    git("add", "--all", "--", ...(paths.length ? paths : ["."]));
  };
  git("init", "-q", "-b", "main");
  return {
    place: { root, env: gitEnvironment },
    head,
    add,
    /** 바뀐 것을 모두 담아 커밋하고 그 커밋을 돌려준다. */
    commit(message: string) {
      add();
      git("commit", "-qm", message);
      return head();
    },
    amend(message: string) {
      git("commit", "--amend", "--allow-empty", "-qm", message);
      return head();
    },
    merge(revision: string) {
      git("merge", "--no-edit", "-q", revision);
      return head();
    },
    /** 어느 브랜치에도 없는, HEAD의 자식 커밋. */
    strayCommit: (message: string) =>
      git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", message),
    switchToNew(branch: string, start: string) {
      git("checkout", "-q", "-b", branch, start);
    },
    setRef(ref: string, target: string) {
      git("update-ref", ref, target);
    },
    linkRef(ref: string, target: string) {
      git("symbolic-ref", ref, target);
    },
    /** 그 이름과 그 아래의 ref들이 가리키는 커밋. 없으면 빈 글이다. */
    refCommit: (ref: string) =>
      git("for-each-ref", "--format=%(objectname)", ref),
    setOrigin(url: string) {
      git("remote", "add", "origin", url);
    },
    removeOrigin() {
      git("remote", "remove", "origin");
    },
  };
}
