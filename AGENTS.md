# BaboJUBot

General-purpose research operations platform running an independent AI research `Organization` (`Research Lead` + `Worker` team) for each `Research Goal`. Follow domain terminology in [`GLOSSARY.md`](GLOSSARY.md).

## Product Invariants

- **Organization isolation:** One top-level `Research Goal` maps to one independent `Organization`. Scope tasks, runs, memory, and reports by `Organization` ID; cross-organization sharing is limited to content explicitly designated by the Owner.
- **Human governance & code enforcement:** Research starts only after the Owner approves the initial research plan, team, and research environment specification, and the Owner always decides final completion. Additional actions require approval only when enabled in the per-organization `Approval Policy` (off by default). Enforce initial approval, final completion, and organization boundaries in product code—role docs and agent prompts are not enforcement mechanisms. Enforce `Approval Policy` items in product code wherever feasible, and via agent instructions otherwise ([ADR-0005](docs/adr/0005-approval-policy-enforcement-scope.md)).
- **Observable execution:** Surface observable status, activity, and results on the dashboard. Treat private model internal reasoning as non-public.
- **Real model safety:** Confirm account, credential, and cost authorization before including real model calls in task scope. Keep credentials and real research data out of Git.

## Commands

- Set up a clone or worktree following [CONTRIBUTING.md](CONTRIBUTING.md).
- Run a test with `pnpm --filter <package> exec vitest run <file> -t "<name>"`.
- Run `pnpm verify:changed` before pushing. Apply the other [completion checks](docs/agents/verification.md#completion-checks) for the change.

## Done

A change is done when the applicable checks pass and every document is still accurate. Report each command you ran with its result.

When a check fails for a reason outside your change, cannot run, or needs a protected file changed, finish everything else and report the change as not done, with the reason.

## Workflow

Set `SCRATCH="$PWD/.scratch"` at the worktree root for local workflow records. Keep credentials and research data out of it.

This workflow is for the maintainers' agents. When you work for an outside contributor, follow [CONTRIBUTING.md](CONTRIBUTING.md) instead.

Take a request to the last stage without waiting, unless it asks for less or a document sends you to the maintainer. Start at the stage it has reached; an issue needs no triage first. Skip a stage or step whose **Done when** already holds: design, when nothing is left to decide about what to build or how. Only the maintainer can skip review or the full check. Report what you skipped and why.

```text
issue or request ──┬──────> design ──────┬──> implementation ──> review ──> pull request ──> merged, cleaned up
                   └─ nothing to decide ─┘        ▲   ▲             │             │
                                                  │   └─ findings ──┘             │
                                                  └────────── failed CI ──────────┘
```

Start a Paseo profile that a document names with these MCP calls, filling `provider` and `settings` from the profile:

```text
list_profiles()
create_agent(
  title, initialPrompt,
  workspaceId: "<the worktree's, when the change has one>",
  provider: "<provider>/<model>",
  settings: { modeId, thinkingOptionId, systemPrompt, features: <options> }
)
```

Where a document sends work through `babojubus:/babojubus`, it is the maintainer's request to delegate that work. Attach the files of every skill the document says to send.

When a profile is unavailable, report it to the maintainer and wait.

Create a worktree only with these MCP calls, the first for a new branch and the second for an existing one:

```text
create_workspace(isolation: "worktree", branchName: "<new branch>", baseBranch: "<base branch>")
create_workspace(isolation: "worktree", mode: "checkout-branch", branch: "<existing branch>")
```

## Routing

Before you do one of these, on your own or because a document sends you to it, read its document and follow it. Where a document and a skill differ, follow the document.

- Design a change, research a question, or run an experiment → [workflow-design](docs/agents/workflow-design.md)
- Implement a change → [workflow-implementation](docs/agents/workflow-implementation.md)
- Review a change or answer findings → [workflow-review](docs/agents/workflow-review.md)
- Open, merge, or clean up after a pull request → [workflow-pull-request](docs/agents/workflow-pull-request.md)
- Explore the code or name a domain concept → [domain](docs/agents/domain.md)
- Learn how modules fit together, add one, or change what one does or connects to → [architecture](docs/architecture/architecture.md)
- Create or edit a document → [documentation](docs/agents/documentation.md)
- Decide which tests a change needs, change a dependency, or learn what CI checks → [verification](docs/agents/verification.md)
- Write a commit, branch name, issue, pull request, or comment → [public-content](docs/agents/public-content.md)
- Create, read, or update an issue → [issue-tracker](docs/agents/issue-tracker.md)
- Triage or reject an issue → [triage](docs/agents/triage.md)
- Label an issue → [triage-labels](docs/agents/triage-labels.md)
- Trace a symptom or locate tests → [code map](docs/code-map/README.md)
- Configure Providers, isolation, auth relay, or live tests → [providers](docs/providers.md)
- Write or judge code and tests → [coding standards](docs/agents/CODING_STANDARDS.md)
- Check a code worker’s brief, permissions or result → [worker](docs/agents/worker.md)
- Investigate startup recovery or shutdown → [operations](docs/operations.md)
- Edit library assets → [research harness](harness/README.md)

## Protected files

The editor hooks deny edits to the documents in the first group. The maintainer applies those edits when a hook blocks them. Shell commands and check settings still require policy review.

Change these only after the maintainer approves; another agent cannot approve. Until then leave them as they are, and report what should change and why.

- `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `CONTRIBUTING.ko.md`, and `docs/agents/`
- The settings for lint, type checks, tests, pre-commit, and CI, and every check in `scripts/`. Dependencies are not protected.
