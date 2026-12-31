# Agent Workflow: Pull Request

Take a reviewed change to a merged pull request with nothing left behind. Start at the step an existing pull request has reached.

```text
start ──> open ──> checks ──┬─ all clear ────> merge ──> clean up
                     ▲      ├─ failed CI ────────────────────┬──> design ──> implementation ──> review ──> push ──┐
                     │      ├─ comment ──> verdict ──┬─ fix ─┘                                                    │
                     │      │                        └─ no fix ──> reply ─────────────────────────────────────────┤
                     │      └─ behind base ──> update the branch ─────────────────────────────────────────────────┤
                     └────────────────────────────────────────────────────────────────────────────────────────────┘
```

## 1. Open

Use [public content](public-content.md) for all GitHub writes. Push the branch and open the pull request ready for review. Write the body with `mattpocock-skills:/pr`, in the sections of `.github/PULL_REQUEST_TEMPLATE.md`.

**Done when:** the pull request is open and its head is the reviewed commit.

## 2. Checks

Wait for CI with `gh pr checks <number> --required --watch`, then read the comments and reviews.

- **Failed check:** find the cause from its log with `mattpocock-skills:/diagnosing-bugs`. Take a cause in the change through design, implementation, and review. Rerun the check once when the cause is outside the change, and report it to the maintainer when it fails again.
- **Comment:** give it a verdict and carry that out, as in review. Resolve its conversation once it is answered.
- **Commit that no recorded review covers:** take it through review, unless it only brings in the base branch without a conflict.
- **Behind the base branch:** run `gh pr update-branch <number>`. Take a conflict through implementation and review.

Push each fix, correct the body where it is no longer true, and check again.

**Done when:** on the current head commit, every required check passes, no commit or comment waits for review, every conversation is resolved, and the branch is up to date with its base.

## 3. Merge

Merge the commit that passed. Wait for the maintainer's approval first when the pull request comes from an outside contributor, or changes a protected file without approval. Confirm the current head still matches the reviewed SHA before merging.

```bash
node scripts/gh-post.mjs pr merge <number> --merge --match-head-commit <head SHA>
```

**Done when:** the pull request is `MERGED`.

## 4. Clean up

- Confirm that every completed issue is closed. Record what remains on the parent issue, and close it when nothing does.
- When an outside contributor opened the pull request or an issue it closes, comment there with the matching line:

  ```text
  PR:    @<author> Thank you for contributing this! It is merged, and the next release will credit you as a contributor.
  issue: @<author> Thank you for reporting this! #<PR number> resolves it, and the next release will credit you as a contributor.
  ```

- If the change has a Paseo worktree, archive it with Paseo `archive_workspace(workspaceId)`, then run `scripts/clean-up.sh <branch>` in the main checkout. Without a worktree, run the script directly. It updates the local base branch and deletes the merged branch, keeping anything still in use. When archiving would lose work, keep the worktree and report the warning. Archiving saves the worktree's `$SCRATCH/` to the main checkout and ends every agent in the worktree. When you are one of them, report first and leave the archive and the script to the maintainer.

**Done when:** the pull request, the merge commit, the closed issues, and anything left behind are reported. Report a failed cleanup separately from the merge.
