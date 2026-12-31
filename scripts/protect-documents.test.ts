import assert from "node:assert/strict";
import test from "node:test";
import { decide, denialReason } from "./protect-documents.ts";

test("document protection covers translations and nested agent policies but leaves code maps editable", () => {
  for (const file of [
    "AGENTS.md",
    "CLAUDE.md",
    "CONTRIBUTING.md",
    "CONTRIBUTING.ko.md",
    "/repo/docs/agents/a/b.md",
    "C:\\repo\\docs\\agents\\rule.md",
    "./docs/code-map/../agents/rule.md",
  ])
    assert.ok(denialReason(["README.md", file])?.includes(file));
  assert.equal(
    denialReason([
      "docs/code-map/README.md",
      "docs/agents-extra/a.md",
      "apps/web/src/view.ts",
    ]),
    undefined
  );
});

test("Codex denies a mixed patch including moves into protected documents", () => {
  for (const verb of ["Add File", "Update File", "Delete File", "Move to"]) {
    const command =
      "*** Begin Patch\n*** Update File: README.md\n*** " +
      verb +
      ": docs/agents/domain.md\r\n*** End Patch";
    assert.deepEqual(decide("codex", { tool_input: { command } }), {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: denialReason(["docs/agents/domain.md"]),
      },
    });
  }
  assert.equal(
    decide("codex", {
      tool_input: {
        command: "*** Update File: README.md\n+*** Delete File: AGENTS.md",
      },
    }),
    undefined
  );
});

test("Claude and Antigravity use their native hook response shapes", () => {
  const reason = denialReason(["AGENTS.md"]);
  assert.deepEqual(
    decide("claude", { tool_input: { file_path: "AGENTS.md" } }),
    {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }
  );
  assert.deepEqual(
    decide("antigravity", { toolCall: { args: { Path: "AGENTS.md" } } }),
    { decision: "deny", reason }
  );
});
