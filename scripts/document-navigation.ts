import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { repositoryFiles } from "./git.ts";
import { parseMarkdown, visit } from "./markdown.mjs";

const policy = "docs/agents/documentation.md";
const roots = ["README.md", "AGENTS.md", "CLAUDE.md"];
const translations = new Map([
  ["README.ko.md", "README.md"],
  ["CONTRIBUTING.ko.md", "CONTRIBUTING.md"],
]);
const historicalPair = new Set([
  "docs/adr/0003-configurable-approval-policy.md",
  "docs/adr/0005-approval-policy-enforcement-scope.md",
]);

type Tree = ReturnType<typeof parseMarkdown>;

function orderOf(tree: Tree) {
  const blocks: string[] = [];
  visit(tree, "code", (node) => {
    if (node.lang === "text" && node.meta === "navigation")
      blocks.push(node.value);
  });
  if (blocks.length !== 1) return [];
  return (blocks.at(0) ?? "")
    .split("\n")
    .map((row) => row.split("|", 1).at(0)?.trim() ?? "")
    .filter(Boolean);
}

// An unused definition is a valid link target for the link checker, but gives readers no path.
function linksOf(tree: Tree) {
  const definitions = new Map<string, string>();
  visit(tree, "definition", (node) => {
    if (!definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
  });
  const links: { url: string; line: number }[] = [];
  visit(tree, (node) => {
    if (node.type !== "link" && node.type !== "linkReference") return;
    const url =
      node.type === "link" ? node.url : definitions.get(node.identifier);
    if (url) links.push({ url, line: node.position?.start.line ?? 1 });
  });
  return links;
}

export function navigationProblems(
  documents: ReadonlyMap<string, string>
): string[] {
  const order = orderOf(parseMarkdown(documents.get(policy) ?? ""));
  if (!order.length)
    return [policy + ": expected one nonempty navigation block"];
  const problems: string[] = [];
  const ranks = new Map<string, number>();
  const outgoing = new Map<string, Set<string>>();
  for (const file of documents.keys()) {
    const name = translations.get(file) ?? file;
    const exact = order.indexOf(name);
    const rank =
      exact >= 0
        ? exact
        : order.findIndex((glob) => path.posix.matchesGlob(name, glob));
    if (rank < 0) problems.push(file + ": missing from the document order");
    else ranks.set(file, rank);
  }
  for (const [file, body] of documents) {
    const targets = new Set<string>();
    outgoing.set(file, targets);
    for (const { url, line } of linksOf(parseMarkdown(body))) {
      const local = url.split("#", 1).at(0);
      if (!local || /^(?:[a-z]+:|\/)/i.test(local)) continue;
      const resolved = path.posix.join(path.posix.dirname(file), local);
      const target = documents.has(resolved)
        ? resolved
        : path.posix.join(resolved, "README.md");
      if (!documents.has(target) || target === file) continue;
      targets.add(target);
      if (
        translations.get(file) === target ||
        translations.get(target) === file ||
        (historicalPair.has(file) && historicalPair.has(target))
      )
        continue;
      const from = ranks.get(file),
        to = ranks.get(target);
      if (from !== undefined && to !== undefined && from >= to)
        problems.push(
          `${file}:${line}: link must go down the document order: ${target}`
        );
    }
  }
  const reached = new Set(roots);
  for (const file of reached)
    for (const target of outgoing.get(file) ?? []) reached.add(target);
  for (const file of documents.keys())
    if (file.startsWith("docs/") && !reached.has(file))
      problems.push(file + ": unreachable from documentation entry points");
  return problems.sort();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = path.resolve(import.meta.dirname, "..");
  const documents = new Map<string, string>();
  for (const file of repositoryFiles({ root })) {
    const location = path.join(root, file);
    if (file.endsWith(".md") && fs.existsSync(location))
      documents.set(file, fs.readFileSync(location, "utf8"));
  }
  const problems = navigationProblems(documents);
  if (problems.length) {
    process.stderr.write(problems.join("\n") + "\n");
    process.exitCode = 1;
  } else
    console.log(
      `Checked document order and reachability across ${documents.size} Markdown files.`
    );
}
