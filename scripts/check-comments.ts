// lint가 읽지 않는 형식의 주석에 ESLint 주석 규칙과 같은 판정(comment-judgment.ts)을 건다.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type CommentLines,
  type CommentProblem,
  commentLineWidth,
  commentProblems,
  githubRepository,
  maxCommentLines,
} from "./comment-judgment.ts";
import {
  CommentScanFailure,
  commentsIn,
  fileFormat,
  type ScanFailureCode,
} from "./comment-scanners.ts";

type Problem =
  | { path: string; line: number; kind: "history" | "separator" }
  | { path: string; line: number; kind: "tooLong"; count: number };
type Failure = {
  path: string;
  line: number;
  code: ScanFailureCode | "NO_FILES" | "LISTING_ENTRY_UNREAD";
};
export type CommentCheck = {
  checked: number;
  problems: Problem[];
  failures: Failure[];
};

const linkModes = new Set(["120000", "160000"]);
const byPlace = (
  a: { path: string; line: number },
  b: { path: string; line: number }
) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line);

/** 작업 폴더에서 지운 추적 파일(`git ls-files -z --deleted`)을 목록에서 뺀다. 읽을 글이 없다. */
export function withoutDeleted(listing: string, deleted: string): string {
  const gone = new Set(deleted.split("\0").filter(Boolean));
  return listing
    .split("\0")
    .filter((entry) => entry && !gone.has(entry.slice(entry.indexOf("\t") + 1)))
    .map((entry) => `${entry}\0`)
    .join("");
}

/** 읽지 못한 모양은 그 파일의 발견이다. 다른 오류는 검사기의 잘못이라 그대로 던진다. */
function scanned(
  path: string,
  text: string
): { comments: CommentLines<number>[] } | { failure: CommentScanFailure } {
  try {
    return {
      comments: commentsIn(path, text).map((comment) => ({
        ...comment,
        at: comment.line,
      })),
    };
  } catch (error) {
    if (error instanceof CommentScanFailure) return { failure: error };
    throw error;
  }
}

function placed(path: string, problem: CommentProblem<number>): Problem {
  switch (problem.kind) {
    case "history":
    case "separator":
      return { path, line: problem.at, kind: problem.kind };
    case "tooLong":
      return {
        path,
        line: problem.at,
        kind: problem.kind,
        count: problem.count,
      };
  }
}

/** `listing`은 `git ls-files -s -z`의 출력이다. 링크와 하위 저장소는 가리키는 곳이 이 저장소의 파일이 아니다. */
export function checkComments(
  listing: string,
  read: (path: string) => string,
  repository: string
): CommentCheck {
  const entries = listing.split("\0").filter(Boolean);
  if (!entries.length)
    return {
      checked: 0,
      problems: [],
      failures: [{ path: ".", line: 1, code: "NO_FILES" }],
    };
  const problems: Problem[] = [];
  const failures: Failure[] = [];
  let checked = 0;
  for (const entry of entries) {
    const [, mode = "", path = ""] =
      /^(\d+) \S+ \d+\t(.+)$/su.exec(entry) ?? [];
    if (!path) {
      failures.push({ path: entry, line: 1, code: "LISTING_ENTRY_UNREAD" });
      continue;
    }
    const format = fileFormat(path);
    if (linkModes.has(mode) || format === "code" || format === "no-comments")
      continue;
    if (format === undefined) {
      failures.push({ path, line: 1, code: "UNKNOWN_FORMAT" });
      continue;
    }
    checked++;
    const scan = scanned(path, read(path));
    if ("failure" in scan) {
      const { line, code } = scan.failure;
      failures.push({ path, line, code });
      continue;
    }
    for (const problem of commentProblems(scan.comments, repository))
      problems.push(placed(path, problem));
  }
  return {
    checked,
    problems: problems.sort(byPlace),
    failures: failures.sort(byPlace),
  };
}

const guide = "See CODING_STANDARDS.md#comments.";

function message(problem: Problem): string {
  switch (problem.kind) {
    case "history":
      return `This comment records work history (an issue or PR number, a review round). Keep only the reason the code cannot show. ${guide}`;
    case "separator":
      return `This comment is a separator line. ${guide}`;
    case "tooLong":
      return `This run of comments takes ${problem.count} lines of ${commentLineWidth} characters; keep it within ${maxCommentLines}. ${guide}`;
  }
}

// GitHub Actions의 workflow 명령 형식(값 속 `%`·줄바꿈, 속성 속 `:`·`,`는 퍼센트 부호로 적는다).
const escapeData = (text: string) =>
  text.replace(/%/gu, "%25").replace(/\r/gu, "%0D").replace(/\n/gu, "%0A");
const escapeProperty = (text: string) =>
  escapeData(text).replace(/:/gu, "%3A").replace(/,/gu, "%2C");
const annotation = (
  place: { path: string; line: number },
  title: string,
  message: string
) =>
  `::error file=${escapeProperty(place.path)},line=${place.line},title=${escapeProperty(title)}::${escapeData(message)}`;

export function annotations(result: CommentCheck): string[] {
  return [
    ...result.problems.map((problem) =>
      annotation(problem, `comment ${problem.kind}`, message(problem))
    ),
    ...result.failures.map((failure) =>
      annotation(
        failure,
        `comment scan ${failure.code}`,
        `The comment check cannot read this file (${failure.code}). Rewrite the shape or teach scripts/comment-scanners.ts to read it. ${guide}`
      )
    ),
  ];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const manifest: unknown = JSON.parse(
    readFileSync(`${root}package.json`, "utf8")
  );
  const repository = githubRepository(
    typeof manifest === "object" &&
      manifest !== null &&
      "repository" in manifest
      ? manifest.repository
      : undefined
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
  const listing = withoutDeleted(
    git("ls-files", "-z", "-s"),
    git("ls-files", "-z", "--deleted")
  );
  const result = checkComments(
    listing,
    (path) => readFileSync(`${root}${path}`, "utf8"),
    repository
  );
  for (const line of annotations(result)) console.log(line);
  console.log(
    `Checked comments in ${result.checked} files: ${result.problems.length} problems, ${result.failures.length} files not read.`
  );
  if (result.problems.length || result.failures.length) process.exitCode = 1;
}
