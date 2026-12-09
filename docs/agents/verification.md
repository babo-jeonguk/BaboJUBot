# Verification

Defines when to run checks, completion gates, and when prior check results may be reused. Step-level completion criteria live in each workflow doc.

## When to Run

- **During implementation and review fixes:** Run targeted tests and affected package typechecks (`typecheck:test` for test code, `typecheck:src` for product code, `typecheck` for both). Include callers for shared changes, widen scope when impact is unclear, or run `pnpm verify:changed` to select scope automatically.
- **Worker handoff:** The worker passes its brief's test, typecheck, and lint commands and runs `pnpm verify:changed --base <test-commit>` immediately before reporting. At acceptance, the parent re-runs the slice's core tests and `pnpm verify:changed --base <test-commit>` (typecheck may be reused if run after the last code edit). Expand parent verification whenever evidence is thin or changes touch permissions, state transitions, or shared contracts.
- **Before review:** Pass `pnpm verify:changed` (auto-selects lint, typecheck, and `pnpm check` scopes from files changed since `origin/main`, including uncommitted edits).
- **After local review convergence:** Confirm formatting with only commit-intended changes present, then run [Completion Checks](#completion-checks).
- **E2E concurrency:** Playwright E2E uses fixed ports (`3199`/`5199`), so run E2E in one worktree at a time.

## Completion Checks

| Change type | Required checks |
| --- | --- |
| Every change | `git diff --check`, `pnpm verify:changed --tests` |
| Build or runtime environment | `pnpm build` and relevant runtime verification |
| Browser behavior | Relevant E2E specs plus live screen interaction verification |

Apply every matching row. `--tests` adds tests for changed packages and their dependents (and runs full `pnpm lint`, `pnpm typecheck`, `pnpm check`, and `pnpm test` when shared config changes). Rely on CI for full per-package sweeps on every push unless local impact is unclear. Changes to organization lifecycle, approval, or isolation contracts also require verifying their core scenarios. Resolve the root cause of every failure.

## Reusing Results

- Record target SHA, uncommitted state, exact command or CI run, result, failure output/exit code, and unverified scope for each check.
- Reuse a passing result only after confirming subsequent diffs and environment did not affect it; re-run whenever impact is uncertain.
- When a retried CI job turns green, record the failed run, job, test, and root-cause assessment in the PR (and add the run to the tracking issue if one exists).
- Consolidate verification evidence and reuse rationale in the PR. Local reuse supplements—and never replaces—PR and `main` CI.
