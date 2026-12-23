# Review Fixes

Apply this procedure when addressing review feedback. When asked only to review, return the review report without editing.

## 1. Verify Findings

- Compare the PR base/head and reviewed SHA against current code. Verify each finding's ID, axis (`Standards` / `Spec`), location, failure condition, impact, and cited spec/standard rule.
- Classify every finding with evidence and next action using the table below. Wait on changes that depend on an Owner decision, and resolve blockers rather than deferring them away.
- Decide **whether to fix in this round** by impact—reviewer severity labels and suggested patches are inputs, not decisions. Fix in this round any violation of issue acceptance criteria or confirmed decisions, any defect introduced or widened by this PR, and any security, data-loss, or irreversible risk in code touched by this PR. Record other valid findings as follow-ups (citing evidence such as pre-existing on base) and ask the Owner whether to include them now.
- Evaluate design recommendations on merit rather than treating them as automatic merge blockers. Tag mechanically checkable findings as **automated-check candidates** in the round log. Route all GitHub posts through [Posted Paths and Links](issue-tracker.md#posted-paths-and-links).

| Verdict | Required Evidence |
| --- | --- |
| Fixed | Reproduction, fix SHA, regression verification |
| Refuted | Code, contract, or reproduction proving the finding does not hold |
| Intended behavior | Link to requirement or confirmed decision |
| Owner decision needed | Conflict evidence, options, and impact |
| Follow-up | Regression vs. pre-existing classification, deferral reason, issue link, residual risk |

**Done when:** every finding has a verdict, evidence, next action, and clear blocker status.

## 2. Root-Cause Fix and Regression Verification

- Trace each symptom to the design flaw that allowed it (missing or duplicated responsibility, scattered rules, broken ordering) and fix it at the owning boundary, removing band-aid guards made obsolete by the fix.
- Reproduce the failure first when feasible, audit sibling sites and adjacent failure paths for the same root cause, and keep scope bounded to that root cause and contract.
- Commit the regression test first, then delegate the product code fix to a [code worker](worker.md#1-roles).
- Confirm the regression test fails before the fix and passes after, without adding test-only retries or wakes that mask product defects; record explicit limits if reproduction is infeasible.
- Run checks per [verification.md](verification.md), update docs and evidence after convergence, commit/push to the existing PR branch, and hand off the re-review while CI runs; confirm CI before merge.

**Done when:** root cause, sibling audit scope, and current-head verification evidence are linked for every fix.

## 3. Re-review and Convergence

- Inspect the diff since the prior review and existing finding statuses first. Trace callers whenever permissions, state transitions, or shared contracts change, and state the reason whenever a full re-review is warranted. Keep finding IDs deduplicated.
- One round is **intake → verify & fix → check re-review**. If a PR has not converged after 3 rounds, pause before further edits to reassess evidence, recurring causes, scope, and approach with the Owner while keeping open blockers intact.
- Refresh the PR body via the `pr` skill and [PR template](../../.github/PULL_REQUEST_TEMPLATE.md) whenever fixes change scope, verification, or merge risk.
- Post a PR comment for any round that changed code or finding verdicts (recording round number, reviewed/fix SHAs, finding statuses with evidence, and automated-check candidates) so state survives across sessions. Fold no-change passing rounds and CI updates into the next round comment or the post-merge comment. Before PR creation, keep the round log locally, run [Completion Checks](verification.md#completion-checks) after convergence, and move the log to the PR once created.
- For external review fixes on an existing PR, handoff finishes upon delivering the block below. Merge only when explicitly requested.

**Done when:** re-review scope, round number, finding statuses, and next action are traceable (or handoff is delivered for external review).

## External Review Request Format

Fill in concrete values and deliver as a **single five-backtick fenced block**. Use pinned-SHA URLs and decision comment links; exclude credentials and real research data.

`````text
Review this PR using mattpocock-skills v1.3.2 code-review, keeping Standards and Spec strictly separate:
https://github.com/mattpocock/skills/blob/v1.3.2/skills/engineering/code-review/SKILL.md
Repository / PR: <URL>
Spec & confirmed decisions / Repo standards: <links; state Owner-approved requirements if no issue> / CODING_STANDARDS.md Anti-Patterns (<pinned-SHA URL>#anti-patterns)
Base / Head SHA: <base SHA> / <head SHA>
Full diff: git diff <base>...<head>
Commits: git log <base>..<head> --oneline
Round / Prior reviewed SHA & delta diff: <N / none for first review>
Before & after behavior / Risk: <summary>
Verification: <commands + SHA or CI run + results> / Unverified scope: <summary>
Prior findings: <ID · axis · verdict · fix SHA/check or decision/refutation evidence> / Blockers: <list or none>
Include location, failure condition, impact, and cited spec/standard rule for every finding, and distinguish hard violations from design recommendations.
Tag any mechanically checkable finding as "automated-check candidate".
Report all counterexamples sharing the same root cause in this round rather than dribbling them across rounds.
Prefer simple designs that close an entire class at once (accept known simple shapes, fail closed on the rest) over imitating external tool syntax or patching individual edge cases.
Check whether review-fix additions introduced new anti-patterns (hand-rolled parsers, global/object patching, duplicated shared helpers, undocumented library internals) or scope creep.
Separate theoretical counterexamples with no live call path in the repo as "theoretical path" and state whether they block merge.
For re-reviews, inspect the delta diff and prior findings first, trace affected paths for permission/state/shared-contract changes, and state your review scope.
`````
