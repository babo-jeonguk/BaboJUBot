// 저장소 문서를 가리키는 고리를 읽는다: 문서의 제목이 갖는 앵커와, 주석이 적은 문서 자리.
import path from "node:path";
import ts from "typescript";
import { commentsIn, fileFormat } from "./comment-scanners.ts";
import { type parseMarkdown, visit } from "./markdown.mjs";
import { codeFormatNames } from "./test-files.mjs";

/** 문서의 제목들. `anchors`는 GitHub가 붙이는 앵커(겹치면 `-1`, `-2`…)다. */
export type Headings = {
  titles: ReadonlySet<string>;
  anchors: ReadonlySet<string>;
};

/** 주석이 가리킨 문서 하나. `path`는 저장소 루트부터 적은 경로다. */
export type DocumentReference = {
  line: number;
  path: string;
  anchor?: string;
  /** `문서 › 절` 뒤에 이어진 글. 절 이름은 이 글의 앞부분이다. */
  section?: string;
};

type Textual = { type: string; value?: string; children?: Textual[] };
const textOf = ({ value, children }: Textual): string =>
  value ?? (children ?? []).map(textOf).join("");

const slug = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
    .replaceAll(" ", "-");

export function headingsOf(tree: ReturnType<typeof parseMarkdown>): Headings {
  const titles = new Set<string>();
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  visit(tree, "heading", (node) => {
    const title = textOf(node);
    const base = slug(title);
    const before = seen.get(base) ?? 0;
    seen.set(base, before + 1);
    titles.add(title);
    anchors.add(before === 0 ? base : `${base}-${before}`);
  });
  return { titles, anchors };
}

type Comment = { line: number; text: string };

function codeComments(file: string, text: string): Comment[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found = new Map<number, Comment>();
  const keep = (ranges: readonly ts.CommentRange[] | undefined) => {
    for (const { pos, end } of ranges ?? [])
      found.set(pos, {
        line: source.getLineAndCharacterOfPosition(pos).line + 1,
        text: text.slice(pos, end),
      });
  };
  const walk = (node: ts.Node) => {
    // 화면에 나가는 글에는 주석이 없다.
    if (ts.isJsxText(node)) return;
    const children = node.getChildren(source);
    children.forEach(walk);
    if (children.length > 0) return;
    keep(ts.getLeadingCommentRanges(text, node.getFullStart()));
    keep(ts.getTrailingCommentRanges(text, node.getEnd()));
  };
  walk(source);
  return [...found.values()];
}

function commentTexts(file: string, text: string): Comment[] {
  if (codeFormatNames.includes(path.extname(file).slice(1)))
    return codeComments(file, text);
  const format = fileFormat(file);
  if (format === undefined || format === "code" || format === "no-comments")
    return [];
  return commentsIn(file, text).map(({ line, lines }) => ({
    line,
    text: lines.join("\n"),
  }));
}

const reference =
  /(?<![\w./:-])((?:[\w.-]+\/)*[\w.-]+\.md)(?:#([\p{L}\p{M}\p{N}\p{Pc}-]+)|\s+›\s+([^\n]+))?/gu;

/**
 * 절이나 앵커 없이 파일 이름만 적은 것은 꼴을 말하는 것일 수 있어(`AGENTS.md`, `skills/<name>/SKILL.md`), 저장소의 최상위 폴더에서 시작할 때만 읽는다.
 */
export function documentReferences(
  file: string,
  text: string,
  topFolders: ReadonlySet<string>
): DocumentReference[] {
  if (!text.includes(".md")) return [];
  return commentTexts(file, text).flatMap((comment) =>
    [...comment.text.matchAll(reference)].flatMap((match) => {
      const [, target = "", anchor, section] = match;
      const [top = ""] = target.split("/");
      if (
        anchor === undefined &&
        section === undefined &&
        !(target.includes("/") && topFolders.has(top))
      )
        return [];
      const before = comment.text.slice(0, match.index);
      return [
        {
          line: comment.line + before.split("\n").length - 1,
          path: path.posix.normalize(target),
          ...(anchor === undefined ? {} : { anchor }),
          ...(section === undefined ? {} : { section }),
        },
      ];
    })
  );
}

/** 앵커에 바로 붙은 조사(`#time을`)는 앵커가 아니다. */
const withoutParticle = (anchor: string) =>
  anchor.replace(/(?<=[^\p{Script=Hangul}])\p{Script=Hangul}+$/u, "");

/** 이 자리가 그 문서에 있는 절을 가리키는가. */
export const reaches = (
  { titles, anchors }: Headings,
  { anchor, section }: Pick<DocumentReference, "anchor" | "section">
) =>
  (anchor === undefined ||
    anchors.has(anchor) ||
    anchors.has(withoutParticle(anchor))) &&
  (section === undefined ||
    [...titles].some(
      (title) =>
        section.startsWith(title) &&
        !/^[\p{Script=Latin}\p{N}]/u.test(section.slice(title.length))
    ));
