# BaboJUBot

General-purpose research operations platform running an independent AI research `Organization` (`Research Lead` + `Worker` team) for each `Research Goal`. Follow domain terminology in [`GLOSSARY.md`](GLOSSARY.md).

## Product Invariants

- **Organization isolation:** One top-level `Research Goal` maps to one independent `Organization`. Scope tasks, runs, memory, and reports by `Organization` ID; cross-organization sharing is limited to content explicitly designated by the Owner.
- **Human governance & code enforcement:** Research starts only after the Owner approves the initial research plan, team, and research environment specification, and the Owner always decides final completion. Additional actions require approval only when enabled in the per-organization `Approval Policy` (off by default). Enforce initial approval, final completion, and organization boundaries in product code—role docs and agent prompts are not enforcement mechanisms. Enforce `Approval Policy` items in product code wherever feasible, and via agent instructions otherwise ([ADR-0005](docs/adr/0005-approval-policy-enforcement-scope.md)).
- **Observable execution:** Surface observable status, activity, and results on the dashboard. Treat private model internal reasoning as non-public.
- **Real model safety:** Confirm account, credential, and cost authorization before including real model calls in task scope. Keep credentials and real research data out of Git.

## Routing

Read the matching workflow doc before starting and follow it through its completion criteria. Read only the relevant sections of reference docs, and check [ADRs](docs/adr/) that govern the area you are touching. Open `docs/research/` and [project-intent](docs/project-intent.md) only when revisiting historical context or when an issue or workflow points to them.

- Issue work & triage → [issue-tracker](docs/agents/issue-tracker.md), [triage-labels](docs/agents/triage-labels.md)
- Pre-implementation reference research → [reference-first](.agents/skills/reference-first/SKILL.md) (`/reference-first #<n>`)
- Implementation & `implement` → [implementation](docs/agents/implementation.md) (through push & PR)
- Review fixes & external review handoff → [review-fixes](docs/agents/review-fixes.md)
- PR merge → [pr-merge](docs/agents/pr-merge.md)
- PR & issue templates → [PR template](.github/PULL_REQUEST_TEMPLATE.md), [issue templates](.github/ISSUE_TEMPLATE/)
- Commit messages → [commit-messages](docs/agents/commit-messages.md)
- Code, test & CI standards → [CODING_STANDARDS.md](CODING_STANDARDS.md)
- Verification & reusing check results → [verification](docs/agents/verification.md)
- Code worker delegation & Paseo orchestration → [worker](docs/agents/worker.md), [dev-orchestration](docs/agents/dev-orchestration.md)
- Code navigation & bug tracing → [code-map](docs/agents/code-map.md)
- Implemented behavior, API/error codes & UI rules → [current-implementation](docs/current-implementation.md)
- Target feature scope, screen map & out-of-scope rules → [features](docs/features.md)
- Architecture, package boundaries, seams & invariant enforcement → [architecture](docs/architecture.md)
- Real providers, isolation, auth relay & live testing → [providers](docs/providers.md)
- Contribution guide, dev setup, demo, CI & DB → [CONTRIBUTING.md](CONTRIBUTING.md)
- Domain terms, meaning conflicts & ADRs → [domain](docs/agents/domain.md)
- Documentation map & authoring rules → [docs/README.md](docs/README.md)
