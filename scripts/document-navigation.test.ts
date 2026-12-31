import assert from "node:assert/strict";
import test from "node:test";
import { navigationProblems } from "./document-navigation.ts";

const policy = "docs/agents/documentation.md";
const guide = "docs/guide.md";
const rules = [
  "README.md",
  "AGENTS.md",
  policy,
  "docs/*.md",
  "docs/adr/*.md",
  "docs/code-map/README.md",
  "docs/code-map/*.md",
];
function audit(readme: string, docs: Record<string, string>, order = rules) {
  return navigationProblems(
    new Map(
      Object.entries({
        "README.md": readme,
        "AGENTS.md": "[instructions](docs/agents/documentation.md)",
        [policy]: [
          "```text navigation",
          ...order.map((file) => file + " | owner"),
          "```",
        ].join("\n"),
        ...docs,
      })
    )
  );
}

test("navigation follows used reference links and directory indexes, ignoring examples and local anchors", () => {
  assert.deepEqual(
    audit("[guide][g]\n\n[g]: docs/guide.md", {
      [guide]:
        "[index](code-map/)\n\n[local](#details)\n\n`[up](../README.md)`",
      "docs/code-map/README.md": "[tests](tests.md)",
      "docs/code-map/tests.md": "# Tests",
    }),
    []
  );
});
test("reports reverse links even without a cycle and rejects cycles within a layer", () => {
  assert.deepEqual(
    audit("[guide](docs/guide.md)", {
      [guide]: "[agents](../AGENTS.md)\n\n[b](b.md)",
      "docs/b.md": "[guide](guide.md)",
    }),
    [
      "docs/b.md:1: link must go down the document order: docs/guide.md",
      "docs/guide.md:1: link must go down the document order: AGENTS.md",
      "docs/guide.md:3: link must go down the document order: docs/b.md",
    ]
  );
});
test("unused definitions and links from disconnected documents cannot establish reachability", () => {
  assert.deepEqual(
    audit(
      "[unused]: docs/guide.md",
      { [guide]: "[b](b.md)", "docs/b.md": "" },
      [...rules.slice(0, 3), guide, ...rules.slice(3)]
    ),
    [
      "docs/b.md: unreachable from documentation entry points",
      "docs/guide.md: unreachable from documentation entry points",
    ]
  );
});
test("only translation switches and the historical ADR pair can link both ways", () => {
  const old = "0003-configurable-approval-policy.md",
    newer = "0005-approval-policy-enforcement-scope.md";
  assert.deepEqual(
    audit("[한국어](README.ko.md)", {
      "README.ko.md": "[English](README.md) [ADR](docs/adr/" + old + ")",
      ["docs/adr/" + old]: "[revision](" + newer + ")",
      ["docs/adr/" + newer]: "[original](" + old + ") [other](0006.md)",
      "docs/adr/0006.md": "",
    }),
    [
      "docs/adr/" +
        newer +
        ":1: link must go down the document order: docs/adr/0006.md",
    ]
  );
});
test("requires an explicit place for every document and a usable policy", () => {
  assert.deepEqual(audit("[a](docs/new/a.md)", { "docs/new/a.md": "" }), [
    "docs/new/a.md: missing from the document order",
  ]);
  assert.deepEqual(audit("", {}, []), [
    policy + ": expected one nonempty navigation block",
  ]);
});
