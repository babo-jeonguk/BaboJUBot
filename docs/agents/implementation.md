# Implementation

Execute `implement` requests on a dedicated working branch through implementation, verification, local review, commit, push, and PR creation. Owner-specified scope and delivery instructions take precedence; PR merging is a separate request.

## 1. Start and Primary-Source Verification

- Check the base SHA, current branch/worktree, and uncommitted changes. Create a new working branch from the latest remote base for new work, or continue on the existing branch. Preserve existing local changes; when concurrent work touches the same directory, use a [Paseo worktree workspace](dev-orchestration.md#1-session-layout).
- Read the issue body, comments, parent/blocker issues, and [features.md](../features.md) (or Owner-approved requirements when no issue exists).
- For any evidence adopted from a `reference-first` receipt or research doc, open the primary source URLs directly (source code, official docs; for UI claims, interact with live screens and inspect screenshots directly) rather than relying on summaries. Record checked URLs, SHAs/files/sections, and adopt/reject reasons; report anything inaccessible as unverified. Distinguish research recommendations from confirmed decisions, and supplement only missing evidence.

**Done when:** base SHA, workspace, requirements, and open decisions are identified, and all adopted reference evidence has been verified at primary sources with recorded rationale.

## 2. Implement and Verify

- Navigate via [code-map.md](code-map.md), fix or implement at the boundary owning the behavior, and update affected docs per [docs/README.md](../README.md). Ask the Owner about unresolved product decisions while continuing independent work.
- Follow the `tdd` skill slice by slice—one slice at a time—delegating product edits per [worker.md](worker.md). If all worker models hit quota or fail to converge, the parent implements directly and records why:
  1. **RED (parent):** Write the failing test, pass lint and test typecheck (`pnpm --filter <pkg> run typecheck:test`), verify it fails for the intended reason, and commit only the test.
  2. **GREEN (worker):** Dispatch a brief against that test commit so the worker updates product code until tests, lint, and `typecheck:src` pass.
  3. **Accept (parent):** [Review and accept](worker.md#6-review-and-acceptance) the change, then commit product code.
- Run checks per [verification.md](verification.md).
- Run local review per [review-fixes.md](review-fixes.md) through convergence.
- Format commit messages per [commit-messages.md](commit-messages.md), then proceed to Step 3.

**Done when:** every requirement has verification evidence and explicit unverified scope, code and docs match, and only in-scope changes are committed.

## 3. Push, PR and External Review Handoff

- Push the working branch, confirm its base branch, and create or update the PR using the `pr` skill and [PR template](../../.github/PULL_REQUEST_TEMPLATE.md). Include `Closes #N` only for completed issues, and run PR creation/edits through [Posted Paths and Links](issue-tracker.md#posted-paths-and-links).
- Deliver the [External Review Request Format](review-fixes.md#external-review-request-format) to the Owner right after the push, while CI runs.
- Verify all required CI checks pass and align the PR body with the current head SHA.

**Done when:** PR URL, final head SHA, CI results, review status, and the external review handoff block are delivered, with any incomplete items or blockers listed explicitly.
