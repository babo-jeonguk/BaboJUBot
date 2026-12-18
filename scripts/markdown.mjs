// 파서는 웹 앱(react-markdown·remark-gfm)과 같은 micromark 계열·같은 판이다.
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { visit } from "unist-util-visit";

export { SKIP, visit } from "unist-util-visit";

export function parseMarkdown(text) {
  return fromMarkdown(text, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
}

// raw HTML은 읽지 않는다. 브라우저는 HTML 문법으로 읽고, 그 문법을 손으로 흉내 내면 다르게 읽는 곳(같은 이름 속성, 문자 참조,
// `--!>` 주석, NBSP)이 남는다. raw HTML 글에 `href`(대소문자 무관)가 있으면 그 자리는 판정할 수 없음이다. 링크는 Markdown으로 쓴다.
const hrefText = /href/gi;

/** @typedef {{ code: "RAW_HTML_HREF" }} LinkUndecidable */

/** @param {LinkUndecidable} undecidable */
export function linkUndecidableText(undecidable) {
  switch (undecidable.code) {
    case "RAW_HTML_HREF":
      return "href in raw HTML (write the link in Markdown)";
    default: {
      /** @type {never} */
      const unknown = undecidable.code;
      return unknown;
    }
  }
}

/**
 * raw HTML 글의 `href`는 `undecidable`로 따로 내며, 호출자는 그것을 실패로 다룬다. 글은 `linkUndecidableText`가 만든다.
 * @returns {{ links: { url: string, line: number }[], undecidable: (LinkUndecidable & { line: number })[] }}
 */
export function linkTargets(tree) {
  const links = [];
  const undecidable = [];
  visit(tree, (node) => {
    if (["link", "image", "definition"].includes(node.type))
      links.push({ url: node.url, line: node.position.start.line });
    else if (node.type === "html")
      for (const { index } of node.value.matchAll(hrefText))
        undecidable.push({
          code: "RAW_HTML_HREF",
          line:
            node.position.start.line +
            (node.value.slice(0, index).match(/\n/g) ?? []).length,
        });
  });
  return { links, undecidable };
}
