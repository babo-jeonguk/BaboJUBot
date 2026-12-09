# Development Orchestration

BaboJUBot-specific conventions for coordinating parent, worker, and auditor agents under Paseo. For Paseo MCP/CLI tool syntax and profile materialization rules, use the `paseo` skill. `parent`, `worker`, and `auditor` are development tooling roles—distinct from product Research Lead / Worker.

## 1. Session Layout

Run all top-level phases of an issue inside the same workspace directory so local research records and the final head stay continuous.

| Top-level phase | Scope | Profile | Subagents |
| --- | --- | --- | --- |
| `research` | `/reference-first` research & issue receipt (no product code edits) | `research-codex-main` / `-sub` | None |
| `implement` | `/implement`, tests, commits, PR | `parent-claude-main` / `-sub` | `dev-worker` per slice |
| `review-fix` | Finding verification & root-cause fixes | `parent-claude-main` / `-sub` | Fresh `dev-worker` per fix brief |
| `merge` | Pre-merge docs/issue audit & merge | `parent-claude-main` / `-sub` | 2 auditors, `dev-doc-worker` |

- Spawn workers, auditors, and doc workers as subagents in the parent's current workspace (`create_agent`).
- When another active task uses the same directory, isolate in a new worktree workspace via `create_workspace` (`isolation: "worktree"`).
- `research` sessions need write access to the Git-ignored local scratch folder used by `reference-first` (for both research notes and the reference cache).
- Ensure `.opencode/agents/` and `paseo.json` are committed on the base branch so new worktrees inherit worker modes and setup (`pnpm install --frozen-lockfile`).

## 2. Profiles

Keep provider, model, mode, thinking, feature options, and `systemPrompt` solely in `~/.paseo/config.json` (`agentProfiles`); keep them out of repository docs.

| Profile | Purpose |
| --- | --- |
| `research-codex-main` / `-sub` | Pre-implementation research |
| `parent-claude-main` / `-sub` | Implementation, review fixes, and merge |
| `worker-deepseek` | Slice and review-fix code worker |
| `doc-worker-deepseek` | Approved documentation edits |
| `auditor-codex-main` / `-sub` | Pre-merge docs and issue audits |

## 3. Launching Subagents

Read the target profile with `list_profiles` and materialize every present field into `create_agent` per the `paseo` skill (`provider`/`model` → `provider`, `modeId` → `settings.modeId`, `thinkingOptionId` → `settings.thinkingOptionId`, `systemPrompt` → `settings.systemPrompt`, `options` → `settings.features`). If the required profile is missing, stop and notify the Owner rather than falling back to guessed settings.

| Subagent | Profile | Extra prompt requirement |
| --- | --- | --- |
| Slice / fix worker | `worker-deepseek` | None |
| Doc worker | `doc-worker-deepseek` | None |
| Auditor | `auditor-codex-main` or `-sub` (§4) | State explicitly that the auditor must leave all files untouched |

Worker permissions are enforced by `.opencode/agents/dev-worker.md` and `.opencode/agents/dev-doc-worker.md`.

## 4. Auditors

Before merging, spawn a docs auditor and an issue auditor (the Owner chooses `main` vs. `sub` account when requesting merge):

- On this dev host (Ubuntu 24.04), AppArmor prevents Codex sandbox startup and other modes prompt on every command; launch auditors in `full-access` mode paired with an explicit read-only instruction and post-run verification.
- After auditing, confirm zero modified files via `git status --short`, then classify findings as **Update**, **Keep**, or **Follow-up**.
- Delegate only approved documentation edits to `dev-doc-worker`, and inspect the resulting diff and `pnpm check:docs` as the parent.
- Treat auditor output as merge input—never as a substitute for CI or tests.

## 5. Paseo MCP Policy

Expose Paseo MCP tools exclusively to **Claude parent** sessions: enable global injection in `~/.paseo/config.json` and disable `paseoTools` on all other providers (leave `paseoTools` unset on `claude-main` and `claude-sub`; apply via `paseo reload` for new sessions):

```json
{
  "daemon": { "mcp": { "injectIntoAgents": true } },
  "agents": {
    "providers": {
      "codex": { "paseoTools": { "enabled": false } },
      "codex-sub": { "paseoTools": { "enabled": false } },
      "codex-reserve": { "paseoTools": { "enabled": false } },
      "opencode": { "paseoTools": { "enabled": false } },
      "kiro": { "paseoTools": { "enabled": false } }
    }
  }
}
```

Apply [Data Protection](worker.md#7-data-protection) equally to briefs and diffs sent to Claude and Codex sessions.
