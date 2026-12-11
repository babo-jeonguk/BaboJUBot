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

export const separatorTexts: Record<string, string> = {
  "a titled line": "---------- 조회 ----------",
  "a bare line": "==========",
  "a title glued to its symbols": "-----제목-----",
  "a bracketed title": "====[ 제목 ]====",
  scissors: "----8<----",
  "a heading glued to its symbols": "###제목",
  "a split line": "---|---",
  "a line ending in a colon": "----:",
  "a line ending in a dot": "---.",
  "a slash line with a title": "////////// 제목",
  "a semicolon line": ";;;;;;",
  "alternating symbols": "=-=-=-=-",
  "stars and dashes": "-*-*-*-",
  "hashes and dashes": "#-#-#-#",
  "spaced stars": "* * * *",
  "spaced dashes": "- - - - -",
  "box drawing": "─────",
  "heavy box drawing": "━━━━",
  "double box drawing": "══════",
  dots: "..........",
  colons: "::::::::",
  "em dashes": "—————",
  "a title before its line": "제목 ----------",
};

export const separatorLikeTexts: Record<string, string> = {
  "an arrow": "요청 --> 응답",
  "an arrow at the end": "다음으로 -->",
  "an arrow back at the end": "이전 <---",
  "a negative value": "값이 -1이면 없다.",
  "a flag": "--flag는 끈다.",
  "a table row": "| --- | --- |",
  "a sentence ending in an ellipsis": "기다린다...",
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
