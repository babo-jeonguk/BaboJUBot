# Issue Tracker: GitHub

Repository: `babo-jeonguk/BaboJUBot` via `gh` (inferred from the git remote inside a clone). Confirm with the Owner before creating or posting issues outside an authorized skill workflow.

## Query, Update and Link

| Action | Command |
| --- | --- |
| View issue | `gh issue view <n> --comments` (`--json labels` for labels) |
| List issues | `gh issue list --state open --json number,title,body,labels,comments` (narrow with `--label`, `--state`, `--jq`) |
| Create / comment | `node scripts/gh-post.mjs issue create --title "..." --body-file <file>` / `node scripts/gh-post.mjs issue comment <n> --body-file <file>` (use `--body-file` for multi-line bodies) |
| Edit labels / close | `gh issue edit <n> --add-label "..." --remove-label "..."`; post closing notes via `node scripts/gh-post.mjs issue comment <n> --body "..."` before `gh issue close <n>` (see [triage labels](triage-labels.md)) |
| Numeric database ID | `gh api repos/<owner>/<repo>/issues/<n> --jq .id` |
| Add blocker | `gh api --method POST repos/<owner>/<repo>/issues/<blocked>/dependencies/blocked_by -F issue_id=<blocker-db-id>` |
| Link parent / sub-issue | `gh api --method POST repos/<owner>/<repo>/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>` |

- Structure new issue bodies from the matching template in [`.github/ISSUE_TEMPLATE/`](../../.github/ISSUE_TEMPLATE/) (spec, ticket, or bug) and apply the template's frontmatter labels via `--label` (preferring any state label specified by the invoking skill). If a label does not exist yet, create it from the triage labels table and retry.
- In skill instructions, *"publish to the issue tracker"* means creating issues and linking blockers; *"fetch the relevant ticket"* means viewing the issue with comments.
- Confirm the target repo with `gh repo view --json nameWithOwner` before the first `gh issue create` in a session (forks can default to an upstream parent) and ask the Owner if it does not match the Owner's repository.
- Post closing comments with `issue comment` *before* `gh issue close`—`gh issue close --comment` silently drops comments on already-closed issues while exiting 0.

## Posted Paths and Links

Reference only resources readers can open from the repository in any GitHub issue or PR title, body, or comment. Summarize evidence inline or link committed files using full GitHub blob URLs (`https://github.com/<owner>/<repo>/blob/<branch-or-full-SHA>/<path>`), since relative links do not resolve on GitHub issue/PR pages.

- Route every `gh issue` / `gh pr` command that writes a title, body, comment, review, or merge message through `node scripts/gh-post.mjs` with the same arguments. The wrapper validates the content before calling `gh` and exits 1 without posting on violations.
- Avoid referencing Git-ignored folders by path; refer to product runtime locations by config variable (such as `BABOJUBOT_HOME`) and artifact output destinations by generic phrases (such as "a temporary folder outside the repository"). Bare filenames like `auth.json` are fine. Follow this rule even for phrasings the checker cannot catch automatically.
- Write all links in standard Markdown (raw HTML `href` is rejected), using clean repo-relative paths and GitHub blob refs pointing to an `origin` branch or a full 40-character SHA pushed to `origin` (local branches, tags, short SHAs, and `origin/...` refs are rejected).
- Local paths passed to `--body-file` are never posted; only their contents are checked.

## PRs

**PRs as a request surface: no.** (Consumed by `triage`: external PRs are not triaged as feature requests.)

When given a bare number, probe `gh pr view <n>` first and fall back to `gh issue view <n>`. Read PR details with `gh pr view <n>`, comments with `gh pr view <n> --comments` (prints comments only in non-TTY), and diffs with `gh pr diff <n>`. Route text-writing PR operations (`gh pr comment`, `gh pr edit`, `gh pr merge`, etc.) through [Posted Paths and Links](#posted-paths-and-links).

## Wayfinder

1. **Map:** Keep `Notes`, `Decisions-so-far`, and `Fog` in the `wayfinder:map` issue. Link child issues as native sub-issues with `wayfinder:<type>` (`research` / `prototype` / `grilling` / `task`) labels; if the API is unavailable, use a task list in the map and `Part of #<map>` on line 1 of each child.
2. **Frontier:** Pick the first open, unassigned child in map order with zero open blockers (`issue_dependencies_summary.blocked_by == 0`, or confirm all issues listed in `Blocked by: #<n>, ...` on line 1 are closed).
3. **Claim:** Assign yourself as the first write of the session via `gh issue edit <n> --add-assignee @me`.
4. **Resolve:** Post the answer as a comment, close the issue, and append a summary with link to `Decisions-so-far` on the map.
