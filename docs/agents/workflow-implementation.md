# Agent Workflow: Implementation

Turn a design, a request, or a failed CI check into commits that are ready for review.

```text
start ──┬──> failing test ──> product code ──> acceptance ──┬──> full check ──> review
        │         ▲                ▲               │        │         ▲
        │         │                └── rejected ───┘        │         │
        │         └────────────── next slice ───────────────┘         │
        └──────────────────── no new test needed ─────────────────────┘
```

## 1. Start

- Read what the change starts from, with any design in `$SCRATCH/design/`. Split the change into slices, one observable behavior each. A change that needs no new test has no slice: make it yourself and go to the full check.
- Work on a new branch from the latest remote base, or continue on the existing one. Preserve uncommitted changes. When other work is using the directory, work in a worktree.

**Done when:** the slices are listed and the branch and its base commit are known.

## 2. Slices

Follow `mattpocock-skills:/tdd`, one slice at a time. The seams that the design or the request settles are already agreed; otherwise test at an existing seam.

1. **Failing test.** Write it yourself, with the smallest stub that lets the static checks pass. Commit it once it fails for the intended reason.
2. **Product code.** Call Paseo `create_agent` with the profile `worker-deepseek`. Give the code worker the test commit SHA, observable behavior, allowed product files, design constraints and exact [handoff commands](verification.md#worker-handoff). For a review fix, include the finding and confirmed cause. Keep credentials and real research data out of briefs and diffs. Leave the directory to the worker until it reports back, including pausing Git operations.
3. **Acceptance.** Require a report of changed files, commands, results and remaining gaps. If a test looks wrong, the design or scope needs changing, or a command is denied, have the worker stop and report. Resolve the conflict yourself before continuing. Run the [handoff check](verification.md#worker-handoff) and read the diff yourself. Commit only a passing fix within scope that leaves tests and check settings untouched. Return a rejection with reasons to the same session. After a second rejection, write the code yourself.

When the code shows that the design is wrong, return to design before continuing.

**Done when:** every requirement is verified the way the design or the request calls for.

### Standalone runner

Use this path only at the maintainer’s request. Keep the same brief, `dev-worker` permissions and acceptance checks. Store the brief and logs under `$SCRATCH`. Select authorized models in [configured order](../../.agents/worker-models.json), keeping the free tier last.

```bash
node .agents/scripts/run-worker.ts --model <provider/model> --title "<task>" \
  --out "$SCRATCH/worker.jsonl" --brief "$SCRATCH/brief.md"
```

On exit 2, resume with the next authorized model and `--session <id> --message "Continue the brief"` if a session exists. Resend the brief otherwise. On exhausted quota or exit 3, implement directly and report why. For other failures, inspect the error log and diff and confirm any remaining processes have stopped before retrying.

## 3. Full check

After the last slice, apply [verification](verification.md) including `pnpm verify:changed` and fix each failure at its cause until it passes.

**Done when:** the change meets Done in `AGENTS.md`, and only what belongs to it is committed.
