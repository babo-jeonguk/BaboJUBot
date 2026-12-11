// JS/TS 밖 형식의 주석을 줄 번호와 함께 모은다. 읽지 못하는 모양은 지나치지 않고 CommentScanFailure로 멈춘다.
import path from "node:path";
import ts from "typescript";
import {
  type Document,
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseAllDocuments,
  Parser,
} from "yaml";
import { codeFormatNames } from "./test-files.mjs";

export type ScannedComment = {
  line: number;
  endLine: number;
  marker?: string;
  lines: string[];
};

export type ScanFailureCode =
  "UNCLOSED" | "UNSUPPORTED_SHAPE" | "UNPARSABLE" | "UNKNOWN_FORMAT";

export class CommentScanFailure extends Error {
  readonly code: ScanFailureCode;
  readonly path: string;
  readonly line: number;

  constructor(code: ScanFailureCode, file: string, line: number) {
    super(`${file}:${line}: ${code}`);
    this.name = "CommentScanFailure";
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
  ".txt": "hashline",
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

/** 글과 그 줄 번호. 다른 파일 안에 든 셸(workflow `run`, Dockerfile `RUN`)은 `fileLine`으로 바깥 파일의 줄을 낸다. */
class Source {
  readonly path: string;
  readonly text: string;
  readonly #fileLine: (line: number) => number;
  readonly #embedded: boolean;
  readonly #starts: number[] = [0];

  constructor(file: string, text: string, fileLine?: (line: number) => number) {
    this.path = file;
    this.text = text;
    this.#fileLine = fileLine ?? ((line) => line);
    this.#embedded = fileLine !== undefined;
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
    return this.#fileLine(
      this.#starts.findLastIndex((start) => start <= at) + 1
    );
  }

  fail(code: ScanFailureCode, offset: number): never {
    throw new CommentScanFailure(code, this.path, this.lineOf(offset));
  }

  lineEnd(offset: number): number {
    const end = this.text.indexOf("\n", offset);
    return end === -1 ? this.text.length : end;
  }

  /** `start`에서 시작하는 줄 주석: 표시 `marker` 뒤부터 `end`(기본은 줄 끝)까지가 글이다. */
  lineComment(start: number, marker: string, end = this.lineEnd(start)): Found {
    const line = this.lineOf(start);
    const comment = {
      line,
      endLine: line,
      marker,
      lines: [this.text.slice(start + marker.length, end)],
    };
    return start === 0 && !this.#embedded
      ? { ...comment, place: "file-start" }
      : comment;
  }

  /** `start`에서 연 표시(`open` 글자)와 `close`에서 닫는 표시 사이의 글. 줄마다 앞 공백과 `*` 하나를 뗀다. */
  blockComment(start: number, open: number, close: number): ScannedComment {
    return {
      line: this.lineOf(start),
      endLine: this.lineOf(close),
      lines: this.text
        .slice(start + open, close)
        .split("\n")
        .map((line) => line.replace(/^\s*\*?/u, "")),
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

// 꼬리표는 따옴표 속이면 어떤 글자든, 아니면 셸 낱말이다. `\EOF`·따옴표 꼬리표는 본문을 펼치지 않는다.
const heredocStart =
  /<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|<>()'"\\`]+))/uy;

/**
 * `#` 바로 앞에 읽은 것. 줄 머리·공백 뒤면 주석이 시작되고, 낱말 뒤면 낱말 안의 글자다.
 * 연산자(`| & ; ( ) < >`) 뒤는 셸마다 다르게 읽어 멈춘다.
 */
type Before = "blank" | "word" | "operator";

/** 셸이 읽는 대로 따옴표·치환·산술·heredoc 본문을 건너뛰며 `#` 주석을 모은다. */
class ShellReader {
  readonly found: Found[] = [];
  readonly #source: Source;
  readonly #heredocs: { tag: string; tabs: boolean; at: number }[] = [];

  constructor(source: Source) {
    this.#source = source;
  }

  /** `stop`(`)`·`` ` ``)까지 명령으로 읽고 그 다음 자리를 낸다. 없으면 `opened`에서 닫히지 않은 것이다. */
  command(
    from: number,
    stop?: ")" | "`",
    opened = from,
    start: Before = "blank"
  ): number {
    const { text } = this.#source;
    let depth = 0;
    let at = from;
    let before = start;
    while (at < text.length) {
      const char = text[at];
      if (char === stop && (stop === "`" || depth === 0)) return at + 1;
      const heredoc = char === "<" ? matchAt(heredocStart, text, at) : null;
      let after: Before = "word";
      if (char === "\n") {
        at = this.#heredocBodies(at + 1);
        after = "blank";
      } else if (char === " " || char === "\t") {
        at++;
        after = "blank";
      } else if (text.startsWith("\\\n", at)) {
        // 이어지는 줄은 셸이 `\`와 줄바꿈을 지우고 붙여 읽는다.
        at += 2;
        after = before;
      } else if (char === "\\") at += 2;
      else if (char === "'") at = this.#source.skipQuoted(at);
      else if (char === '"') at = this.#doubleQuoted(at);
      else if (char === "`") at = this.command(at + 1, "`", at, "operator");
      else if (char === "$") at = this.#dollar(at, false);
      else if (text.startsWith("((", at)) {
        at = this.#doubleParen(at, before);
        after = "operator";
      } else if (char === "(" || char === ")") {
        depth = char === "(" ? depth + 1 : Math.max(0, depth - 1);
        at++;
        after = "operator";
      } else if (text.startsWith("<<<", at)) {
        at += 3;
        after = "operator";
      } else if (heredoc) {
        const [whole, tabs, single, double, bare] = heredoc;
        const tag = single ?? double ?? bare ?? "";
        this.#heredocs.push({ tag, tabs: tabs === "-", at });
        at += whole.length;
      } else if (/[;&|<>]/u.test(char ?? "")) {
        at++;
        after = "operator";
      } else if (char === "#") at = this.#hash(at, before, stop, opened);
      else at++;
      before = after;
    }
    if (stop) this.#source.fail("UNCLOSED", opened);
    const open = this.#heredocs[0];
    if (open) this.#source.fail("UNCLOSED", open.at);
    return at;
  }

  /** 명령 머리의 `((`는 산술이고, 낱말에 붙은 `((`는 셸 문법이 아니다. */
  #doubleParen(at: number, before: Before): number {
    switch (before) {
      case "blank":
      case "operator":
        return this.#arithmetic(at);
      case "word":
        return this.#source.fail("UNSUPPORTED_SHAPE", at);
    }
  }

  /** `#` 다음 자리. 주석이면 모으고 그 끝(줄 끝, 또는 닫는 `` ` ``)으로 간다. */
  #hash(
    at: number,
    before: Before,
    stop: ")" | "`" | undefined,
    opened: number
  ) {
    switch (before) {
      case "word":
        return at + 1;
      case "operator":
        return this.#source.fail("UNSUPPORTED_SHAPE", at);
      case "blank": {
        const end =
          stop === "`"
            ? Math.min(
                this.#source.lineEnd(at),
                this.#source.find("`", at, opened)
              )
            : this.#source.lineEnd(at);
        this.found.push(this.#source.lineComment(at, "#", end));
        return end;
      }
    }
  }

  #heredocBodies(from: number): number {
    const { text } = this.#source;
    let at = from;
    for (const heredoc of this.#heredocs.splice(0)) {
      for (;;) {
        if (at >= text.length) this.#source.fail("UNCLOSED", heredoc.at);
        const end = this.#source.lineEnd(at);
        const line = text.slice(at, end);
        at = end + 1;
        if ((heredoc.tabs ? line.replace(/^\t+/u, "") : line) === heredoc.tag)
          break;
      }
    }
    return Math.min(at, text.length);
  }

  #doubleQuoted(open: number): number {
    const { text } = this.#source;
    for (let at = open + 1; at < text.length;) {
      const char = text[at];
      if (char === '"') return at + 1;
      if (char === "\\") at += 2;
      else if (char === "$") at = this.#dollar(at, true);
      else if (char === "`") at = this.command(at + 1, "`", at, "operator");
      else at++;
    }
    return this.#source.fail("UNCLOSED", open);
  }

  /** `$((`·`$(`·`${`는 그 끝까지, ANSI-C 따옴표 `$'`는 읽지 않는다(따옴표 속 `$'`는 글자다). */
  #dollar(at: number, quoted: boolean): number {
    const { text } = this.#source;
    if (text.startsWith("$((", at)) return this.#arithmetic(at + 1);
    if (text.startsWith("$(", at))
      return this.command(at + 2, ")", at, "operator");
    if (text.startsWith("${", at)) return this.#braced(at);
    if (!quoted && text[at + 1] === "'")
      this.#source.fail("UNSUPPORTED_SHAPE", at);
    return at + 1;
  }

  #arithmetic(open: number): number {
    const { text } = this.#source;
    let depth = 0;
    for (let at = open; at < text.length; at++) {
      if (text[at] === "(") depth++;
      else if (text[at] === ")" && --depth === 0) return at + 1;
    }
    return this.#source.fail("UNCLOSED", open);
  }

  #braced(open: number): number {
    const { text } = this.#source;
    let depth = 0;
    for (let at = open + 1; at < text.length; at++) {
      if (text[at] === "\\") at++;
      else if (text[at] === "{") depth++;
      else if (text[at] === "}" && --depth === 0) return at + 1;
    }
    return this.#source.fail("UNCLOSED", open);
  }
}

function shellComments(source: Source): Found[] {
  const reader = new ShellReader(source);
  reader.command(0);
  return reader.found;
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
      found.push(source.blockComment(at, 2, close));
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

const sqlDollarQuote = /(?<![\w$])\$([A-Za-z_]\w*)?\$/uy;
const sqlEscapeString = /(?<![\w$])[eE]'/uy;

function sqlComments(source: Source): ScannedComment[] {
  const { text } = source;
  const found: ScannedComment[] = [];
  for (let at = 0; at < text.length;) {
    const dollar = matchAt(sqlDollarQuote, text, at);
    if (text.startsWith("--", at)) {
      found.push(source.lineComment(at, "--"));
      at = source.lineEnd(at);
    } else if (text.startsWith("/*", at)) {
      const close = source.nestedBlockClose(at);
      found.push(source.blockComment(at, 2, close));
      at = close + 2;
    } else if (dollar)
      at = source.find(dollar[0], at + dollar[0].length, at) + dollar[0].length;
    else if (matchAt(sqlEscapeString, text, at))
      at = source.skipQuoted(at + 1, { escape: "\\", doubled: true });
    else if (text[at] === "'" || text[at] === '"')
      at = source.skipQuoted(at, { doubled: true });
    else at++;
  }
  return found;
}

const hereStringStart = /@(["'])[ \t]*\n/uy;

function powershellComments(source: Source): ScannedComment[] {
  const { text } = source;
  const found: ScannedComment[] = [];
  for (let at = 0; at < text.length;) {
    const hereString = matchAt(hereStringStart, text, at);
    const char = text[at];
    if (char === "`") at += 2;
    else if (text.startsWith("<#", at)) {
      const close = source.find("#>", at + 2, at);
      found.push(source.blockComment(at, 2, close));
      at = close + 2;
    } else if (char === "#") {
      const before = text[at - 1] ?? "\n";
      if (/[\p{L}\p{N}_]/u.test(before)) at++;
      else if (!/\s/u.test(before)) source.fail("UNSUPPORTED_SHAPE", at);
      else {
        found.push(source.lineComment(at, "#"));
        at = source.lineEnd(at);
      }
    } else if (hereString) {
      const close = `\n${hereString[1] ?? ""}@`;
      at = source.find(close, at + hereString[0].length - 1, at) + close.length;
    } else if (char === "'") at = source.skipQuoted(at, { doubled: true });
    else if (char === '"')
      at = source.skipQuoted(at, { escape: "`", doubled: true });
    else at++;
  }
  return found;
}

const cssUrl = /(?<![\w-])url\(\s*/iuy;

function cssComments(source: Source): ScannedComment[] {
  const { text } = source;
  const found: ScannedComment[] = [];
  for (let at = 0; at < text.length;) {
    const url = matchAt(cssUrl, text, at);
    const char = text[at];
    if (text.startsWith("/*", at)) {
      const close = source.find("*/", at + 2, at);
      found.push(source.blockComment(at, 2, close));
      at = close + 2;
    } else if (char === "'" || char === '"')
      at = source.skipQuoted(at, { escape: "\\" });
    else if (url) {
      const start = at + url[0].length;
      if (text[start] === "'" || text[start] === '"') at = start;
      else {
        const close = source.find(")", start, at);
        if (text.slice(start, close).includes("/*"))
          source.fail("UNSUPPORTED_SHAPE", at);
        at = close + 1;
      }
    } else at++;
  }
  return found;
}

const htmlTag = /<(\/?)([A-Za-z][\w-]*)?/uy;

function htmlComments(source: Source): ScannedComment[] {
  const { text } = source;
  const found: ScannedComment[] = [];
  for (let at = 0; at < text.length;) {
    if (text.startsWith("<!--", at)) {
      const close = source.find("-->", at + 4, at);
      found.push(source.blockComment(at, 4, close));
      at = close + 3;
    } else if (text[at] === "<" && /[A-Za-z/!?]/u.test(text[at + 1] ?? ""))
      at = afterHtmlTag(source, at);
    else at++;
  }
  return found;
}

/**
 * 태그 끝 다음 자리(따옴표로 연 값 속 `>`는 넘는다). `<textarea>`·`<title>`의 내용은 글이라 닫는 태그까지 넘고,
 * 내용이 있는 `<script>`·`<style>`은 그 안의 주석 문법을 읽지 않으므로 멈춘다.
 */
function afterHtmlTag(source: Source, at: number): number {
  const { text } = source;
  let end = at + 1;
  while (text[end] !== ">") {
    if (end >= text.length) source.fail("UNCLOSED", at);
    if (text[end] !== '"' && text[end] !== "'") end++;
    else if (/=\s*$/u.test(text.slice(at, end))) end = source.skipQuoted(end);
    // 따옴표는 `=` 바로 뒤에서만 값을 연다. 다른 자리의 따옴표는 HTML이 글자로 읽는 문법 오류라 읽지 않는다.
    else source.fail("UNSUPPORTED_SHAPE", end);
  }
  const [, closing, name = ""] = matchAt(htmlTag, text, at) ?? [];
  const code = /^(?:script|style)$/iu.test(name);
  if (closing || text[end - 1] === "/") return end + 1;
  if (!code && !/^(?:textarea|title)$/iu.test(name)) return end + 1;
  const close = text.toLowerCase().indexOf(`</${name.toLowerCase()}`, end);
  if (close === -1) source.fail("UNCLOSED", at);
  if (code && text.slice(end + 1, close).trim())
    source.fail("UNSUPPORTED_SHAPE", at);
  return close;
}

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

/** 앞 공백 다음 첫 글자가 `marker`인 줄만 주석이다. */
const wholeLineComments =
  (marker: RegExp) =>
  (source: Source): ScannedComment[] =>
    source.text.split("\n").flatMap((text, index) => {
      const found = marker.exec(text);
      const line = index + 1;
      if (!found) return [];
      const lines = [text.slice(found.index + found[0].length)];
      return [{ line, endLine: line, marker: found[0], lines }];
    });

const dockerEscapeDirective = /^\s*#\s*escape\s*=/iu;
const dockerHeredoc = /<<-?\s*["']?[A-Za-z_]/u;

/** 명령 글이 셸 형식(JSON 배열이 아님)으로 셸에 넘어가는 명령인지. */
function dockerShellForm(keyword: string, rest: string): boolean {
  switch (keyword.toUpperCase()) {
    case "RUN":
    case "CMD":
    case "ENTRYPOINT":
      return !/^\s*(?:--\S+\s+)*\[/u.test(rest);
    case "HEALTHCHECK": {
      const command = /^\s*(?:--\S+\s+)*CMD\b(.*)$/isu.exec(rest)?.[1];
      return command !== undefined && !/^\s*\[/u.test(command);
    }
    case "ONBUILD": {
      const [, inner = "", innerRest = ""] =
        /^\s*(\S+)(.*)$/su.exec(rest) ?? [];
      return dockerShellForm(inner, innerRest);
    }
    default:
      return false;
  }
}

/**
 * `#` 줄이 주석이다(명령의 이어지는 줄 사이에 있어도 Docker가 뺀다). 셸 형식 명령의 글은 `sh`로 읽는다.
 * heredoc, 머리에서 escape 글자를 바꾸는 directive, 셸을 바꾸는 `SHELL`은 읽지 않는다.
 */
function dockerfileComments(source: Source): Found[] {
  const found: Found[] = [];
  let header = true;
  let instruction:
    { shell: boolean; pieces: { text: string; line: number }[] } | undefined;
  for (const [index, text] of source.text.split("\n").entries()) {
    const line = index + 1;
    if (/^\s*#/u.test(text)) {
      if (header && dockerEscapeDirective.test(text))
        throw new CommentScanFailure("UNSUPPORTED_SHAPE", source.path, line);
      const lines = [text.slice(text.indexOf("#") + 1)];
      const comment = { line, endLine: line, marker: "#", lines };
      found.push(header ? { ...comment, place: "header" } : comment);
      continue;
    }
    header = false;
    if (dockerHeredoc.test(text))
      throw new CommentScanFailure("UNSUPPORTED_SHAPE", source.path, line);
    if (!instruction) {
      if (!text.trim()) continue;
      const [, keyword = "", rest = ""] = /^\s*(\S+)(.*)$/su.exec(text) ?? [];
      if (/^shell$/iu.test(keyword))
        throw new CommentScanFailure("UNSUPPORTED_SHAPE", source.path, line);
      instruction = { shell: dockerShellForm(keyword, rest), pieces: [] };
      instruction.pieces.push({ text: rest, line });
    } else if (text.trim()) instruction.pieces.push({ text, line });
    if (!/\\\s*$/u.test(text)) {
      if (instruction.shell)
        found.push(...dockerShellComments(source.path, instruction.pieces));
      instruction = undefined;
    }
  }
  if (instruction?.shell)
    found.push(...dockerShellComments(source.path, instruction.pieces));
  return found.sort((a, b) => a.line - b.line);
}

function dockerShellComments(
  file: string,
  pieces: { text: string; line: number }[]
) {
  const fileLine = (line: number) => {
    const piece = pieces[line - 1];
    if (!piece) throw new Error(`line ${line} is outside the instruction text`);
    return piece.line;
  };
  const comments = shellComments(
    new Source(file, pieces.map((piece) => piece.text).join("\n"), fileLine)
  );
  const last = pieces.at(-1)?.line;
  for (const comment of comments)
    // Docker가 줄 끝 `\`를 지우고 이으므로, 이어지는 줄의 셸 주석은 다음 줄까지 삼킨다.
    if (comment.line !== last && /\\\s*$/u.test(comment.lines.join("")))
      throw new CommentScanFailure("UNSUPPORTED_SHAPE", file, comment.line);
  return comments;
}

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
            2,
            scanner.getTokenEnd() - 2
          )
        );
        break;
      default:
        break;
    }
  return found;
}

/** CST의 어느 깊이에 있든 주석 토큰을 모은다. */
function yamlCommentTokens(
  node: unknown,
  found: { offset: number; source: string }[]
) {
  if (Array.isArray(node)) {
    for (const item of node) yamlCommentTokens(item, found);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  if (
    "type" in node &&
    node.type === "comment" &&
    "offset" in node &&
    typeof node.offset === "number" &&
    "source" in node &&
    typeof node.source === "string"
  ) {
    found.push({ offset: node.offset, source: node.source });
    return;
  }
  for (const value of Object.values(node)) yamlCommentTokens(value, found);
}

function yamlComments(source: Source): ScannedComment[] {
  const documents = parseAllDocuments(source.text);
  for (const document of documents) {
    const [error] = document.errors;
    if (error) source.fail("UNPARSABLE", error.pos[0]);
  }
  const tokens: { offset: number; source: string }[] = [];
  yamlCommentTokens([...new Parser().parse(source.text)], tokens);
  const found = tokens.map((token) => source.lineComment(token.offset, "#"));
  for (const document of documents)
    found.push(...new StepReader(source, document).comments());
  // alias로 같은 `run`을 두 번 읽으면 같은 주석이 두 번 나오고, 줄 셈이 두 배가 된다.
  const unique = new Map(
    found.map((comment) => [
      `${comment.line}\n${comment.lines.join("\n")}`,
      comment,
    ])
  );
  return [...unique.values()].sort((a, b) => a.line - b.line);
}

type Shell = "shell" | "powershell";

const startOf = (node: unknown): number => {
  if (!isNode(node) || !node.range)
    throw new Error("a parsed YAML node has no source range");
  return node.range[0];
};

/** GitHub가 workflow로 읽는 곳은 `.github/workflows/` 바로 아래이고, action은 어디든 `action.yml`이다. */
function yamlKind(file: string): "workflow" | "action" | "data" {
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/u.test(file)) return "workflow";
  if (/^action\.ya?ml$/u.test(path.posix.basename(file))) return "action";
  return "data";
}

/**
 * workflow의 `jobs.*.steps[].run`과 composite action의 `runs.steps[].run`을 그 셸로 읽는다.
 * 맨 위부터 모든 층이 같은 확인을 거친다: alias는 따라가고, 기대한 모양이 아니거나 merge 키(`<<`)가 있으면 그 자리에서 멈춘다.
 */
class StepReader {
  readonly #source: Source;
  readonly #document: Document.Parsed;

  constructor(source: Source, document: Document.Parsed) {
    this.#source = source;
    this.#document = document;
  }

  comments(): ScannedComment[] {
    switch (yamlKind(this.#source.path)) {
      case "workflow":
        return this.#workflow();
      case "action":
        return this.#action();
      case "data":
        return [];
    }
  }

  /** 맨 위 map. 빈 문서이거나 map이 아니면 멈춘다. */
  #top() {
    return (
      this.#map(this.#document.contents) ??
      this.#source.fail("UNSUPPORTED_SHAPE", 0)
    );
  }

  /** composite action만 셸 단계를 갖는다(`node*`·`docker` action은 `run`이 없다). */
  #action(): ScannedComment[] {
    const top = this.#top();
    const runs =
      this.#map(top.get("runs", true)) ??
      this.#source.fail("UNSUPPORTED_SHAPE", startOf(top));
    const using = this.#node(runs.get("using", true));
    if (!isScalar(using) || using.value !== "composite") return [];
    const steps =
      this.#seq(runs.get("steps", true)) ??
      this.#source.fail("UNSUPPORTED_SHAPE", startOf(runs));
    return steps.items.flatMap((step) =>
      this.#step(step, startOf(steps), (at) =>
        this.#source.fail("UNSUPPORTED_SHAPE", at)
      )
    );
  }

  #workflow(): ScannedComment[] {
    const top = this.#top();
    const jobs =
      this.#map(top.get("jobs", true)) ??
      this.#source.fail("UNSUPPORTED_SHAPE", startOf(top));
    const found: ScannedComment[] = [];
    for (const { key, value } of jobs.items) {
      const job =
        this.#map(value) ??
        this.#source.fail("UNSUPPORTED_SHAPE", startOf(key));
      const steps = this.#seq(job.get("steps", true));
      for (const step of steps?.items ?? [])
        found.push(
          ...this.#step(
            step,
            startOf(steps),
            (at) =>
              this.#defaultShell(job, at) ??
              this.#defaultShell(top, at) ??
              this.#runnerShell(job.get("runs-on", true), at)
          )
        );
    }
    return found;
  }

  /** 단계의 `run`을 그 셸로 읽는다. 단계가 `shell:`을 정하지 않으면 `fallback`이 정한다. */
  #step(
    node: unknown,
    owner: number,
    fallback: (at: number) => Shell
  ): ScannedComment[] {
    const step =
      this.#map(node) ?? this.#source.fail("UNSUPPORTED_SHAPE", owner);
    const run = this.#node(step.get("run", true));
    if (run === undefined) return [];
    const at = startOf(run);
    const shell = this.#shellNamed(step.get("shell", true), at) ?? fallback(at);
    return runComments(this.#source, run, at, shell);
  }

  /** `defaults.run.shell`(workflow·job)의 셸. */
  #defaultShell(
    owner: { get: (key: string, keepScalar: true) => unknown },
    at: number
  ) {
    const defaults = this.#map(owner.get("defaults", true));
    const run = defaults && this.#map(defaults.get("run", true));
    return run && this.#shellNamed(run.get("shell", true), at);
  }

  /** `shell:` 값의 셸. 값이 없으면 undefined, 읽지 못하는 셸이면 `run`(`at`)에서 멈춘다. */
  #shellNamed(node: unknown, at: number): Shell | undefined {
    const value = this.#node(node);
    if (value === undefined) return undefined;
    const name = isScalar(value) ? value.value : undefined;
    if (name === "bash" || name === "sh") return "shell";
    if (name === "pwsh" || name === "powershell") return "powershell";
    return this.#source.fail("UNSUPPORTED_SHAPE", at);
  }

  /** 값을 정하지 않은 단계는 GitHub가 러너에 따라 bash 또는 pwsh로 돌린다. */
  #runnerShell(node: unknown, at: number): Shell {
    const value = this.#node(node);
    const runner = isScalar(value) ? value.value : undefined;
    if (typeof runner !== "string" || runner.includes("${{"))
      return this.#source.fail("UNSUPPORTED_SHAPE", at);
    return runner.toLowerCase().startsWith("windows") ? "powershell" : "shell";
  }

  #node(node: unknown): unknown {
    return isAlias(node) ? node.resolve(this.#document) : node;
  }

  #map(node: unknown) {
    const value = this.#node(node);
    if (value === undefined || value === null) return undefined;
    if (!isMap(value))
      return this.#source.fail("UNSUPPORTED_SHAPE", startOf(value));
    const merge = value.items.find(
      ({ key }) => isScalar(key) && key.value === "<<"
    );
    if (merge) this.#source.fail("UNSUPPORTED_SHAPE", startOf(merge.key));
    return value;
  }

  #seq(node: unknown) {
    const value = this.#node(node);
    if (value === undefined || value === null) return undefined;
    return isSeq(value)
      ? value
      : this.#source.fail("UNSUPPORTED_SHAPE", startOf(value));
  }
}

/** literal 블록(`|`)은 내용 첫 줄이 머리 다음 줄이고, 한 줄 plain 글은 그 줄이다. 접는 글·따옴표 글은 줄이 어긋나 읽지 않는다. */
function runComments(source: Source, run: unknown, at: number, shell: Shell) {
  if (!isScalar(run) || typeof run.value !== "string" || !run.range)
    return source.fail("UNSUPPORTED_SHAPE", at);
  const first = source.lineOf(at);
  const [start, end] = run.range;
  let line: (index: number) => number;
  switch (run.type) {
    case "BLOCK_LITERAL":
      line = (index) => first + index;
      break;
    case "PLAIN":
      if (source.lineOf(end) !== source.lineOf(start))
        return source.fail("UNSUPPORTED_SHAPE", at);
      line = (index) => first + index - 1;
      break;
    case "BLOCK_FOLDED":
    case "QUOTE_DOUBLE":
    case "QUOTE_SINGLE":
    case undefined:
      return source.fail("UNSUPPORTED_SHAPE", at);
  }
  const inner = new Source(source.path, run.value, line);
  return shell === "shell" ? shellComments(inner) : powershellComments(inner);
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
  html: { scan: htmlComments, line: [], block: [["<!--", "-->"]] },
  dockerfile: { scan: dockerfileComments, line: ["#"], block: [] },
  toml: { scan: tomlComments, line: ["#"], block: [] },
  hashline: { scan: wholeLineComments(/(?<=^\s*)#/u), line: ["#"], block: [] },
  ini: {
    scan: wholeLineComments(/(?<=^\s*)[#;]/u),
    line: ["#", ";"],
    block: [],
  },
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
    const text = `${comment.marker ?? ""}${comment.lines.join("\n")}`;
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

/** 파일의 주석을 파일 순서로 낸다. 주석 문법이 있는 형식만 읽는다. */
export function commentsIn(file: string, text: string): ScannedComment[] {
  const format = fileFormat(file);
  if (format === undefined || format === "code" || format === "no-comments")
    throw new CommentScanFailure("UNKNOWN_FORMAT", file, 1);
  return withoutExempted(
    format,
    formats[format].scan(new Source(file, text.replace(/\r\n/gu, "\n")))
  );
}
