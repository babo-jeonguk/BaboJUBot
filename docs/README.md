# Documentation Map and Authoring Rules

Every question has one authoritative document; other docs link or summarize only as needed.

## Product Reference

| Question | Authoritative Doc |
| --- | --- |
| What is BaboJUBot, and how do end users start? | [README.md](../README.md) (Korean: [README.ko.md](../README.ko.md)) |
| What is currently implemented and working? | [current-implementation.md](current-implementation.md): implemented live behavior, API/error codes, UI interactions, recovery, and guarantees |
| What is in scope and out of scope? | [features.md](features.md): target feature scope, dashboard screen map, out-of-scope boundaries, and open scope decisions (live details live in [current-implementation.md](current-implementation.md); completion evidence lives in issues/PRs) |
| How are real AI providers configured, isolated, and tested? | [providers.md](providers.md): provider connections, product logins, per-organization folders, Docker isolation and auth relay, Supervisor, compaction, and live tests |
| What does a domain term mean? | [GLOSSARY.md](../GLOSSARY.md): canonical domain vocabulary |
| Where are responsibilities, seams, and invariants enforced? | [architecture.md](architecture.md): target modules, package boundaries, seams, invariant enforcement, and implementation phases |
| Why was a technical or architectural decision made? | [docs/adr/](adr/): accepted ADRs with context, alternatives, rationale, and consequences |
| How is the Research Harness library structured? | [harness/README.md](../harness/README.md): Role, Soul, Skill, and Research Flow Template library |
| What are the requirements, decisions, and evidence for a task? | [GitHub Issues](https://github.com/babo-jeonguk/BaboJUBot/issues) and [Pull Requests](https://github.com/babo-jeonguk/BaboJUBot/pulls) |

## Development Operations

Always-loaded routing lives in [AGENTS.md](../AGENTS.md) ([CLAUDE.md](../CLAUDE.md) references it directly). Contributor setup, demo walkthrough, CI, and database configuration live in [CONTRIBUTING.md](../CONTRIBUTING.md) (Korean: [CONTRIBUTING.ko.md](../CONTRIBUTING.ko.md)).

| Layer | Question | Documents |
| --- | --- | --- |
| Workflow | What to do, in what order, and when it is done | [issue-tracker.md](agents/issue-tracker.md) (+ [triage-labels.md](agents/triage-labels.md)) → [implementation.md](agents/implementation.md) → [review-fixes.md](agents/review-fixes.md) → [pr-merge.md](agents/pr-merge.md) |
| Tools & Guides | How to execute a specific mechanism | [verification.md](agents/verification.md), [worker.md](agents/worker.md), [dev-orchestration.md](agents/dev-orchestration.md), [commit-messages.md](agents/commit-messages.md), [domain.md](agents/domain.md), [code-map.md](agents/code-map.md) |
| Standards | What code, tests, and CI must look like | [CODING_STANDARDS.md](../CODING_STANDARDS.md) (judgment rules for review), `eslint.config.js` and `pnpm check` (automated checks) |
| Templates | What shape to write | [PR template](../.github/PULL_REQUEST_TEMPLATE.md), [issue templates](../.github/ISSUE_TEMPLATE/), [external review request](agents/review-fixes.md#external-review-request-format), [worker brief](agents/worker.md#3-brief) |

## Background and Research Records

Historical records preserve the requirements, observations, and recommendations captured at the time of writing (along with dates, pinned versions, and unverified scope). Check the current Product Reference docs and GitHub issues for active decisions.

- [project-intent.md](project-intent.md): original user requirements interview and requirement evolution.
- `docs/research/`: pre-implementation reference research (`issue-<n>-references.md`, `<topic>-references.md`), implementation verification records (`issue-<n>-implementation.md`, `*-verification.md`), and comparative surveys (`*-survey.md`).

## Authoring and Maintenance Rules

1. **Ownership:** Give each document one primary question and each section one sub-question, step, or comparison axis; merge or split overlapping scopes.
2. **Single source of truth:** Define each fact or rule in one authoritative location. Code, manifests, and configs are the source of truth for file lists, commands, and settings; keep only navigation information in docs.
3. **Composition:** State each document's scope on line 1. Workflow docs hold ordered steps and completion criteria; tool docs hold how-to details; templates hold structure and self-contained guidance. Link only when the reader must open that doc for the current step. Register new docs in this map (and in `AGENTS.md` Routing if required during work), and add a doc only when it has real content.
4. **Updates:** Update affected docs, links, and summaries in the same change as the standard or behavior change. Preserve historical interview and research originals, linking to current docs when premises have changed.
5. **Checks:** Manually review ownership overlaps/gaps, current-vs-historical separation, and links; do not link or point to Git-untracked files or folders. Run `pnpm check:docs` to verify links and reject Git-ignored dot-folder paths (except inside `.agents/` and `.opencode/` tool definitions). Report meaning conflicts in confirmed docs per [Ambiguity and Conflict Reporting](agents/domain.md#ambiguity-and-conflict-reporting).
