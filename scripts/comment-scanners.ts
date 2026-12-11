// JS/TS 밖 형식의 주석을 줄 번호와 함께 모은다. 읽지 못하는 모양은 지나치지 않고 CommentScanFailure로 멈춘다.
import path from "node:path";
import ts from "typescript";
import {
  type Document,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseAllDocuments,
  Parser,
} from "yaml";
import { codeFormatNames } from "./test-files.mjs";

export type ScannedComment = { line: number; endLine: number; lines: string[] };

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

type CommentFormat =
  | "rust"
  | "sql"
  | "shell"
  | "powershell"
  | "css"
  | "html"
  | "dockerfile"
  | "toml"
  | "hashline"
  | "ini"
  | "jsonc"
  | "yaml";
const commentFormats: CommentFormat[] = [
  "rust",
  "sql",
  "shell",
  "powershell",
  "css",
  "html",
  "dockerfile",
  "toml",
  "hashline",
  "ini",
  "jsonc",
  "yaml",
];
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

const isCommentFormat = (format: FileFormat | undefined) =>
  commentFormats.find((known) => known === format);

/** 글과 그 줄 번호. 다른 파일 안에 든 셸(workflow `run`, Dockerfile `RUN`)은 `fileLine`으로 바깥 파일의 줄을 낸다. */
class Source {
  readonly path: string;
  readonly text: string;
  readonly #fileLine: (line: number) => number;
  readonly #starts: number[] = [0];

  constructor(
    file: string,
    text: string,
    fileLine: (line: number) => number = (line) => line
  ) {
    this.path = file;
    this.text = text;
    this.#fileLine = fileLine;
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

  /** `start`의 주석 표시(`marker` 글자) 뒤부터 줄 끝까지. */
  lineComment(start: number, marker: number): ScannedComment {
    const line = this.lineOf(start);
    const text = this.text.slice(start + marker, this.lineEnd(start));
    return { line, endLine: line, lines: [text] };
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

const heredocStart = /<<(-?)[ \t]*(["']?)([A-Za-z_][\w-]*)\2/uy;

function shellComments(source: Source): ScannedComment[] {
  const { text } = source;
  const found: ScannedComment[] = [];
  const heredocs: { tag: string; tabs: boolean; at: number }[] = [];
  let at = text.startsWith("#!") ? source.lineEnd(0) : 0;
  while (at < text.length) {
    const char = text[at];
    if (char === "\n") {
      at++;
      for (const heredoc of heredocs.splice(0)) {
        for (;;) {
          if (at >= text.length) source.fail("UNCLOSED", heredoc.at);
          const end = source.lineEnd(at);
          const line = text.slice(at, end);
          at = end + 1;
          if ((heredoc.tabs ? line.replace(/^\t+/u, "") : line) === heredoc.tag)
            break;
        }
      }
    } else if (char === "\\") at += 2;
    else if (char === "'") at = source.skipQuoted(at);
    else if (char === '"') at = source.skipQuoted(at, { escape: "\\" });
    else if (char === "$" && text[at + 1] === "'")
      source.fail("UNSUPPORTED_SHAPE", at);
    else if (text.startsWith("<<<", at)) at += 3;
    else if (char === "<" && matchAt(heredocStart, text, at))
      at = addHeredoc(text, at, heredocs);
    else if (
      char === "#" &&
      (at === 0 || /[\s;&|(]/u.test(text[at - 1] ?? ""))
    ) {
      found.push(source.lineComment(at, 1));
      at = source.lineEnd(at);
    } else at++;
  }
  const open = heredocs[0];
  if (open) source.fail("UNCLOSED", open.at);
  return found;
}

function addHeredoc(
  text: string,
  at: number,
  heredocs: { tag: string; tabs: boolean; at: number }[]
): number {
  const [whole = "<<", tabs, , tag = ""] =
    matchAt(heredocStart, text, at) ?? [];
  heredocs.push({ tag, tabs: tabs === "-", at });
  return at + whole.length;
}

const rustRawString = /(?<!\w)[bc]?r(#*)"/uy;

function rustComments(source: Source): ScannedComment[] {
  const { text } = source;
  const found: ScannedComment[] = [];
  for (let at = 0; at < text.length;) {
    const raw = matchAt(rustRawString, text, at);
    if (text.startsWith("//", at)) {
      const doc = /^\/\/(?:\/(?!\/)|!)/u.test(text.slice(at, at + 4));
      found.push(source.lineComment(at, doc ? 3 : 2));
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
// drizzle 마이그레이션 실행기가 문장을 나누는 표시라 글이 아니다. 글자가 조금이라도 다르면 주석이다.
const drizzleBreakpoint = /--> statement-breakpoint(?=\n|$)/uy;

function sqlComments(source: Source): ScannedComment[] {
  const { text } = source;
  const found: ScannedComment[] = [];
  for (let at = 0; at < text.length;) {
    const dollar = matchAt(sqlDollarQuote, text, at);
    const breakpoint = matchAt(drizzleBreakpoint, text, at);
    if (breakpoint) at += breakpoint[0].length;
    else if (text.startsWith("--", at)) {
      found.push(source.lineComment(at, 2));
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
    if (text.startsWith("<#", at)) {
      const close = source.find("#>", at + 2, at);
      found.push(source.blockComment(at, 2, close));
      at = close + 2;
    } else if (
      char === "#" &&
      (at === 0 || /[\s;&|({]/u.test(text[at - 1] ?? ""))
    ) {
      found.push(source.lineComment(at, 1));
      at = source.lineEnd(at);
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

/** 태그 끝 다음 자리. 따옴표 속 `>`는 넘고, 내용이 있는 `<script>`·`<style>`은 그 안의 문법을 읽지 않으므로 멈춘다. */
function afterHtmlTag(source: Source, at: number): number {
  const { text } = source;
  let end = at + 1;
  while (text[end] !== ">") {
    if (end >= text.length) source.fail("UNCLOSED", at);
    end =
      text[end] === '"' || text[end] === "'" ? source.skipQuoted(end) : end + 1;
  }
  const [, closing, name = ""] = matchAt(htmlTag, text, at) ?? [];
  const raw = /^(?:script|style)$/iu.test(name);
  if (!raw || closing || text[end - 1] === "/") return end + 1;
  const close = text.toLowerCase().indexOf(`</${name.toLowerCase()}`, end);
  if (close === -1) source.fail("UNCLOSED", at);
  if (text.slice(end + 1, close).trim()) source.fail("UNSUPPORTED_SHAPE", at);
  return close;
}

function tomlComments(source: Source): ScannedComment[] {
  const { text } = source;
  const found: ScannedComment[] = [];
  for (let at = 0; at < text.length;) {
    if (text[at] === "#") {
      found.push(source.lineComment(at, 1));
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

/** 줄 첫 글자(앞 공백 다음)가 `markers` 가운데 하나인 줄만 주석이다. */
const wholeLineComments =
  (markers: RegExp) =>
  (source: Source): ScannedComment[] =>
    source.text.split("\n").flatMap((text, index) => {
      const marker = markers.exec(text);
      const line = index + 1;
      return marker
        ? [{ line, endLine: line, lines: [text.slice(marker[0].length)] }]
        : [];
    });

const dockerDirective = /^#\s*(syntax|escape|check)\s*=/iu;
const dockerHeredoc = /<<-?\s*["']?[A-Za-z_]/u;

/**
 * 머리의 parser directive를 뺀 `#` 줄이 주석이다(명령의 이어지는 줄 사이에 있어도 Docker가 뺀다).
 * 셸 형식 `RUN`의 명령 글은 셸로 읽는다. heredoc `RUN`과 다른 escape 글자는 읽지 않는다.
 */
function dockerfileComments(source: Source): ScannedComment[] {
  const found: ScannedComment[] = [];
  let directives = true;
  let instruction:
    { run: boolean; pieces: { text: string; line: number }[] } | undefined;
  for (const [index, text] of source.text.split("\n").entries()) {
    const line = index + 1;
    if (directives && dockerDirective.test(text)) {
      if (/^#\s*escape/iu.test(text))
        throw new CommentScanFailure("UNSUPPORTED_SHAPE", source.path, line);
      continue;
    }
    directives = false;
    if (/^\s*#/u.test(text)) {
      found.push({
        line,
        endLine: line,
        lines: [text.slice(text.indexOf("#") + 1)],
      });
      continue;
    }
    if (!instruction) {
      if (!text.trim()) continue;
      const [, keyword = "", rest = ""] = /^\s*(\S+)(.*)$/su.exec(text) ?? [];
      const run =
        keyword.toUpperCase() === "RUN" && !/^\s*(?:--\S+\s+)*\[/u.test(rest);
      instruction = { run, pieces: [] };
      instruction.pieces.push({ text: rest, line });
    } else if (text.trim()) instruction.pieces.push({ text, line });
    if (instruction.run && dockerHeredoc.test(text))
      throw new CommentScanFailure("UNSUPPORTED_SHAPE", source.path, line);
    if (!/\\\s*$/u.test(text)) {
      if (instruction.run)
        found.push(...dockerRunComments(source.path, instruction.pieces));
      instruction = undefined;
    }
  }
  if (instruction?.run)
    found.push(...dockerRunComments(source.path, instruction.pieces));
  return found.sort((a, b) => a.line - b.line);
}

function dockerRunComments(
  file: string,
  pieces: { text: string; line: number }[]
) {
  const fileLine = (line: number) => {
    const piece = pieces[line - 1];
    if (!piece) throw new Error(`line ${line} is outside the RUN text`);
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
  // 닫히지 않은 블록을 파서는 파일 끝에서 알리므로, 토큰을 읽는 쪽이 그 블록을 연 자리에서 멈춘다.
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
        found.push(source.lineComment(scanner.getTokenStart(), 2));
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
  const { error } = ts.parseConfigFileTextToJson(source.path, source.text);
  if (error) source.fail("UNPARSABLE", error.start ?? 0);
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
  const found = tokens.map((token) => source.lineComment(token.offset, 1));
  if (source.path.startsWith(".github/workflows/"))
    for (const document of documents)
      found.push(...workflowRunComments(source, document));
  return found.sort((a, b) => a.line - b.line);
}

type Shell = "shell" | "powershell";

/** `shell:` 값의 셸. 값이 없으면 undefined, 읽지 못하는 셸이면 `run`(`at`)에서 멈춘다. */
function shellNamed(
  source: Source,
  node: unknown,
  at: number
): Shell | undefined {
  if (node === undefined) return undefined;
  const name = isScalar(node) ? node.value : undefined;
  if (name === "bash" || name === "sh") return "shell";
  if (name === "pwsh" || name === "powershell") return "powershell";
  return source.fail("UNSUPPORTED_SHAPE", at);
}

/** 값을 정하지 않은 단계는 GitHub가 러너에 따라 bash 또는 pwsh로 돌린다. */
function runnerShell(source: Source, runsOn: unknown, at: number): Shell {
  const runner = isScalar(runsOn) ? runsOn.value : undefined;
  if (typeof runner !== "string" || runner.includes("${{"))
    return source.fail("UNSUPPORTED_SHAPE", at);
  return runner.startsWith("windows") ? "powershell" : "shell";
}

const startOf = (node: unknown): number => {
  if (!isNode(node) || !node.range)
    throw new Error("a parsed YAML node has no source range");
  return node.range[0];
};

function workflowRunComments(
  source: Source,
  document: Document.Parsed
): ScannedComment[] {
  const jobs = document.get("jobs", true);
  if (!isMap(jobs)) return [];
  const found: ScannedComment[] = [];
  for (const { value: job } of jobs.items) {
    const steps = isMap(job) ? job.get("steps", true) : undefined;
    if (!isMap(job) || !isSeq(steps)) continue;
    for (const step of steps.items) {
      const run = isMap(step) ? step.get("run", true) : undefined;
      if (!isMap(step) || run === undefined) continue;
      const at = startOf(run);
      const shell =
        shellNamed(source, step.get("shell", true), at) ??
        shellNamed(source, job.getIn(["defaults", "run", "shell"], true), at) ??
        shellNamed(
          source,
          document.getIn(["defaults", "run", "shell"], true),
          at
        ) ??
        runnerShell(source, job.get("runs-on", true), at);
      found.push(...runComments(source, run, at, shell));
    }
  }
  return found;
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

const scanners: Record<CommentFormat, (source: Source) => ScannedComment[]> = {
  rust: rustComments,
  sql: sqlComments,
  shell: shellComments,
  powershell: powershellComments,
  css: cssComments,
  html: htmlComments,
  dockerfile: dockerfileComments,
  toml: tomlComments,
  hashline: wholeLineComments(/^\s*#/u),
  ini: wholeLineComments(/^\s*[#;]/u),
  jsonc: jsoncComments,
  yaml: yamlComments,
};

/** 파일의 주석을 파일 순서로 낸다. 주석 문법이 있는 형식만 읽는다. */
export function commentsIn(file: string, text: string): ScannedComment[] {
  const format = isCommentFormat(fileFormat(file));
  if (!format) throw new CommentScanFailure("UNKNOWN_FORMAT", file, 1);
  return scanners[format](new Source(file, text.replace(/\r\n/gu, "\n")));
}
