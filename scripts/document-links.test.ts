import assert from "node:assert/strict";
import { test } from "node:test";
import { documentReferences, headingsOf, reaches } from "./document-links.ts";
import { parseMarkdown } from "./markdown.mjs";

const folders = new Set(["docs", "scripts"]);
const read = (file: string, text: string) =>
  documentReferences(file, text, folders);

test("gives each heading the anchor GitHub gives it", () => {
  assert.deepEqual(
    headingsOf(
      parseMarkdown(
        "# A `code` Title\n\n## Inbound: Commands, and Edits\n\n## 시험 데이터\n\n## Same\n\n### Same\n\n```\n# not a heading\n```\n"
      )
    ),
    {
      titles: new Set([
        "A code Title",
        "Inbound: Commands, and Edits",
        "시험 데이터",
        "Same",
      ]),
      anchors: new Set([
        "a-code-title",
        "inbound-commands-and-edits",
        "시험-데이터",
        "same",
        "same-1",
      ]),
    }
  );
});

test("reads the documents a comment points to, with the line of each", () => {
  assert.deepEqual(
    read(
      "scripts/a.ts",
      "const a = 1; // docs/a.md#one\n/**\n * 앞줄\n * (RULES.md#two-words).\n */\nfunction f() {\n  // docs/b.md › Some Part, 그 뒤\n}\n// docs/c.md\n"
    ),
    [
      { line: 1, path: "docs/a.md", anchor: "one" },
      { line: 4, path: "RULES.md", anchor: "two-words" },
      { line: 7, path: "docs/b.md", section: "Some Part, 그 뒤" },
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

test("tells whether the document has the section", () => {
  const headings = headingsOf(
    parseMarkdown("# Time\n\n## Saved Runs\n\n## 시간\n")
  );
  for (const present of [
    {},
    { anchor: "time" },
    { anchor: "saved-runs를" },
    { anchor: "시간" },
    { section: "Saved Runs의 차례" },
    { section: "Time)." },
  ])
    assert.equal(reaches(headings, present), true, JSON.stringify(present));
  for (const gone of [
    { anchor: "times" },
    { anchor: "시간을" },
    { anchor: "제품" },
    { section: "Timeline" },
    { section: "Runs" },
  ])
    assert.equal(reaches(headings, gone), false, JSON.stringify(gone));
});
