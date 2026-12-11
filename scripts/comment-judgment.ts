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

/** 이력은 글을, 그리고 표시에 붙여 쓴 모양(`#` 뒤 번호)도 잡도록 표시를 앞에 붙인 글을 읽는다. */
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

// 구분선을 이루는 문장부호·상자 그림 글자.
const symbol = /[-=*#~_+/\\;:.|^\u2010-\u2015\u2500-\u257F\u00B7\u2022]/u;

/** 기호가 3개 이상 이어진 토막인지. 점만 이어진 것은 말줄임표라 4개부터다. */
const isRun = (run: string) => run.length >= (/^\.+$/u.test(run) ? 4 : 3);

/** 기호와 공백만으로 된 줄. */
const symbolsOnly = (line: string) =>
  [...line].every((char) => symbol.test(char) || /\s/u.test(char)) &&
  isRun([...line].filter((char) => symbol.test(char)).join(""));

/** 줄 머리의 기호 토막과 그 다음 글자. */
function headRun(line: string): { run: string; next: string | undefined } {
  const chars = [...line.trimStart()];
  const end = chars.findIndex((char) => !symbol.test(char));
  return end === -1
    ? { run: chars.join(""), next: undefined }
    : { run: chars.slice(0, end).join(""), next: chars[end] };
}

/** 줄 끝의 기호 토막. `<`가 앞에 붙은 토막은 화살표다. */
function tailRun(line: string): string {
  const chars = [...line.trimEnd()];
  const start = chars.findLastIndex((char) => !symbol.test(char)) + 1;
  return chars[start - 1] === "<" ? "" : chars.slice(start).join("");
}

/**
 * 구분선 줄: 기호만으로 된 줄, 또는 머리나 끝에 기호 토막이 있는 줄. 표 행(`| --- |`)은 아니다. 글이 표시 바로 뒤에
 * 기호로 이어지면 표시를 붙여 기호만으로 된 줄과 공백이 뒤따르는 머리 토막도 본다: `--` 표시에 붙여 쓴 `--flag`는 글이다.
 */
function separatorLine(text: string, marker: string | undefined): boolean {
  if (text.trimStart().startsWith("|")) return false;
  if (symbolsOnly(text) || isRun(headRun(text).run) || isRun(tailRun(text)))
    return true;
  if (marker === undefined || !symbol.test(text.charAt(0))) return false;
  const glued = `${marker}${text}`;
  const head = headRun(glued);
  return (
    symbolsOnly(glued) ||
    (isRun(head.run) && (head.next === undefined || /\s/u.test(head.next)))
  );
}

export function separatorComments<T>(
  comments: CommentLines<T>[]
): Separator<T>[] {
  return comments
    .filter((comment) =>
      comment.lines.some((line) => separatorLine(line, comment.marker))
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
