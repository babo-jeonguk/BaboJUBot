// JS/TS 밖 형식의 주석을 줄 번호와 함께 모은다. 읽지 못하는 모양은 지나치지 않고 CommentScanFailure로 멈춘다.
import path from "node:path";
import ts from "typescript";
import {
  type Document,
  isAlias,
  isScalar,
  parseAllDocuments,
  Parser,
  visit,
} from "yaml";
import { codeFormatNames } from "./test-files.mjs";

/** 주석 후보 하나. 다른 후보 안에 든 후보는 `counted`가 거짓이다(판정은 받고 줄 수에는 세지 않는다). `before`는 같은 줄에서 표시 앞의 글이다. */
export type ScannedComment = {
  line: number;
  endLine: number;
  before: string;
  open: string;
  close: string;
  counted: boolean;
  lines: string[];
};

export type ScanFailureCode =
  "UNCLOSED" | "UNSUPPORTED_SHAPE" | "UNPARSABLE" | "UNKNOWN_FORMAT";

export class CommentScanFailure extends Error {
  override readonly name = "CommentScanFailure";
  readonly code: ScanFailureCode;
  readonly path: string;
  readonly line: number;

  constructor(code: ScanFailureCode, file: string, line: number) {
    super(`${file}:${line}: ${code}`);
    this.code = code;
    this.path = file;
    this.line = line;
  }
}

export type FileFormat = CommentFormat | "code" | "no-comments";

const byExtension: Record<string, CommentFormat | "no-comments"> = {
  ".rs": "rust",
  ".sql": "sql",
  ".sh": "shell",
  ".ps1": "powershell",
  ".css": "css",
  ".html": "html",
  ".toml": "toml",
  ".txt": "text",
  ".json": "jsonc",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".md": "no-comments",
  ".patch": "no-comments",
};

const byName: Record<string, CommentFormat | "no-comments"> = {
  Dockerfile: "dockerfile",
  "Cargo.lock": "toml",
  ".gitignore": "hashline",
  ".gitattributes": "hashline",
  ".prettierignore": "hashline",
  ".editorconfig": "ini",
  ".npmrc": "ini",
  ".lintstagedrc": "jsonc",
  ".prettierrc": "jsonc",
  LICENSE: "no-comments",
};

export function fileFormat(file: string): FileFormat | undefined {
  const name = path.posix.basename(file);
  const extension = path.posix.extname(name);
  if (codeFormatNames.includes(extension.slice(1))) return "code";
  if (file.startsWith(".husky/")) return "shell";
  return byName[name] ?? byExtension[extension];
}

/**
 * 면제(`exemptions`)가 보는 주석 자리. `file-start`는 파일 첫 글자에서 시작한 주석,
 * `header`는 Dockerfile 머리(첫 줄부터 빈 줄·명령 전까지)의 주석이다.
 */
type Place = "file-start" | "header";
type Found = ScannedComment & { place?: Place };

/** 글과 그 줄 번호. */
class Source {
  readonly path: string;
  readonly text: string;
  readonly #starts: number[] = [0];

  constructor(file: string, text: string) {
    this.path = file;
    this.text = text;
    for (
      let at = text.indexOf("\n");
      at !== -1;
      at = text.indexOf("\n", at + 1)
    )
      this.#starts.push(at + 1);
  }

  /** 파서가 입력 끝을 가리키면 마지막 줄이다(끝 줄바꿈 뒤의 빈 자리는 파일의 줄이 아니다). */
  lineOf(offset: number): number {
    const at = Math.max(0, Math.min(offset, this.text.length - 1));
    return this.#starts.findLastIndex((start) => start <= at) + 1;
  }

  fail(code: ScanFailureCode, offset: number): never {
    throw new CommentScanFailure(code, this.path, this.lineOf(offset));
  }

  lineEnd(offset: number): number {
    const end = this.text.indexOf("\n", offset);
    return end === -1 ? this.text.length : end;
  }

  /** `offset` 앞이 그 줄에서 공백뿐인지. */
  atLineHead(offset: number): boolean {
    const start = this.text.lastIndexOf("\n", offset - 1) + 1;
    return !this.text.slice(start, offset).trim();
  }

  /** 같은 줄에서 `offset` 앞의 글. */
  beforeOf(offset: number): string {
    return this.text.slice(this.text.lastIndexOf("\n", offset - 1) + 1, offset);
  }

  /** `start`에서 시작하는 줄 주석: 표시 `marker` 뒤부터 `end`(기본은 줄 끝)까지가 글이다. */
  lineComment(start: number, marker: string, end = this.lineEnd(start)): Found {
    const comment = {
      line: this.lineOf(start),
      endLine: this.lineOf(end),
      before: this.beforeOf(start),
      open: marker,
      close: "",
      counted: true,
      lines: this.text.slice(start + marker.length, end).split("\n"),
    };
    return start === 0 ? { ...comment, place: "file-start" } : comment;
  }

  /**
   * `start`의 여는 표시 `open`부터 `at`의 닫는 표시 `close`(닫히지 않았으면 빈 글) 앞까지의 글.
   * 블록 `/* *\/`만 문서 주석 여는 표시(`/**`, `/*!`)의 셋째 글자와, 둘째 줄부터 줄 앞의 별표를 뗀다.
   */
  blockComment(start: number, open: string, at: number, close: string): Found {
    const lines = this.text.slice(start + open.length, at).split("\n");
    return {
      line: this.lineOf(start),
      endLine: this.lineOf(at),
      before: this.beforeOf(start),
      open,
      close,
      counted: true,
      lines:
        open === "/*"
          ? lines.map((line, index) =>
              line.replace(index === 0 ? /^[*!]/u : /^\s*\*/u, "")
            )
          : lines,
    };
  }

  /** `from`부터 `close`가 나오는 곳. 없으면 `opened`에서 닫히지 않은 것이다. */
  find(close: string, from: number, opened: number): number {
    const at = this.text.indexOf(close, from);
    return at === -1 ? this.fail("UNCLOSED", opened) : at;
  }

  /** `start`의 따옴표로 연 글을 건너뛴 다음 자리. `escape`는 다음 글자를 글로 만들고, `doubled`면 따옴표 둘이 따옴표 하나다. */
  skipQuoted(
    start: number,
    { escape, doubled = false }: { escape?: string; doubled?: boolean } = {}
  ): number {
    const quote = this.text[start];
    for (let at = start + 1; at < this.text.length; at++) {
      const char = this.text[at];
      if (char === escape) at++;
      else if (char === quote) {
        if (!doubled || this.text[at + 1] !== quote) return at + 1;
        at++;
      }
    }
    return this.fail("UNCLOSED", start);
  }

  /** `start`의 `/*`와 짝이 되는 `*\/`의 자리(안쪽 블록을 센다). */
  nestedBlockClose(start: number): number {
    let depth = 0;
    for (let at = start; at < this.text.length; at++) {
      if (this.text.startsWith("/*", at)) {
        depth++;
        at++;
      } else if (this.text.startsWith("*/", at)) {
        depth--;
        if (depth === 0) return at;
        at++;
      }
    }
    return this.fail("UNCLOSED", start);
  }
}

const matchAt = (pattern: RegExp, text: string, at: number) => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/** 넓게 잡은 주석 하나와 그 글자 구간(`start`부터 `end` 앞까지). */
type Taken = { start: number; end: number; comment: Found };

/** 읽을 구간(`from`부터 `to` 앞까지)과, 줄 주석이 줄 끝 전에 끝날 수 있는 글자(`ends`). */
type Span = { from?: number; to?: number; ends?: RegExp };

/**
 * 줄 주석 표시가 구간 안에 나온 모든 자리부터 줄 끝(구간 끝)까지, 그리고 그 사이의 `ends` 글자 앞까지. 따옴표·heredoc·치환 안이어도 잡는다:
 * 이 형식들의 줄 주석은 표시 글자에서 시작해 줄 끝이나 `ends` 글자에서 끝나므로, 진짜 주석과 글자가 같은 후보가 있다.
 */
function markedLines(
  source: Source,
  marker: string,
  { from = 0, to = source.text.length, ends }: Span = {}
): Taken[] {
  const { text } = source;
  const found: Taken[] = [];
  for (
    let at = text.indexOf(marker, from);
    at !== -1 && at < to;
    at = text.indexOf(marker, at + 1)
  )
    found.push(...lineCandidates(source, at, marker, { to, ends }));
  return found;
}

/** `at`의 표시에서 시작해 줄 끝(구간 끝)과 그 사이 `ends` 글자 앞에서 끝나는 후보들. */
function lineCandidates(
  source: Source,
  at: number,
  marker: string,
  { to = source.text.length, ends }: Span
): Taken[] {
  const lineEnd = Math.min(source.lineEnd(at), to);
  const body = at + marker.length;
  const stops = ends
    ? [...source.text.slice(body, lineEnd).matchAll(ends)].map(
        (stop) => body + stop.index
      )
    : [];
  return [lineEnd, ...stops].map((end) => ({
    start: at,
    end,
    comment: source.lineComment(at, marker, end),
  }));
}

/** `open`이 구간 안에 나온 모든 자리부터 다음 `close`까지(없으면 구간 끝까지). 블록 주석은 처음 나온 닫는 표시에서 끝난다. */
function markedBlocks(
  source: Source,
  open: RegExp,
  close: string,
  { from = 0, to = source.text.length }: Span = {}
): Taken[] {
  const { text } = source;
  const found: Taken[] = [];
  for (const match of text.slice(from, to).matchAll(open)) {
    const start = from + match.index;
    const closing = text.indexOf(close, start + match[0].length);
    const shut = closing !== -1 && closing + close.length <= to;
    found.push({
      start,
      end: shut ? closing + close.length : to,
      comment: shut
        ? source.blockComment(start, match[0], closing, close)
        : source.blockComment(start, match[0], to, ""),
    });
  }
  return found;
}

/**
 * 후보를 모두 글 순서로 낸다. 다른 후보 안에 든(남는 글자가 공백뿐인) 후보는 판정만 받고 줄 수에는 세지 않는다:
 * 진짜 주석은 그 표시에서 시작하는 후보와 같으므로 판정에서 빠지지 않고, 같은 글자를 두 번 세지도 않는다.
 */
function countedOnce(source: Source, taken: Taken[]): Found[] {
  const kept: Taken[] = [];
  return taken
    .toSorted((a, b) => a.start - b.start || b.end - a.end)
    .map((candidate) => {
      const covered = kept.some(
        (other) =>
          other.start <= candidate.start &&
          candidate.start < other.end &&
          !source.text.slice(other.end, candidate.end).trim()
      );
      if (covered) return { ...candidate.comment, counted: false };
      kept.push(candidate);
      return candidate.comment;
    });
}

// 셸의 줄 주석은 `` ` ``로 연 명령 치환 안에서 닫는 `` ` `` 앞에서도 끝난다.
const shellEnds = /`/gu;

const shellComments = (source: Source): Found[] =>
  countedOnce(source, markedLines(source, "#", { ends: shellEnds }));

const powershellComments = (source: Source): Found[] =>
  countedOnce(source, [
    ...markedBlocks(source, /<#/gu, "#>"),
    ...markedLines(source, "#"),
  ]);

// 속성 값은 문자 참조를 풀어 읽으므로 `/`를 번호로 적은 참조 둘도 `//`가 된다. 주석 표시 글자를 내는 참조는 표시를 글자로 찾을 수 없어 멈춘다.
const markerReference =
  /&(?:#(?<decimal>\d+)|#[xX](?<hex>[0-9a-fA-F]+)|(?<name>sol|ast|midast|lt|LT|gt|GT|excl));?/gu;
const markerCharacters = new Set(["/", "*", "<", ">", "!", "-"]);
// 고전 script가 줄 머리로 보는 자리: 줄 첫머리, 또는 같은 줄에서 닫힌 블록 주석 뒤. 그 뒤 공백을 지나 `-->`가 오면 HTML 꼴 주석이다.
const htmlCloseComment = /^(?:[^\n]*\*\/)?(?<space>[^\S\n]*)-->/gmu;
// script·속성 값 속 줄 주석은 `</script>`·`</style>`의 `<`나 속성 값을 닫는 따옴표 앞에서도 끝난다.
const htmlEnds = /[<"']/gu;

/**
 * HTML 주석, `<!`(뒤가 `--`가 아닐 때)·`<?`·이름 없는 `</`로 여는 bogus comment, `<script>`·`<style>`·속성 값 속 `/* *\/`·`//`,
 * 고전 script의 HTML 꼴 주석(줄에서 공백이나 닫힌 블록 주석 뒤에 온 `-->`부터 줄 끝까지). 그 공백에 스페이스·탭 밖의 글자가 있으면 멈춘다.
 */
function htmlComments(source: Source): Found[] {
  for (const reference of source.text.matchAll(markerReference)) {
    const { decimal, hex, name } = reference.groups ?? {};
    const code =
      decimal === undefined
        ? hex === undefined
          ? undefined
          : Number.parseInt(hex, 16)
        : Number.parseInt(decimal, 10);
    if (
      name !== undefined ||
      (code !== undefined && markerCharacters.has(String.fromCodePoint(code)))
    )
      source.fail("UNSUPPORTED_SHAPE", reference.index);
  }
  return countedOnce(source, [
    ...markedBlocks(source, /<!--/gu, "-->"),
    ...markedBlocks(source, /<!(?!--)|<\?|<\/(?![A-Za-z>])/gu, ">"),
    ...markedBlocks(source, /\/\*/gu, "*/"),
    ...markedLines(source, "//", { ends: htmlEnds }),
    ...[...source.text.matchAll(htmlCloseComment)].flatMap((match) => {
      const start = match.index + match[0].length - "-->".length;
      if (/[^ \t]/u.test(match.groups?.["space"] ?? ""))
        source.fail("UNSUPPORTED_SHAPE", start);
      return lineCandidates(source, start, "-->", { ends: htmlEnds });
    }),
  ]);
}

const rustRawString = /(?<!\w)[bc]?r(#*)"/uy;

function rustComments(source: Source): ScannedComment[] {
  const { text } = source;
  const found: ScannedComment[] = [];
  for (let at = 0; at < text.length;) {
    const raw = matchAt(rustRawString, text, at);
    if (text.startsWith("//", at)) {
      const doc = /^\/\/(?:\/(?!\/)|!)/u.test(text.slice(at, at + 4));
      found.push(source.lineComment(at, text.slice(at, doc ? at + 3 : at + 2)));
      at = source.lineEnd(at);
    } else if (text.startsWith("/*", at)) {
      const close = source.nestedBlockClose(at);
      found.push(source.blockComment(at, "/*", close, "*/"));
      at = close + 2;
    } else if (raw) {
      const close = `"${raw[1] ?? ""}`;
      at = source.find(close, at + raw[0].length, at) + close.length;
    } else if (text[at] === '"') at = source.skipQuoted(at, { escape: "\\" });
    else if (text[at] === "'") at = afterRustQuote(source, at);
    else at++;
  }
  return found;
}

/** 글자 하나(`'x'`, `'\''`, `'\u{1F600}'`)면 그 뒤로, lifetime(`'a`)이면 따옴표 하나만 넘는다. */
function afterRustQuote(source: Source, at: number): number {
  const { text } = source;
  if (text[at + 1] === "\\") {
    const escaped = text.startsWith("u{", at + 2)
      ? source.find("}", at + 2, at) + 1
      : at + 3;
    const close = source.find("'", escaped, at);
    if (text.slice(at, close).includes("\n")) source.fail("UNCLOSED", at);
    return close + 1;
  }
  const width = (text.codePointAt(at + 1) ?? 0) > 0xffff ? 2 : 1;
  return text[at + 1 + width] === "'" ? at + 2 + width : at + 1;
}

/** PostgreSQL은 블록 주석을 겹쳐 쓸 수 있는데 후보는 첫 `*\/`에서 끝나므로, 후보 안에 `/*`가 또 있으면 멈춘다. */
function sqlComments(source: Source): Found[] {
  const blocks = markedBlocks(source, /\/\*/gu, "*/");
  for (const { start, end } of blocks) {
    const inner = source.text.slice(start + 2, end).indexOf("/*");
    if (inner !== -1) source.fail("UNSUPPORTED_SHAPE", start + 2 + inner);
  }
  return countedOnce(source, [...markedLines(source, "--"), ...blocks]);
}

const cssComments = (source: Source): Found[] =>
  countedOnce(source, markedBlocks(source, /\/\*/gu, "*/"));

function tomlComments(source: Source): ScannedComment[] {
  const { text } = source;
  const found: ScannedComment[] = [];
  for (let at = 0; at < text.length;) {
    if (text[at] === "#") {
      found.push(source.lineComment(at, "#"));
      at = source.lineEnd(at);
    } else if (text.startsWith("'''", at))
      at = source.find("'''", at + 3, at) + 3;
    else if (text.startsWith('"""', at)) at = afterBasicMultiline(source, at);
    else if (text[at] === "'") at = source.find("'", at + 1, at) + 1;
    else if (text[at] === '"') at = source.skipQuoted(at, { escape: "\\" });
    else at++;
  }
  return found;
}

function afterBasicMultiline(source: Source, start: number): number {
  for (let at = start + 3; at < source.text.length; at++) {
    if (source.text[at] === "\\") at++;
    else if (source.text.startsWith('"""', at)) return at + 3;
  }
  return source.fail("UNCLOSED", start);
}

/** 앞 공백 다음 첫 글자가 `#`인 줄만 주석이다. */
const hashlineComments = (source: Source): Found[] =>
  markedLines(source, "#")
    .filter(({ start }) => source.atLineHead(start))
    .map(({ comment }) => comment);

const iniComments = (source: Source): Found[] =>
  countedOnce(source, [
    ...markedLines(source, "#"),
    ...markedLines(source, ";"),
  ]);

/**
 * 머리(첫 줄부터 `#` 줄만 이어지는 곳)의 줄 머리 주석은 parser directive 자리다. Docker가 줄 끝 `\`로 다음 줄을 잇는 모양과
 * 이음 글자를 바꾸는 escape directive는 주석이 어디서 끝나는지 따라 읽지 않고 멈춘다.
 */
function dockerfileComments(source: Source): Found[] {
  const { text } = source;
  const header = text.split("\n").findIndex((line) => !/^\s*#/u.test(line));
  const taken = markedLines(source, "#", { ends: shellEnds }).map(
    (candidate): Taken => {
      const written = text.slice(candidate.start, candidate.end);
      if (/\\[ \t]*$/u.test(written))
        source.fail("UNSUPPORTED_SHAPE", candidate.start);
      if (
        !source.atLineHead(candidate.start) ||
        (header !== -1 && candidate.comment.line > header)
      )
        return candidate;
      if (/^#\s*escape\s*=/iu.test(written))
        source.fail("UNSUPPORTED_SHAPE", candidate.start);
      return {
        ...candidate,
        comment: { ...candidate.comment, place: "header" },
      };
    }
  );
  return countedOnce(source, taken);
}

const textComments = (source: Source): Found[] =>
  countedOnce(source, markedLines(source, "#"));

function jsoncComments(source: Source): ScannedComment[] {
  // 주석을 가르는 것은 토큰이라, 토큰을 읽지 못하면(닫히지 않은 글·블록) 그 토큰을 연 자리에서 멈춘다.
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    source.text,
    () => source.fail("UNPARSABLE", scanner.getTokenStart())
  );
  const found: ScannedComment[] = [];
  for (let ended = false; !ended;)
    switch (scanner.scan()) {
      case ts.SyntaxKind.EndOfFileToken:
        ended = true;
        break;
      case ts.SyntaxKind.SingleLineCommentTrivia:
        found.push(source.lineComment(scanner.getTokenStart(), "//"));
        break;
      case ts.SyntaxKind.MultiLineCommentTrivia:
        found.push(
          source.blockComment(
            scanner.getTokenStart(),
            "/*",
            scanner.getTokenEnd() - 2,
            "*/"
          )
        );
        break;
      default:
        break;
    }
  return found;
}

/** CST의 어느 깊이에 있든 주석 토큰의 자리를 모은다. */
function yamlCommentOffsets(node: unknown, found: number[]) {
  if (Array.isArray(node)) {
    for (const item of node) yamlCommentOffsets(item, found);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  if (
    "type" in node &&
    node.type === "comment" &&
    "offset" in node &&
    typeof node.offset === "number"
  ) {
    found.push(node.offset);
    return;
  }
  for (const value of Object.values(node)) yamlCommentOffsets(value, found);
}

/** YAML 주석과 스크립트 값의 후보. `run: | # 설명`의 설명은 YAML 주석이자 run 값 머리의 `#`라 한 번만 센다. */
function yamlComments(source: Source): Found[] {
  const documents = parseAllDocuments(source.text);
  for (const document of documents) {
    const [error] = document.errors;
    if (error) source.fail("UNPARSABLE", error.pos[0]);
  }
  const tokens: number[] = [];
  yamlCommentOffsets([...new Parser().parse(source.text)], tokens);
  const scripts = new Map<number, Taken[]>();
  for (const document of documents) scriptValues(source, document, scripts);
  return countedOnce(source, [
    ...tokens.map((offset) => ({
      start: offset,
      end: source.lineEnd(offset),
      comment: source.lineComment(offset, "#"),
    })),
    ...[...scripts.values()].flat(),
  ]);
}

/**
 * 스크립트일 수 있는 글 값을 넓게 잡는다: 여러 줄 값은 모두(`with.script`·compose `command` 등) `#`·`<# #>`·`//`·`/* *\/`로,
 * 한 줄 값은 열쇠 이름이 `run`(대소문자 무관, alias 열쇠 포함)일 때 `#`·`<# #>`로. alias 값은 그 원본에서 한 번 읽는다.
 * 파일의 줄과 값의 줄이 같은 literal 블록(`|`)과 한 줄 값만 읽고, 접히는 값과 escape가 든 큰따옴표 값은 글자가 달라져 멈춘다.
 */
function scriptValues(
  source: Source,
  document: Document.Parsed,
  scripts: Map<number, Taken[]>
) {
  const resolve = (node: unknown) =>
    isAlias(node) ? node.resolve(document) : node;
  const read = (from: number, to: number, markers: "script" | "run") => {
    if (scripts.has(from)) return;
    scripts.set(from, [
      ...markedBlocks(source, /<#/gu, "#>", { from, to }),
      ...markedLines(source, "#", { from, to, ends: shellEnds }),
      ...(markers === "script"
        ? [
            ...markedBlocks(source, /\/\*/gu, "*/", { from, to }),
            ...markedLines(source, "//", { from, to }),
          ]
        : []),
    ]);
  };
  const oneLine = ([start, end]: [number, number, number]) =>
    source.lineOf(start) === source.lineOf(end - 1);
  visit(document, {
    Scalar(_, value) {
      if (!value.range || oneLine(value.range)) return;
      if (value.type !== "BLOCK_LITERAL")
        source.fail("UNSUPPORTED_SHAPE", value.range[0]);
      read(value.range[0], value.range[1], "script");
    },
    Pair(_, pair) {
      const key = resolve(pair.key);
      const value = resolve(pair.value);
      if (!isScalar(key) || String(key.value).toLowerCase() !== "run") return;
      if (!isScalar(value) || !value.range || !oneLine(value.range)) return;
      const [start, end] = value.range;
      // 따옴표 값은 따옴표 안쪽을 읽는다: 값 속 셸 주석은 닫는 따옴표 앞에서 끝난다.
      switch (value.type) {
        case "QUOTE_DOUBLE":
          if (source.text.slice(start, end).includes("\\"))
            source.fail("UNSUPPORTED_SHAPE", start);
          read(start + 1, end - 1, "run");
          break;
        case "QUOTE_SINGLE":
          read(start + 1, end - 1, "run");
          break;
        case "PLAIN":
        case "BLOCK_FOLDED":
        case "BLOCK_LITERAL":
        case undefined:
          read(start, end, "run");
          break;
      }
    },
  });
}

type Syntax = {
  scan: (source: Source) => Found[];
  line: readonly string[];
  block: readonly (readonly [open: string, close: string])[];
};

/** 형식마다 그 판독기와 주석 표시. 시험은 이 표의 표시로 모든 형식의 판정 표를 돈다. */
const formats = {
  rust: {
    scan: rustComments,
    line: ["//", "///", "//!"],
    block: [["/*", "*/"]],
  },
  sql: { scan: sqlComments, line: ["--"], block: [["/*", "*/"]] },
  shell: { scan: shellComments, line: ["#"], block: [] },
  powershell: { scan: powershellComments, line: ["#"], block: [["<#", "#>"]] },
  css: { scan: cssComments, line: [], block: [["/*", "*/"]] },
  html: {
    scan: htmlComments,
    line: ["//"],
    block: [
      ["<!--", "-->"],
      ["/*", "*/"],
    ],
  },
  dockerfile: { scan: dockerfileComments, line: ["#"], block: [] },
  toml: { scan: tomlComments, line: ["#"], block: [] },
  hashline: { scan: hashlineComments, line: ["#"], block: [] },
  ini: { scan: iniComments, line: ["#", ";"], block: [] },
  text: { scan: textComments, line: ["#"], block: [] },
  jsonc: { scan: jsoncComments, line: ["//"], block: [["/*", "*/"]] },
  yaml: { scan: yamlComments, line: ["#"], block: [] },
} satisfies Record<string, Syntax>;
export type CommentFormat = keyof typeof formats;

export const commentSyntax: Readonly<Record<CommentFormat, Syntax>> = formats;

type Exemption = {
  format: CommentFormat;
  place: Place | "anywhere";
  shape: RegExp;
  times: number;
};

/**
 * 주석 문법으로 적지만 도구가 읽는 줄. 형식·자리·모양(표시까지 전체 일치)·횟수(`key` 묶음마다)가 다 맞을 때만 주석이 아니다.
 * 스캐너는 면제를 모르고, `commentsIn`이 이 표만 보고 거른다.
 */
const exemptions: Exemption[] = [
  // 셸 파일이 고르는 해석기 줄(`#!/경로`와 인수 하나).
  {
    format: "shell",
    place: "file-start",
    shape: /^#!\/\S+(?: [^\s#]+)?$/u,
    times: 1,
  },
  // BuildKit parser directive(열쇠마다 한 번, 공백 없는 값). escape directive는 판독기가 멈춘다.
  {
    format: "dockerfile",
    place: "header",
    shape: /^#\s*(?<key>syntax|check)\s*=\s*\S+\s*$/iu,
    times: 1,
  },
  // drizzle 마이그레이션 실행기가 문장을 나누는 표시.
  {
    format: "sql",
    place: "anywhere",
    shape: /^--> statement-breakpoint$/u,
    times: Number.POSITIVE_INFINITY,
  },
];

/** Docker는 머리에서 directive가 아닌 줄을 만나면 그 뒤 머리 줄도 directive로 읽지 않는다. */
function withoutExempted(
  format: CommentFormat,
  found: Found[]
): ScannedComment[] {
  const rules = exemptions.filter((rule) => rule.format === format);
  const used = new Map<string, number>();
  let header = true;
  const kept: ScannedComment[] = [];
  for (const { place, ...comment } of found) {
    const text = `${comment.open}${comment.lines.join("\n")}${comment.close}`;
    const key = exemptionKey(rules, text, (rule) =>
      placed(rule.place, place, header)
    );
    const times = key === undefined ? 0 : (used.get(key.name) ?? 0);
    if (key !== undefined && times < key.rule.times) {
      used.set(key.name, times + 1);
      continue;
    }
    if (place === "header") header = false;
    kept.push(comment);
  }
  return kept;
}

/** 자리와 모양이 맞는 면제와, 그 횟수를 세는 묶음 이름(면제마다, 모양의 `key`가 있으면 그 값마다). */
function exemptionKey(
  rules: Exemption[],
  text: string,
  inPlace: (rule: Exemption) => boolean
): { rule: Exemption; name: string } | undefined {
  for (const [index, rule] of rules.entries()) {
    const match = inPlace(rule) ? rule.shape.exec(text) : null;
    if (match)
      return {
        rule,
        name: `${index}:${match.groups?.["key"]?.toLowerCase() ?? ""}`,
      };
  }
  return undefined;
}

function placed(
  rule: Exemption["place"],
  place: Place | undefined,
  header: boolean
): boolean {
  switch (rule) {
    case "anywhere":
      return true;
    case "file-start":
      return place === "file-start";
    case "header":
      return place === "header" && header;
  }
}

/**
 * 파일의 주석 후보를 파일 순서로 낸다. 주석 문법이 있는 형식만 읽는다. 줄바꿈으로 읽힐 수 있는 다른 글자(CR 하나, U+2028·U+2029,
 * 폼 피드)가 든 파일은 줄 번호와 줄 주석의 끝이 도구마다 달라 멈춘다.
 */
export function commentsIn(file: string, text: string): ScannedComment[] {
  const format = fileFormat(file);
  if (format === undefined || format === "code" || format === "no-comments")
    throw new CommentScanFailure("UNKNOWN_FORMAT", file, 1);
  const source = new Source(file, text.replace(/\r\n/gu, "\n"));
  const otherBreak = source.text.search(/[\r\u2028\u2029\f]/u);
  if (otherBreak !== -1) source.fail("UNSUPPORTED_SHAPE", otherBreak);
  return withoutExempted(format, formats[format].scan(source));
}
