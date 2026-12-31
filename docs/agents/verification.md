# Verification

Defines when to run checks, completion gates, and when prior check results may be reused. Step-level completion criteria live in each workflow doc.

## When to Run

- **During implementation and review fixes:** Run targeted tests and affected package typechecks (`typecheck:test` for test code, `typecheck:src` for product code, `typecheck` for both). Include callers for shared changes, widen scope when impact is unclear, or run `pnpm verify:changed` to select scope automatically.
- **Before push:** Pass `pnpm verify:changed`. It checks what changed since the last commit it fully passed in this worktree (or since the merge-base with `origin/main`), runs only the tests related to those changes inside their own packages, and names the suites and files it leaves to CI.
- **After push:** Merge only after every required CI check passes and the reviewed head has no unresolved findings or conversations.
- **After local review convergence:** Confirm formatting with only commit-intended changes present, then run [Completion Checks](#completion-checks).
- **E2E concurrency:** Playwright E2E uses fixed ports (`3199`/`5199`), so run E2E in one worktree at a time.

### Worker handoff

The worker passes the brief’s core tests, `pnpm --filter <pkg> run typecheck:src` and `pnpm exec eslint <files>`, then runs `pnpm verify:changed --base <test-commit>` immediately before reporting.

Before committing, the parent checks that HEAD still matches the test commit, the diff matches the report and allowed paths, and protected files are untouched. Repeat `--allow`, `--reported` and `--test` for each pattern, reported file and command.

```bash
node .agents/scripts/check-worker-change.ts --base <test-commit> --allow '<file-pattern>' \
  --reported <worker-reported-file> --test '<core-test-cmd>' --test 'pnpm verify:changed --base <test-commit>'
```

Expand verification when evidence is thin or changes touch permissions, state transitions or shared contracts.

## Completion Checks

| Change type | Required checks |
| --- | --- |
| Every change | `git diff --check`, `pnpm verify:changed` |
| Build or runtime environment | `pnpm build` and relevant runtime verification |
| Browser behavior | Relevant E2E specs plus live screen interaction verification |

Apply every matching row. When shared config changes, `pnpm verify:changed` runs the full `pnpm lint`, `pnpm typecheck`, and `pnpm check` (including the script and agent tool tests) and leaves the package tests and the other suites to CI. CI runs every suite on every push and is the merge evidence; a local pass never replaces it. Changes to organization lifecycle, approval, or isolation contracts also require verifying their core scenarios. Resolve the root cause of every failure.

## Reusing Results

- Record target SHA, uncommitted state, exact command or CI run, result, failure output/exit code, and unverified scope for each check.
- Reuse a passing result only after confirming subsequent diffs and environment did not affect it; re-run whenever impact is uncertain.
- When a retried CI job turns green, record the failed run, job, test, and root-cause assessment in the PR (and add the run to the tracking issue if one exists).
- Consolidate verification evidence and reuse rationale in the PR. Local reuse supplements—and never replaces—PR and `main` CI.
