import assert from "node:assert/strict";
import { test } from "node:test";
import { linkTargets, parseMarkdown } from "./markdown.mjs";

const reason = "href in raw HTML (write the link in Markdown)";

test("reads Markdown links, images, autolinks and reference definitions with their lines", () => {
  assert.deepEqual(
    linkTargets(
      parseMarkdown(
        [
          "[a](inline.md) ![b](image.png)",
          "",
          "<https://example.com/auto> https://example.com/bare",
          "",
          "[c][r]",
          "",
          "[r]: defined.md",
        ].join("\n")
      )
    ),
    {
      links: [
        { url: "inline.md", line: 1 },
        { url: "image.png", line: 1 },
        { url: "https://example.com/auto", line: 3 },
        { url: "https://example.com/bare", line: 3 },
        { url: "defined.md", line: 7 },
      ],
      undecidable: [],
    }
  );
});

test("reports every href in raw HTML as undecidable and reads no link from it", () => {
  const markdown = [
    '<a href = "spaced.md">a</a>',
    "",
    "<p><a HREF=bare.md>b</a></p>",
    "",
    "글 <a title='x' href='inline.md'>c</a> 끝",
    "",
    '<span data-href="data.md">d</span>',
    "",
    '<!-- <a href="commented.md">old</a> -->',
    "",
    '<a href="first.md" href="second.md">e</a>',
    "",
    '<a href="docs&#47;hidden.md">f</a>',
  ].join("\n");
  assert.deepEqual(linkTargets(parseMarkdown(markdown)), {
    links: [],
    undecidable: [1, 3, 5, 7, 9, 11, 11, 13].map((line) => ({ reason, line })),
  });
});

// NBSP는 HTML에서 공백이 아니어서 속성 경계가 아니다(둘째 줄 `title=x` 뒤의 글자가 NBSP다).
test("reports an href next to a non-breaking space or across lines in raw HTML", () => {
  const markdown = [
    "<div>",
    "<a title=x href=swallowed.md>a</a>",
    '<a href="named.md">b</a>',
    "<a",
    '  href="second-line.md">c</a>',
    "</div>",
  ].join("\n");
  assert.deepEqual(linkTargets(parseMarkdown(markdown)), {
    links: [],
    undecidable: [2, 3, 5].map((line) => ({ reason, line })),
  });
});

test("passes raw HTML that holds no href", () => {
  assert.deepEqual(
    linkTargets(
      parseMarkdown(
        [
          "<!-- 양식 안내: https://example.com 참고 -->",
          "",
          '<a id="e17"></a>',
          "",
          "[kept](kept.md)",
        ].join("\n")
      )
    ),
    { links: [{ url: "kept.md", line: 5 }], undecidable: [] }
  );
});
