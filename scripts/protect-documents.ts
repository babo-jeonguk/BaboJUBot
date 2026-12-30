import { field, textField } from "../.agents/scripts/json-field.ts";
import { posix } from "node:path";
import process from "node:process";
import { json } from "node:stream/consumers";
import { pathToFileURL } from "node:url";

const names = new Set([
  "AGENTS.md",
  "CLAUDE.md",
  "CONTRIBUTING.md",
  "CONTRIBUTING.ko.md",
]);

function isProtected(file: string) {
  const segments = posix.normalize(file.replaceAll("\\", "/")).split("/");
  return (
    names.has(segments.at(-1) ?? "") ||
    segments.some(
      (segment, index) =>
        segment === "docs" &&
        segments[index + 1] === "agents" &&
        index + 2 < segments.length
    )
  );
}

const prefixes = [
  "*** Add File: ",
  "*** Update File: ",
  "*** Delete File: ",
  "*** Move to: ",
];

function editedFiles(client: string, input: unknown): string[] {
  const tool = field(input, "tool_input");
  if (client === "codex") {
    const command = textField(tool, "command");
    if (command !== undefined)
      return command.split(/\r?\n/).flatMap((line) => {
        const prefix = prefixes.find((item) => line.startsWith(item));
        return prefix ? [line.slice(prefix.length).trim()] : [];
      });
  }
  if (client === "claude") {
    const file = textField(tool, "file_path");
    if (file) return [file];
  }
  if (client === "antigravity") {
    const file = textField(field(field(input, "toolCall"), "args"), "Path");
    if (file) return [file];
  }
  throw new InvalidHookInput();
}

class InvalidHookInput extends Error {
  name = "InvalidHookInput";
}

export function denialReason(files: readonly string[]) {
  const paths = files.filter(isProtected);
  if (!paths.length) return undefined;
  return (
    "Protected document: " +
    paths.join(", ") +
    ". Leave it as it is, finish the rest of the task, and report what should change and why to the maintainer."
  );
}

export function decide(client: string, input: unknown) {
  const reason = denialReason(editedFiles(client, input));
  if (!reason) return undefined;
  if (client === "antigravity") return { decision: "deny", reason };
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const output = decide(process.argv[2] ?? "", await json(process.stdin));
  if (output) console.log(JSON.stringify(output));
}
