// 주석 판정 표. ESLint 규칙 시험(lint-rules.test.mjs)과 JS/TS 밖 형식의 검사 시험(check-comments.test.ts)이 각 형식의 주석 표시로 적어 함께 돈다.

export const historyTexts: Record<string, string> = {
  "an issue number": "이 값은 30초다(#270).",
  "an issue number at the start": "#286 뒤로 이 모양을 쓴다.",
  "a color of digits only": "배경은 #000이다.",
  "a PR name": "PR 5b에서 옮겼다.",
  "a PR number": "PR #12에서 바꿨다.",
  "a review round": "외부 리뷰 2회차 지적.",
  "an English review round": "fixed in review round 2",
  "this repository's own issue": "시한은 30초다(babo-jeonguk/BaboJUBot#270).",
  "this repository's own issue in other case":
    "Babo-Jeonguk/babojubot#270 참고.",
  "this repository's issue URL":
    "https://github.com/babo-jeonguk/BaboJUBot/issues/270 참고.",
  "this repository's PR URL":
    "github.com/babo-jeonguk/BaboJUBot/pull/12 에서 바꿨다.",
};

export const historyLikeTexts: Record<string, string> = {
  "a color": "배경은 #fff, 글자는 #1e1e1e다.",
  "an issue in another repository": "openat이 없다(nodejs/node#31110).",
  "another repository's issue URL":
    "https://github.com/nodejs/node/issues/31110 참고.",
  "a URL fragment": "https://example.com/guide#3 참고.",
  "a word starting with PR": "PRNG 2개를 쓴다.",
};

// 구분선 판정(comment-judgment.ts)은 줄 머리·끝의 같은 기호 토막이나, 기호 토막의 몫이 문턱 이상인지 본다. 아래 두 표는 모든 형식·표시·띄어쓰기에서 그 결과다.
export const separatorTexts: Record<string, string> = {
  "a titled line": "---------- 조회 ----------",
  "a bare line": "==========",
  "a short bare line": "---",
  "a title glued to its symbols": "-----제목-----",
  "a bracketed title": "====[ 제목 ]====",
  scissors: "----8<----",
  "a heading glued to its symbols": "###제목",
  "a heading of three hashes": "### 제목",
  "a short line before a title": "--- 제목",
  "a split line": "---|---",
  "a line ending in a colon": "----:",
  "a line ending in a dot": "---.",
  "a slash line with a title": "////////// 제목",
  "a semicolon line": ";;;;;;",
  "alternating symbols": "=-=-=-=-",
  "stars and dashes": "-*-*-*-",
  "hashes and dashes": "#-#-#-#",
  "spaced dashes": "- - - - -",
  "box drawing": "─────",
  "heavy box drawing": "━━━━",
  "double box drawing": "══════",
  "shaded blocks": "▓▓▓▓",
  "light shade": "░░░░",
  "black squares": "■■■■",
  stars: "★★★★",
  dots: "..........",
  ellipses: "………",
  colons: "::::::::",
  "em dashes": "—————",
  "minus signs": "−−−−",
  "full-width equals": "＝＝＝＝",
  "full-width hyphens": "－－－－",
  "full-width stars": "＊＊＊＊",
  "full-width lows": "＿＿＿＿",
  emoji: "🔥🔥🔥🔥",
  "angle brackets": ">>>>",
  "opening angle brackets": "<<<<",
  "exclamation marks": "!!!!",
  "at signs": "@@@@",
  "percent signs": "%%%%",
  ampersands: "&&&&",
  commas: ",,,,",
  "dollar signs": "$$$$",
  "question marks": "????",
  "a title before its line": "제목 ----------",
  "a line between titles": "제목 ---------- 제목",
  "a line between short words": "a ===== b",
  "a line in brackets": "[----------]",
  "a line in parentheses": "(==========)",
  "a line between angle brackets": "<---------->",
  "a quoted line": "'-----'",
  "a line in backticks": "`-----`",
  "a line after a pipe": "|==========",
  pipes: "|||||||||",
  "a line between pipes": "|----------|",
  "a pipe before a titled line": "| ========== 제목",
  "a long arrow after a title": "제목 <----------",
  "a long double arrow after a title": "제목 <==========",
  "a titled line with words": "----- 오래된 설명 -----",
  "a line around an English word": "----- helpers -----",
  "a short line around an English word": "--- Configuration ---",
  "a line around English words": "===== Section name =====",
  "a heading before a long title": "### 긴 제목 글",
  "a line after a long title": "긴 제목 글 ----------",
  "a line before a long title": "---------- 긴 제목 글",
};

export const separatorLikeTexts: Record<string, string> = {
  "an arrow": "요청 --> 응답",
  "a chain of arrows": "a -> b -> c 순서로 간다.",
  "a negative value": "값이 -1이면 없다.",
  "an arrow function": "(a, b) => a + b 꼴이다.",
  "a sentence ending in an ellipsis": "기다린다...",
  "a grammar rule": "foo ::= bar",
};

/** JS와 같은 `//` 표시로 적은 한 줄(JSON with comments 파일). ESLint 규칙 시험도 이 줄을 돈다. */
function line(comment: string, caught: boolean) {
  return { file: "tsconfig.json", comment, caught };
}

/**
 * 모든 형식에 같은 결과로 적을 수 없는 모양: 구분선과 가를 수 없어 포기한 것과 `*\/`가 들어 블록 주석에 적을 수 없는 것.
 * 파일 하나에 표시까지 적은 한 줄 주석이고, 값은 구분선으로 잡히는지다.
 */
export const separatorTradeoffs: Record<
  string,
  { file: string; comment: string; caught: boolean }
> = {
  // 머리·끝의 같은 기호 토막으로 잡힌다. 옛 판정(`^\s*([-=*#~_+])\1{2,}`)도 잡던 것이다.
  "an operator before a word": line("// === 비교", true),
  "a strikethrough": line("// ~~~취소~~~", true),
  "a diff header": line("// +++ b/file", true),
  "an old diff header": line("// --- a/file", true),
  "a short run glued to a word": line("// ---flag", true),
  "a short run before a bracketed title": line("// ---[ 제목 ]", true),
  // 머리·끝의 같은 기호 토막으로 새로 잡힌다.
  "a short arrow after a word": line("// 이전 <---", true),
  "a caret pointer": line("// ^^^ 위 줄", true),
  "a code fence": line("// ```ts", true),
  "a triple slash before a short word": line("/// 문서", true),
  "an editor mode line glued to a SQL marker": {
    file: "a.sql",
    comment: "---*- mode: sh -*-",
    caught: true,
  },
  "a flag glued to a SQL marker": {
    file: "a.sql",
    comment: "----flag는 끈다.",
    caught: true,
  },
  // 토막 글자의 몫으로만 잡힌다. 옛 판정은 잡지 않았다.
  "an increment": line("// x++;", true),
  "a glob alone": line("// ./**/*.md", true),
  "a path alone": line("// ../..", true),
  "an arrow at the end in SQL": {
    file: "a.sql",
    comment: "-- 다음으로 -->",
    caught: true,
  },
  "spaced stars": line("// * * * *", true),
  "a table row": line("// | --- | --- |", true),
  "an editor mode line glued to HTML markers": {
    file: "a.html",
    comment: "<!---*- mode: sh -*--->",
    caught: true,
  },
  "a relative path glued to HTML markers": {
    file: "a.html",
    comment: "<!--../../a를 읽는다-->",
    caught: true,
  },
  // 놓치는 구분선.
  "spaced stars glued inside a block": {
    file: "a.css",
    comment: "/** * * **/",
    caught: false,
  },
  "a run of two around a title": line("// -- 제목 --", false),
  letters: line("// xxxx", false),
  digits: line("// 0000", false),
  // 다른 표시에서 갈리는 정당한 글이 `//`에서는 지나간다.
  "an arrow at the end": line("// 다음으로 -->", false),
  "a flag": line("// --flag는 끈다.", false),
  "a relative path": line("// ../../a를 읽는다", false),
  "an editor mode line": line("// -*- mode: sh -*-", false),
  "a glob in a sentence": line("// **/*.md를 읽는다", false),
};

/** 주석 한 줄, 주석 사이의 코드 한 줄, 빈 줄. */
export type CaseLine = string | { code: true } | { blank: true };
const code: CaseLine = { code: true };
const blank: CaseLine = { blank: true };
const numbered = (count: number) =>
  Array.from({ length: count }, (_, index) => `줄 ${index + 1}`);

/** 3줄을 넘는 덩어리와 그 줄 수(120자마다 한 줄). 덩어리는 첫 줄에서 시작한다. */
export const longRuns: Record<string, { lines: CaseLine[]; count: number }> = {
  "four line comments": { lines: numbered(4), count: 4 },
  "one line of 400 characters": { lines: ["가".repeat(400)], count: 4 },
  "two lines, one of them 250 characters": {
    lines: ["짧은 줄", "가".repeat(250)],
    count: 4,
  },
};

export const shortRuns: Record<string, CaseLine[]> = {
  "three line comments": numbered(3),
  "two short comments apart": [...numbered(3), code, ...numbered(3)],
  "two short comments split by a blank line": [
    ...numbered(2),
    blank,
    ...numbered(2),
  ],
  "three lines of 120 characters": Array.from({ length: 3 }, () =>
    "가".repeat(120)
  ),
  "one line of 360 characters": ["가".repeat(360)],
};
