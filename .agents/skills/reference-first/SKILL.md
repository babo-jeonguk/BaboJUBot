---
name: reference-first
description: Investigate prior projects, libraries, and specs for the same problem before implementation, verifying evidence via source inspection and execution to produce adopt/reject pattern recommendations.
argument-hint: "#7 | #24 #26 | <topic>"
disable-model-invocation: true
---

# Reference First

Find prior systems that solved the same problem and narrow from Reference → Evidence → Observation → Pattern → Decision.

## Boundaries

- Investigate and recommend only. Leave product code, tests, and configuration untouched; write findings so any implementer can act on them.
- Recommendations are not binding contracts. Reject patterns that conflict with the Issue, `AGENTS.md`, `GLOSSARY.md`, or an ADR, or mark them **Conflict — Owner decision**.
- Inspect and run only public sources and OSS that require no credentials. Run OSS requiring a model API against a mock provider ([references/recon.md#self-host](references/recon.md#self-host)). Any check requiring login, paid APIs, or real model calls stays **Unverified** until the Owner approves.

## Artifacts

Use `key = issue-<n>` (or `issue-<n>-<m>` for multiple issues) or a kebab-case topic slug.

- `.scratch/reference-cache/<key>/` (Git-ignored): `candidates.md`, `notes/`, `recon/`, `probes/`, `selfhost/`, `receipt.md`. Keep pinned-SHA checkouts in `.scratch/reference-cache/src/<owner>-<repo>@<sha7>/` and reuse them across runs.
- `.scratch/research/<key>-references.md` (Git-ignored): uses [assets/references-doc.md](assets/references-doc.md). Compress to evidence actually used in decisions; stays local and is never committed to Git.
- Issue receipt comment: uses [assets/receipt.md](assets/receipt.md) as a **self-contained summary** (key evidence with external primary-source URLs, pattern/decision recommendations, open decisions, and unverified scope—never mentioning `.scratch/` or other local-only paths).

## Procedure

Copy this checklist to track progress:

```text
- [ ] 1 Brief
- [ ] 2 Discovery
- [ ] 3 Recon
- [ ] 4 Synthesis
- [ ] 5 Receipt
```

**1 Brief.** Read `gh issue view <n> --comments`, parent/blocker issues, `GLOSSARY.md`, `docs/features.md`, architecture docs, relevant ADRs, and existing local research in `.scratch/research/` and `.scratch/reference-cache/`. Fill the output doc's Brief: problem to solve, analogous problem (a single mechanism, not a product name), fixed decisions, research questions, and prior research to reuse. Pick a strategy per question from [references/strategies.md](references/strategies.md).
**Done when:** every question has a source item and strategy, and every found prior research doc has a reuse verdict.

**2 Discovery.** Treat references in the issue and prior research as starting points. Search broadly across perspectives and search channels in [references/strategies.md](references/strategies.md), recording every candidate in `candidates.md`. When there are three or more perspectives, dispatch perspective workers in parallel using [assets/worker-discovery.md](assets/worker-discovery.md).
**Done when:** every perspective has saturation evidence (the final round added no new pattern, variant, or failure mode), every question has candidates or **No reference**, every candidate lists an execution path (`Public` / `Self-host` / `None`), and every deep-dive target has a selection rationale.

**3 Recon.** Investigate each deep-dive target per [references/recon.md](references/recon.md). Split multiple targets across workers using [assets/worker-recon.md](assets/worker-recon.md). Record evidence per [references/evidence.md](references/evidence.md); the main agent must reopen primary sources for every piece of evidence used in a decision.
**Done when:** every question has decision-grade evidence with levels, and every deep-dive target records its pinned SHA, verification date, and unverified scope.

**4 Synthesis.** Write the pattern table and decision table (`Adopt` / `Adopt with modification` / `Reject` / `Defer`). Cross-check against `AGENTS.md` Product Invariants, package dependency directions, and issue scope; route out-of-scope work to **Follow-up #N**. For product policy or trade-off choices, present 2–3 evidence-backed options to the Owner or record an open decision.
**Done when:** every question maps to a decision row, every adoption and rejection states a rationale, and every open decision names an owner (Owner or Issue).

**5 Receipt.** Complete **Implementation Notes** and **Limits & Unverified** in `.scratch/research/<key>-references.md`, write the self-contained summary receipt to `.scratch/reference-cache/<key>/receipt.md` (including primary-source URLs, key evidence, recommendations, open decisions, and unverified scope, with zero local `.scratch/` paths), post it, and re-read the posted comment to confirm it matches the decision table. For non-issue topics, comment on the related issue if one exists; otherwise the local references doc is the record.

```bash
node scripts/gh-post.mjs issue comment <n> --body-file .scratch/reference-cache/<key>/receipt.md
gh issue view <n> --comments
```

## Report

| Stage | Status | Evidence |
| --- | --- | --- |
| Brief | Done / Partial / Incomplete | Question count, reused research |
| Discovery | | Per-perspective saturation, candidate count |
| Recon | | Deep-dive targets & SHAs, evidence counts by level |
| Synthesis | | Pattern & decision counts, Owner choices |
| Receipt | | Local doc path (Git-ignored), comment URL |

Follow the table with inaccessible sources, unverified behaviors, and open decisions.
