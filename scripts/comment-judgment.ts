// 주석 판정(이력·구분선·길이). ESLint 규칙과 JS/TS 밖 형식의 검사(check-comments.ts)가 함께 쓴다.
import type { Rule } from "eslint";

/**
 * 주석 하나: `lines`는 글 줄, `open`·`close`는 여닫는 표시(줄 주석은 `close`가 빈 글), `before`는 같은 줄에서 여는 표시 앞의 글,
 * `counted`는 줄 수에 셀지(다른 후보 안에 든 후보는 판정만 받는다), `at`은 부르는 쪽이 문제 자리로 돌려받는 값.
 */
export type CommentLines<T> = {
  at: T;
  line: number;
  endLine: number;
  before: string;
  open: string;
  close: string;
  counted: boolean;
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

export class RepositoryUnnamed extends Error {
  override readonly name = "RepositoryUnnamed";
  readonly code = "REPOSITORY_UNNAMED";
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
    throw new RepositoryUnnamed(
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

/** 표시를 붙인 줄: 첫 줄 앞에 여는 표시, 끝 줄 뒤에 닫는 표시. */
const markedLine = (
  { open, close, lines }: CommentLines<unknown>,
  line: string,
  index: number
) =>
  `${index === 0 ? open : ""}${line}${index === lines.length - 1 ? close : ""}`;

// 표시 바로 앞에 붙은 저장소 이름(`owner/repo`).
const repositoryBefore = /(?<![\w.-])[\w.-]+\/[\w.-]+$/u;

/** 같은 종류의 문제를 같은 자리에 한 번만 낸다. 넓게 잡은 후보는 한 줄에 여럿일 수 있다. */
function oncePerPlace<T, P extends { at: T }>(problems: P[]): P[] {
  const seen = new Set<T>();
  return problems.filter(({ at }) => {
    if (seen.has(at)) return false;
    seen.add(at);
    return true;
  });
}

/**
 * 이력은 글과, 표시에 붙여 쓴 모양(`#` 뒤 번호)도 잡도록 표시를 붙인 줄을 읽는다. 표시 앞에 이 저장소가 아닌 `owner/repo`가
 * 붙어 있으면 표시에 붙은 `#번호`는 그 저장소의 이슈라, 표시를 붙인 줄은 읽지 않는다.
 */
export function historyComments<T>(
  comments: CommentLines<T>[],
  repository: string
): History<T>[] {
  const isHistory = workHistoryIn(repository);
  const otherRepository = (before: string) => {
    const name = repositoryBefore.exec(before)?.[0];
    return (
      name !== undefined && name.toLowerCase() !== repository.toLowerCase()
    );
  };
  const readings = (comment: CommentLines<T>) =>
    otherRepository(comment.before)
      ? [comment.lines]
      : [
          comment.lines,
          comment.lines.map((line, index) => markedLine(comment, line, index)),
        ];
  return oncePerPlace(
    comments
      .filter((comment) =>
        readings(comment).some((lines) => isHistory(lines.join("\n")))
      )
      .map((comment): History<T> => ({ kind: "history", at: comment.at }))
  );
}

// 기호는 유니코드 문장부호·기호 글자다. 토막은 기호가 3개 이상 바로 이어진 것, 또는 기호 하나씩 공백 하나를 두고 3개 이상 이어진 것(`* * *`)이다.
const symbolRun =
  /[\p{P}\p{S}]{3,}|(?<![\p{P}\p{S}])[\p{P}\p{S}](?![\p{P}\p{S}])(?: [\p{P}\p{S}](?![\p{P}\p{S}])){2,}/gu;
/** 줄에서 토막 글자가 이만큼 이상이면 구분선이다. */
export const separatorShare = 0.65;
// 줄 머리·끝에서 같은 기호가 이어진 토막. 점만은 말줄임표라 4개부터다.
const headRun = /([\p{P}\p{S}])\1*/uy;
const tailRun = /([\p{P}\p{S}])\1*$/u;
const longEnough = (found: string) =>
  [...found].length >= (/^[.…]/u.test(found) ? 4 : 3);

/** `start`부터 `end` 앞까지의 토막이 글(`open`부터 `textEnd` 앞까지)과 겹치는지. 표시만으로 된 토막은 겹치지 않는다. */
const inText = (start: number, end: number, open: number, textEnd: number) =>
  Math.max(start, open) < Math.min(end, textEnd);

const glyphs = (text: string) => [...text.replace(/\s/gu, "")].length;

/** 줄(표시를 붙인 것)의 머리나 끝에 같은 기호가 3개 이상 이어진 토막이 있는지. 표시만으로 된 토막은 세지 않는다. */
function edgeRun(line: string, open: number, textEnd: number): boolean {
  const reaches = (start: number, found: string) =>
    inText(start, start + found.length, open, textEnd) && longEnough(found);
  const textHead = line.slice(open).search(/\S/u);
  const heads = [line.search(/\S/u), textHead === -1 ? -1 : open + textHead];
  const tails = [line.trimEnd(), line.slice(0, textEnd).trimEnd()];
  return (
    heads.some((at) => {
      if (at === -1) return false;
      headRun.lastIndex = at;
      const found = headRun.exec(line);
      return found !== null && reaches(at, found[0]);
    }) ||
    tails.some((before) => {
      const found = tailRun.exec(before);
      return found !== null && reaches(found.index, found[0]);
    })
  );
}

/** 토막 글자의 몫: 글과 그 토막에 붙은 표시 글자를 합친 공백 뺀 글자 가운데. 표시만으로 된 토막(`///`·`<!--`)은 세지 않는다. */
function runShare(line: string, open: number, textEnd: number): number {
  let inRuns = 0;
  let marks = 0;
  for (const found of line.matchAll(symbolRun)) {
    const end = found.index + found[0].length;
    if (!inText(found.index, end, open, textEnd)) continue;
    inRuns += glyphs(found[0]);
    marks +=
      glyphs(line.slice(found.index, open)) + glyphs(line.slice(textEnd, end));
  }
  const total = glyphs(line.slice(open, textEnd)) + marks;
  return total === 0 ? 0 : inRuns / total;
}

/** 표시를 붙인 한 줄이 구분선인지: 머리·끝의 같은 기호 토막, 또는 토막 글자의 몫. */
function separatorLine(open: string, text: string, close: string): boolean {
  const line = `${open}${text}${close}`;
  const textEnd = line.length - close.length;
  return (
    edgeRun(line, open.length, textEnd) ||
    runShare(line, open.length, textEnd) >= separatorShare
  );
}

export function separatorComments<T>(
  comments: CommentLines<T>[]
): Separator<T>[] {
  return oncePerPlace(
    comments
      .filter(({ open, close, lines }) =>
        lines.some((line, index) =>
          separatorLine(
            index === 0 ? open : "",
            line,
            index === lines.length - 1 ? close : ""
          )
        )
      )
      .map((comment): Separator<T> => ({ kind: "separator", at: comment.at }))
  );
}

export const maxCommentLines = 3;
// 포매터는 주석을 접지 않으므로, 한 줄로 이어 붙인 긴 주석도 이 폭마다 한 줄로 센다.
export const commentLineWidth = 120;

/** 셀 주석 가운데 줄이 이어진 것(블록 하나, 또는 바로 다음 줄로 이어지는 주석들)을 한 덩어리로 세고, 그 자리는 덩어리의 첫 주석이다. 빈 줄은 0줄이다. */
export function longCommentRuns<T>(comments: CommentLines<T>[]): TooLong<T>[] {
  const runs: { at: T; count: number; end: number }[] = [];
  for (const comment of comments.filter(({ counted }) => counted)) {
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
    ...historyComments(comments, repository),
    ...separatorComments(comments),
    ...longCommentRuns(comments),
  ];
}
