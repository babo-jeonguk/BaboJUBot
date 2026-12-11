// 주석 판정(이력·구분선·길이). ESLint 규칙과 JS/TS 밖 형식의 검사(check-comments.ts)가 함께 쓴다.
import type { Rule } from "eslint";

/**
 * 주석 하나: `lines`는 주석 표시(`//`·`#`·`--`·블록 여닫이·줄 앞 `*`)를 뗀 글 줄, `marker`는 줄 주석의 표시(블록은 없음),
 * `at`은 부르는 쪽이 문제 자리로 돌려받는 값.
 */
export type CommentLines<T> = {
  at: T;
  line: number;
  endLine: number;
  marker?: string;
  lines: string[];
};
type History<T> = { kind: "history"; at: T };
type Separator<T> = { kind: "separator"; at: T };
type TooLong<T> = { kind: "tooLong"; at: T; count: number };
export type CommentProblem<T> = History<T> | Separator<T> | TooLong<T>;

// 다른 저장소의 이슈(`owner/repo#번호`)·URL 조각·글자가 섞인 색 값은 이력이 아니고, `#` 뒤가 숫자뿐인 색 값은 이력으로 본다.
const historyMarker = /(?<![\w/])#\d+(?!\w)|\bPR ?#?\d|\d+ ?회차|\bround \d+/iu;
const regexText = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `repository`(`owner/repo`) 자신의 `owner/repo#번호`·이슈/PR URL도 이력으로 본다. */
export function workHistoryIn(repository: string): (text: string) => boolean {
  const name = regexText(repository);
  const own = new RegExp(
    `(?<![\\w.-])${name}#\\d+(?!\\w)|github\\.com/${name}/(?:issues|pull)/\\d+`,
    "iu"
  );
  return (text: string) => historyMarker.test(text) || own.test(text);
}

export function githubRepository(repository: unknown): string {
  const url =
    typeof repository === "object" && repository !== null && "url" in repository
      ? repository.url
      : undefined;
  const name =
    typeof url === "string"
      ? /^git\+https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)\.git$/u.exec(url)?.[1]
      : undefined;
  if (name === undefined)
    throw new Error(
      "package.json repository must be { url: git+https://github.com/<owner>/<repo>.git }"
    );
  return name;
}

/** 규칙 옵션 `{ repository }`의 모양. */
export const repositoryOption = {
  type: "object",
  properties: {
    repository: { type: "string", pattern: "^[\\w.-]+/[\\w.-]+$" },
  },
  required: ["repository"],
  additionalProperties: false,
} satisfies Rule.RuleMetaData["schema"];

/** 이력·구분선은 글을, 그리고 표시에 붙여 쓴 모양(`#` 뒤 번호, `###`, `----`)도 잡도록 표시를 앞에 붙인 글을 읽는다. */
const readings = ({ marker, lines }: CommentLines<unknown>): string[][] =>
  marker === undefined
    ? [lines]
    : [lines, lines.map((line) => `${marker}${line}`)];

export function historyComments<T>(
  comments: CommentLines<T>[],
  isHistory: (text: string) => boolean
): History<T>[] {
  return comments
    .filter((comment) =>
      readings(comment).some((lines) => isHistory(lines.join("\n")))
    )
    .map((comment) => ({ kind: "history", at: comment.at }));
}

// 같은 기호 3개 이상이 줄 머리의 한 토막이면 구분선이다. 낱말에 붙은 기호(`--flag`, `***굵게`)는 글이다.
const separatorLine = /^\s*([-=*#~_+])\1{2,}(?!\S)/u;

export function separatorComments<T>(
  comments: CommentLines<T>[]
): Separator<T>[] {
  return comments
    .filter((comment) =>
      readings(comment).some((lines) =>
        lines.some((line) => separatorLine.test(line))
      )
    )
    .map((comment) => ({ kind: "separator", at: comment.at }));
}

export const maxCommentLines = 3;
// 포매터는 주석을 접지 않으므로, 한 줄로 이어 붙인 긴 주석도 이 폭마다 한 줄로 센다.
export const commentLineWidth = 120;

/** 줄이 이어진 주석(블록 하나, 또는 바로 다음 줄로 이어지는 주석들)을 한 덩어리로 세고, 그 자리는 덩어리의 첫 주석이다. 빈 줄은 0줄이다. */
export function longCommentRuns<T>(comments: CommentLines<T>[]): TooLong<T>[] {
  const runs: { at: T; count: number; end: number }[] = [];
  for (const comment of comments) {
    const count = comment.lines.reduce(
      (sum, line) => sum + Math.ceil(line.trim().length / commentLineWidth),
      0
    );
    const last = runs.at(-1);
    if (last && comment.line <= last.end + 1) {
      last.count += count;
      last.end = comment.endLine;
    } else runs.push({ at: comment.at, count, end: comment.endLine });
  }
  return runs
    .filter((run) => run.count > maxCommentLines)
    .map((run) => ({ kind: "tooLong", at: run.at, count: run.count }));
}

export function commentProblems<T>(
  comments: CommentLines<T>[],
  repository: string
): CommentProblem<T>[] {
  return [
    ...historyComments(comments, workHistoryIn(repository)),
    ...separatorComments(comments),
    ...longCommentRuns(comments),
  ];
}
