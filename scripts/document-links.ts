// 저장소 문서를 가리키는 고리를 읽는다: 문서의 제목이 갖는 앵커와, 주석이 적은 문서 자리.
import path from "node:path";
import ts from "typescript";
import { commentsIn, fileFormat } from "./comment-scanners.ts";
import { type parseMarkdown, visit } from "./markdown.mjs";
import { codeFormatNames } from "./test-files.mjs";

/** 주석이 가리킨 문서 하나. `path`는 저장소 루트부터 적은 경로다. */
export type DocumentReference = {
  line: number;
  path: string;
  anchor?: string;
  /** 절을 `문서 › 제목`으로 적었다. 제목이 어디서 끝나는지 읽을 수 없는 꼴이다. */
  byTitle?: true;
};

type Textual = { type: string; value?: string; children?: Textual[] };
const textOf = ({ value, children }: Textual): string =>
  value ?? (children ?? []).map(textOf).join("");

const slug = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
    .replaceAll(" ", "-");

/** 문서의 제목들이 갖는, GitHub가 붙이는 앵커. 이미 준 앵커와 겹치면 겹치지 않을 때까지 번호를 올린다. */
export function anchorsOf(
  tree: ReturnType<typeof parseMarkdown>
): ReadonlySet<string> {
  const anchors = new Set<string>();
  const last = new Map<string, number>();
  visit(tree, "heading", (node) => {
    const base = slug(textOf(node));
    let number = last.get(base) ?? 0;
    let anchor = base;
    while (anchors.has(anchor)) anchor = `${base}-${++number}`;
    last.set(base, number);
    anchors.add(anchor);
  });
  return anchors;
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
  /(?<![\w./:-])((?:[\w.-]+\/)*[\w.-]+\.md)(?:#([\p{L}\p{M}\p{N}\p{Pc}%-]*)|\s*(›))?/gu;

/**
 * 앵커 없이 파일 이름만 적은 것은 꼴을 말하는 것일 수 있어(`AGENTS.md`, `skills/<name>/SKILL.md`), 저장소의 최상위 폴더에서 시작할 때만
 * 읽는다. 앵커는 적은 그대로 같아야 하므로 바로 붙여 쓴 조사, `%`로 바꿔 적은 글자, 빈 앵커도 앵커로 읽는다.
 */
export function documentReferences(
  file: string,
  text: string,
  topFolders: ReadonlySet<string>
): DocumentReference[] {
  if (!text.includes(".md")) return [];
  return commentTexts(file, text).flatMap((comment) =>
    [...comment.text.matchAll(reference)].flatMap((match) => {
      const [, target = "", anchor, title] = match;
      const [top = ""] = target.split("/");
      if (
        anchor === undefined &&
        title === undefined &&
        !(target.includes("/") && topFolders.has(top))
      )
        return [];
      const before = comment.text.slice(0, match.index);
      return [
        {
          line: comment.line + before.split("\n").length - 1,
          path: path.posix.normalize(target),
          ...(anchor === undefined ? {} : { anchor }),
          ...(title === undefined ? {} : { byTitle: true as const }),
        },
      ];
    })
  );
}
