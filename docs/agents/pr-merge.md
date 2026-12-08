# PR Merge

Execute merge requests through all 5 steps below plus the completion report.

## 1. Verify Target and Current State

- Identify the PR for the current branch when no number is given, asking only if ambiguous. Check repository, base/head branches and SHAs, diff and commits, linked issues, body/comments/reviews, CI status, and mergeability via `gh pr view`, `gh pr diff`, and `git`.
- Preserve the starting branch/worktree and any uncommitted changes, and inspect open stacked PRs based on this head or branches checked out in other worktrees.
- Cross-check external review SHAs, finding resolutions, and round history against the PR record and current head ([Re-review and Convergence](review-fixes.md#3-re-review-and-convergence)).

**Done when:** target PR, open blockers, and work to preserve are confirmed.

## 2. Synchronize Implementation and Records

- Compare the final diff against the issue's research, confirmed decisions, and acceptance criteria—checking before/after user behavior, boundary-level fixes and invariant enforcement, contract/storage/dependency/deployment impact, and any unintended additions.
- Search `README.md`, `docs/current-implementation.md`, `CONTRIBUTING.md`, `GLOSSARY.md`, relevant docs, linked issues, parent/epic issues, and follow-up/dependent issues using the changed concepts, paths, and states. Classify every match as **Update**, **Keep (historical or linked to source of truth)**, or **Follow-up**. Record updates per [docs/README.md](../README.md) and path changes in [code-map.md](code-map.md).
- Apply doc edits on the PR head and inspect the diff; review and verify any additional code edits. Refresh the PR body via the `pr` skill and [PR template](../../.github/PULL_REQUEST_TEMPLATE.md) for final scope, verification, and limits (keep round history in comments).
- Update existing issues with agreed outcomes and resolve contract conflicts while deferring merge/completion closures until after merge succeeds. Classify out-of-scope defects as regression, pre-existing, or environment issues; escalate new product decisions to the Owner and follow [issue-tracker.md](issue-tracker.md) for new issues.
- Under Paseo, dispatch docs and issue auditors via `create_agent` to perform this cross-check and classify results ([Auditors](dev-orchestration.md#4-auditors)).

**Done when:** code and records match, and Keep/Follow-up classifications and merge rationale are backed by evidence.

## 3. Verify Final Head

- Confirm all checks from [verification.md](verification.md), all required CI checks on the current head, and any required off-CI checks have succeeded (unrun, cancelled, or failed checks count as failed).
- Resolve the root cause of any failed required check, review blocker, or merge conflict and re-verify; re-run affected checks after any new commit.
- Rebase or sync with base only when needed for conflicts, contract changes, or integration-check policy, then re-verify the final head.

**Done when:** final head SHA matches all verification evidence with zero failing required CI checks or open review blockers.

## 4. Execute Merge

1. Confirm final head SHA, base branch, post-merge issue actions, branch delete/keep plan, and any stacked-PR base updates with expected diffs.
2. Re-verify PR identity, head, base, and blockers immediately before merging and update the plan if anything changed.
3. Merge as a **merge commit** (keep branch cleanup for Step 5; avoid squash, rebase merge, admin bypass, or force push):

   ```bash
   gh pr merge <number> --merge --match-head-commit <final-head-SHA>
   ```

**Done when:** PR state is `MERGED` and the merge commit SHA is recorded. Proceed to Step 5 only after confirmation.

## 5. Close Records and Clean Up Locally

- Check whether linked issues auto-closed and update completed issues with outcome, PR link, and status. Update parent/epic issues with remaining work and close them only when all criteria are satisfied.
- Retarget approved stacked PRs and inspect their updated diffs. Preserve branches used as base/head of open PRs or checked out in other worktrees.
- Fast-forward the local base branch to remote while preserving local work (report without overwriting if unique commits or uncommitted edits block fast-forward). Delete unused branches fully contained in base locally (`git branch -d`) and remotely (`git push origin --delete`), leaving external forks intact.
- Run `git fetch --prune` and verify local/remote base SHAs, worktrees, PR and key issue states, and branch cleanup results.
- Run post-merge checks only when justified (new integration merge or failure investigation). Report current base-push CI status; wait for completion only when requested or needed for investigation.
- If a dedicated Paseo worktree workspace was used for this issue, post the merge result to the issue first, archive that workspace via `paseo workspace archive <workspace-id>` (leaving the main checkout workspace unarchived), and then delete the merged branch.

**Done when:** records, local base, worktrees, and branch states are verified. If any post-merge step fails, report merge success separately from incomplete cleanup, continue safe steps, and record blockers.

## Completion Report

Report PR URL, merge method and SHA, behavior changes and merge rationale, doc/issue updates and key Keep reasons, verified head/results/unverified scope/post-merge check rationale/base CI status, and local cleanup/remaining work.

Keep the PR body focused on scope, verification, and limits; post the outcome, merge SHA, and any unlogged final re-review/CI results as a post-merge PR comment; update issues with acceptance status and follow-ups linking back to the PR. Route all GitHub text posts through [Posted Paths and Links](issue-tracker.md#posted-paths-and-links).
