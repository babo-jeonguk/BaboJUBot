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
2. **Product code.** Call Paseo `create_agent` with the profile `worker-deepseek` to write it. Use [worker](worker.md) for the brief and acceptance checks. The brief gives the behavior, the files it may change, and the commands for the test and the static checks. It tells the worker to stop and report when the test looks wrong or the code needs more than the brief allows. Check such a report against the design or the request, then correct the test or the brief.
3. **Acceptance.** Run the test and the static checks yourself and read the diff. Accept code that passes, stays within the brief, and leaves the tests and check settings as they were, then commit it. Return anything else with the reason. After a second rejection, write the code yourself.

When the code shows that the design is wrong, return to design before continuing.

**Done when:** every requirement is verified the way the design or the request calls for.

## 3. Full check

After the last slice, apply [verification](verification.md) including `pnpm verify:changed` and fix each failure at its cause until it passes.

**Done when:** the change meets Done in `AGENTS.md`, and only what belongs to it is committed.
