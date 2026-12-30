// git을 띄우고 그 답을 읽는 한 곳. CI가 의존성을 설치하기 전에도 적재하므로 Node 내장만 가져온다.
import { spawnSync } from "node:child_process";

/** `env`를 주지 않으면 이 프로세스의 환경을 쓴다. */
export type GitPlace = { root: string; env?: NodeJS.ProcessEnv };

type OutputProblem =
  | "NO_FINAL_NUL"
  | "EMPTY_FIELD"
  | "UNKNOWN_STATUS"
  | "NO_PATH"
  | "NOT_UTF8"
  | "STATUS_MISMATCH"
  | "UNASKED_PATH";

export type GitFailureDetail =
  | { code: "GIT_FAILED"; args: string[]; status: number; stderr: string }
  | {
      code: "GIT_NOT_COMPLETED";
      args: string[];
      signal: NodeJS.Signals | null;
      stderr: string;
    }
  | { code: "GIT_OUTPUT_UNREAD"; problem: OutputProblem; field?: string }
  | { code: "GITDIR_UNNAMED"; file: string };

function gitFailureText(detail: GitFailureDetail): string {
  switch (detail.code) {
    case "GIT_FAILED":
      return `git ${detail.args.join(" ")} failed (exit ${detail.status}): ${detail.stderr}`;
    case "GIT_NOT_COMPLETED":
      return `git ${detail.args.join(" ")} did not complete${detail.signal ? ` (${detail.signal})` : ""}: ${detail.stderr}`;
    case "GIT_OUTPUT_UNREAD":
      return `git's output could not be read (${detail.problem})${detail.field === undefined ? "" : `: ${JSON.stringify(detail.field)}`}`;
    case "GITDIR_UNNAMED":
      return `${detail.file} does not name a gitdir`;
  }
}

export class GitFailure extends Error {
  override readonly name = "GitFailure";
  readonly code: GitFailureDetail["code"];
  readonly detail: GitFailureDetail;

  constructor(detail: GitFailureDetail, options?: ErrorOptions) {
    super(gitFailureText(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 명령 하나의 상한. 큰 저장소의 목록도 이 안에 끝난다. */
const commandMs = 60_000;
const outputBytes = 64 * 1024 * 1024;

/** `answers`는 답인 종료 코드, `input`은 git에 줄 stdin이다. 끝까지 돌지 못한 것(띄우지 못함·시한·신호·출력 상한)은 어떤 코드로도 답이 되지 않는다. */
function run(
  place: GitPlace,
  args: string[],
  answers: readonly number[],
  input?: string
) {
  const { error, status, signal, stdout, stderr } = spawnSync("git", args, {
    cwd: place.root,
    env: place.env ?? process.env,
    ...(input !== undefined && { input }),
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    timeout: commandMs,
    killSignal: "SIGKILL",
    maxBuffer: outputBytes,
  });
  const said = stderr?.toString("utf8").trim() ?? "";
  // git이 거절하고 끝나 stdin을 마저 쓰지 못한 것은 그 종료 코드가 까닭이다.
  const refused =
    error !== undefined &&
    "code" in error &&
    error.code === "EPIPE" &&
    status !== null &&
    !answers.includes(status);
  if ((error && !refused) || status === null)
    throw new GitFailure(
      { code: "GIT_NOT_COMPLETED", args, signal, stderr: said },
      { cause: error }
    );
  if (!answers.includes(status))
    throw new GitFailure({ code: "GIT_FAILED", args, status, stderr: said });
  return { status, stdout };
}

const output = (place: GitPlace, ...args: string[]) =>
  run(place, args, [0]).stdout;

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** 읽을 수 없는 바이트를 대체 문자로 바꾸면 다른 이름이 된다. */
function decoded(bytes: Uint8Array): string {
  try {
    return strict.decode(bytes);
  } catch (cause) {
    throw new GitFailure(
      { code: "GIT_OUTPUT_UNREAD", problem: "NOT_UTF8" },
      { cause }
    );
  }
}

/** 한 줄 답. 경로 끝의 공백은 이름이라 git이 붙인 줄바꿈만 뗀다. */
const line = (place: GitPlace, ...args: string[]) =>
  decoded(output(place, ...args)).replace(/\r?\n$/, "");
const lines = (place: GitPlace, ...args: string[]) =>
  line(place, ...args)
    .split("\n")
    .filter(Boolean);

/** `-z` 출력의 조각들. 끝의 NUL이 없으면 잘린 출력이다. */
function fields(bytes: Uint8Array): string[] {
  const text = decoded(bytes);
  if (text === "") return [];
  if (!text.endsWith("\0"))
    throw new GitFailure({
      code: "GIT_OUTPUT_UNREAD",
      problem: "NO_FINAL_NUL",
    });
  const found = text.slice(0, -1).split("\0");
  if (found.includes(""))
    throw new GitFailure({ code: "GIT_OUTPUT_UNREAD", problem: "EMPTY_FIELD" });
  return found;
}

/** `git diff -z --name-only`처럼 경로만 이은 출력. */
export const readPaths = fields;

export type NameChange =
  | { kind: "added" | "other"; path: string }
  | { kind: "renamed" | "copied"; from: string; path: string };

/** `git diff -z --name-status`의 출력. 이름 바꾸기와 복사는 원래 경로와 새 경로, 나머지는 경로 하나가 따른다. */
export function readNameChanges(bytes: Uint8Array): NameChange[] {
  const rest = fields(bytes)[Symbol.iterator]();
  const path = (status: string) => {
    const next = rest.next();
    if (!next.done) return next.value;
    throw new GitFailure({
      code: "GIT_OUTPUT_UNREAD",
      problem: "NO_PATH",
      field: status,
    });
  };
  const changes: NameChange[] = [];
  for (let next = rest.next(); !next.done; next = rest.next()) {
    const status = next.value;
    if (/^R\d+$/.test(status))
      changes.push({ kind: "renamed", from: path(status), path: path(status) });
    else if (/^C\d+$/.test(status))
      changes.push({ kind: "copied", from: path(status), path: path(status) });
    else if (status === "A")
      changes.push({ kind: "added", path: path(status) });
    else if (/^(?:[DTUXB]|M\d*)$/.test(status))
      changes.push({ kind: "other", path: path(status) });
    else
      throw new GitFailure({
        code: "GIT_OUTPUT_UNREAD",
        problem: "UNKNOWN_STATUS",
        field: status,
      });
  }
  return changes;
}

const untracked = ["--others", "--exclude-standard"];

/** 병합이 충돌한 파일은 index에 여러 번 든다. */
const once = (paths: string[]) => [...new Set(paths)];

/** 추적하는 파일과 무시하지 않은 새 파일. 작업 폴더에서 지운 추적 파일도 든다. */
export const repositoryFiles = (place: GitPlace) =>
  once(fields(output(place, "ls-files", "-z", "--cached", ...untracked)));
export const untrackedFiles = (place: GitPlace) =>
  fields(output(place, "ls-files", "-z", ...untracked));
const deletedFiles = (place: GitPlace) =>
  new Set(fields(output(place, "ls-files", "-z", "--deleted")));

/** 추적하는 파일 가운데 작업 폴더에 있는 것. */
export function trackedFiles(place: GitPlace): string[] {
  const deleted = deletedFiles(place);
  return once(fields(output(place, "ls-files", "-z"))).filter(
    (file) => !deleted.has(file)
  );
}

/** 읽지 못한 기록은 그 원문을 그대로 넘긴다. 부르는 쪽이 다른 파일의 답과 함께 알린다. */
export type IndexEntry = { mode: string; path: string } | { unread: string };

/** `trackedFiles`에 파일의 종류(`mode`)를 더한 것. */
export function indexEntries(place: GitPlace): IndexEntry[] {
  const deleted = deletedFiles(place);
  return fields(output(place, "ls-files", "-z", "--stage")).flatMap(
    (record): IndexEntry[] => {
      const [, mode, path] = /^(\d+) \S+ \d+\t(.+)$/su.exec(record) ?? [];
      if (mode === undefined || path === undefined) return [{ unread: record }];
      return deleted.has(path) ? [] : [{ mode, path }];
    }
  );
}

/** `base`와 작업 폴더의 차이. 이름을 바꾼 파일은 두 경로가 모두 든다. */
export const changedFiles = (place: GitPlace, base: string) =>
  fields(output(place, "diff", "-z", "--name-only", "--no-renames", base));
/** `changedFiles` 가운데 `base`에 없던 파일. 이름을 바꾼 파일은 새 경로가 든다. */
export const addedFiles = (place: GitPlace, base: string) =>
  fields(
    output(
      place,
      "diff",
      "-z",
      "--name-only",
      "--no-renames",
      "--diff-filter=A",
      base
    )
  );
/** `base`와 index의 차이. 올린 뒤 작업 폴더에서 되돌린 파일은 `changedFiles`에 없다. */
export const stagedFiles = (place: GitPlace, base: string) =>
  fields(
    output(place, "diff", "-z", "--cached", "--name-only", "--no-renames", base)
  );
export const nameChanges = (place: GitPlace, base: string) =>
  readNameChanges(
    output(place, "diff", "-z", "--name-status", "--find-renames", base)
  );

/** `place.root`가 든 checkout의 뿌리. */
export const checkoutRoot = (place: GitPlace) =>
  line(place, "rev-parse", "--show-toplevel");
/** `revision`이 가리키는 커밋. 태그는 그것이 가리키는 커밋으로 푼다. */
export const commitOf = (place: GitPlace, revision: string) =>
  line(
    place,
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${revision}^{commit}`
  );
export const headCommit = (place: GitPlace) => commitOf(place, "HEAD");
export const mergeBaseWithHead = (place: GitPlace, revision: string) =>
  line(place, "merge-base", "HEAD", revision);
/** 정확히 그 이름의 ref가 없으면 undefined다. `for-each-ref`는 그 이름 아래의 ref도 답한다. */
export const refCommit = (place: GitPlace, ref: string) =>
  lines(place, "for-each-ref", "--format=%(objectname) %(refname)", ref)
    .find((each) => each.endsWith(` ${ref}`))
    ?.split(" ", 1)[0];
export const setRef = (place: GitPlace, ref: string, commit: string) => {
  output(place, "update-ref", ref, commit);
};
export const isDirty = (place: GitPlace) =>
  output(place, "status", "-z", "--porcelain", "--untracked-files=all").length >
  0;

/** `merge-base --is-ancestor`는 조상이면 0, 아니면 1로 끝난다. */
export const headContains = (place: GitPlace, commit: string) =>
  run(place, ["merge-base", "--is-ancestor", commit, "HEAD"], [0, 1]).status ===
  0;
/** `check-ignore`는 무시하면 0, 아니면 1로 끝난다. */
export const ignores = (place: GitPlace, path: string) =>
  run(place, ["check-ignore", "--no-index", "-q", path], [0, 1]).status === 0;

/** `paths` 가운데 `ignores`인 것. 한 경로라도 저장소 밖이면 git이 전체를 거절한다(`GIT_FAILED`). */
export function ignoredPaths(
  place: GitPlace,
  paths: readonly string[]
): ReadonlySet<string> {
  const asked = new Set(paths);
  if (asked.size === 0) return asked;
  const { status, stdout } = run(
    place,
    ["check-ignore", "--no-index", "--stdin", "-z"],
    [0, 1],
    [...asked].map((path) => `${path}\0`).join("")
  );
  const ignored = new Set(fields(stdout));
  // 종료 코드와 출력이 함께 같은 답을 말해야 한다.
  if ((status === 0) !== ignored.size > 0)
    throw new GitFailure({
      code: "GIT_OUTPUT_UNREAD",
      problem: "STATUS_MISMATCH",
      field: String(status),
    });
  for (const path of ignored)
    if (!asked.has(path))
      throw new GitFailure({
        code: "GIT_OUTPUT_UNREAD",
        problem: "UNASKED_PATH",
        field: path,
      });
  return ignored;
}

/** origin이 없으면(종료 코드 2) undefined다. */
export function originUrl(place: GitPlace): string | undefined {
  const { status, stdout } = run(
    place,
    ["remote", "get-url", "origin"],
    [0, 2]
  );
  return status === 0 ? decoded(stdout).trim() : undefined;
}
const originRefs = "refs/remotes/origin";
export const originBranches = (place: GitPlace) =>
  lines(place, "for-each-ref", "--format=%(refname:lstrip=3)", originRefs);
/** origin의 브랜치에서 닿는 커밋인지. 이 checkout에 없는 커밋은 종료 코드 129라 닿는지 확인되지 않는다. */
export function originContains(place: GitPlace, commit: string): boolean {
  const { status, stdout } = run(
    place,
    ["for-each-ref", "--contains", commit, "--format=%(refname)", originRefs],
    [0, 129]
  );
  return status === 0 && stdout.length > 0;
}
