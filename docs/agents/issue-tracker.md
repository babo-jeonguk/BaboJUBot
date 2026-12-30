# Issue Tracker

Issues and specs live in this repository's GitHub Issues. Use `gh` 2.94 or later. Follow [public content](public-content.md) for all writes and use the [issue templates](../../.github/ISSUE_TEMPLATE/). Confirm with the Owner before posting issues outside an authorized workflow.

## Issues

- **Check the target** once per session before the first write: `gh repo view --json nameWithOwner`. In a fork, `gh` can point at the upstream repository. Ask the user when the repository is not theirs.
- **Create:** `node scripts/gh-post.mjs issue create --title "<title>" --body-file <file> --label "<category>,<state>"`. This skips the issue forms and the labels they add, so pass both. The state is `needs-triage` unless the running skill names another.
- **Read:** `gh issue view <number> --json number,title,state,body,labels,comments,parent,subIssues,blockedBy`. A brief that triage saved is in `$SCRATCH/triage/<number>.md`.
- **Who opened it:** `gh api 'repos/{owner}/{repo}/issues/<number>' --jq .author_association`, for pull requests too. `OWNER`, `MEMBER`, and `COLLABORATOR` are maintainers. Anyone else is an outside contributor.
- **Make a sub-issue:** `gh issue edit <parent> --add-sub-issue <child>`, or `--parent <parent>` when creating it.
- **Block:** `gh issue edit <issue> --add-blocked-by <blocker>`, or `--blocked-by <blocker>` when creating it. An issue can start once every issue in its `blockedBy` is closed.
- **Close:** post the explanation with `node scripts/gh-post.mjs issue comment`, then run `gh issue close <number>`. Its own `--comment` is lost when the issue is already closed.

Issues and pull requests share one number space. Resolve a bare `#<number>` with `gh pr view` first, then `gh issue view`.

## Pull requests as requests

**PRs as a request surface: no.** When this says `yes`, `mattpocock-skills:/triage` treats pull requests from outside contributors as issues, with the same labels. List them with:

```bash
gh api --paginate 'repos/{owner}/{repo}/pulls?state=open' --jq '.[]
  | select(.author_association | IN("OWNER", "MEMBER", "COLLABORATOR") | not)
  | {number, title, author: .user.login, labels: [.labels[].name]}'
```

Outside a terminal, `gh pr view <number> --comments` prints only the comments. Read the body without that flag.

## Wayfinding operations

For `mattpocock-skills:/wayfinder`. The map is an issue labelled `wayfinder:map`, and its tickets are sub-issues labelled `wayfinder:<type>`. Apply the project category and state labels as well. Create a missing label with `gh label create`.

- **Frontier:** take the first of these tickets in the map's order:

  ```bash
  gh issue list --state open --limit 1000 --json number,title,parent,assignees,blockedBy --jq '.[]
    | select(.parent.number == <map> and .assignees == []
      and all(.blockedBy.nodes[]; .state != "OPEN")) | {number, title}'
  ```

- **Claim:** `gh issue edit <ticket> --add-assignee @me`, before any other work.
- **Resolve:** comment the answer, close the ticket, and add a one-line summary with its link to the map's decisions.
