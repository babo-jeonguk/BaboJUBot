import assert from "node:assert/strict";
import { test } from "node:test";
import { anchorsOf, documentReferences } from "./document-links.ts";
import { parseMarkdown } from "./markdown.mjs";

const folders = new Set(["docs", "scripts"]);
const read = (file: string, text: string) =>
  documentReferences(file, text, folders);

test("gives each heading the anchor GitHub gives it", () => {
  const anchors = (text: string) => [...anchorsOf(parseMarkdown(text))];
  assert.deepEqual(
    anchors(
      "# A `code` Title\n\n## Inbound: Commands, and Edits\n\n## 시험 데이터\n\n## Same\n\n### Same\n\n```\n# not a heading\n```\n"
    ),
    [
      "a-code-title",
      "inbound-commands-and-edits",
      "시험-데이터",
      "same",
      "same-1",
    ]
  );
  // 번호를 붙인 앵커가 다른 제목의 앵커와 겹치면 번호를 더 올린다.
  assert.deepEqual(anchors("# A\n\n# A-1\n\n# A\n\n# A\n"), [
    "a",
    "a-1",
    "a-2",
    "a-3",
  ]);
});

test("reads the documents a comment points to, with the line of each", () => {
  assert.deepEqual(
    read(
      "scripts/a.ts",
      "const a = 1; // docs/a.md#one\n/**\n * 앞줄\n * (RULES.md#two-words).\n */\nfunction f() {\n  // docs/b.md › Some Part, docs/d.md#gone을\n}\n// docs/c.md\n"
    ),
    [
      { line: 1, path: "docs/a.md", anchor: "one" },
      { line: 4, path: "RULES.md", anchor: "two-words" },
      { line: 7, path: "docs/b.md", byTitle: true },
      { line: 7, path: "docs/d.md", anchor: "gone을" },
      { line: 9, path: "docs/c.md" },
    ]
  );
  assert.deepEqual(
    read("a.tsx", "export const A = () => <p>{/* docs/a.md#one */}</p>;\n"),
    [{ line: 1, path: "docs/a.md", anchor: "one" }]
  );
  for (const [file, text] of [
    ["a.yml", "key: 1 # docs/a.md#one\n"],
    ["a.rs", "//! docs/a.md#one\n"],
    ["a.sql", "-- docs/a.md#one\n"],
  ] as const)
    assert.deepEqual(
      read(file, text),
      [{ line: 1, path: "docs/a.md", anchor: "one" }],
      file
    );
});

test("leaves text that is not a reference to a repository document", () => {
  for (const text of [
    'const a = "docs/a.md#one";\n',
    "const a = `// docs/a.md#one`;\n",
    "// https://github.com/acme/demo/blob/main/docs/a.md#one\n",
    "// roles/<name>/AGENTS.md와 skills/x/SKILL.md\n",
    "// AGENTS.md\n",
  ])
    assert.deepEqual(read("scripts/a.ts", text), [], text);
});
