# Domain Documentation Rules

Repository-specific rules for [GLOSSARY.md](../../GLOSSARY.md) and [docs/adr/](../adr/). For glossary/ADR formats and modeling workflow, use the `domain-modeling` skill.

## Before exploring

Read the root glossary and the ADRs governing the area. Name any ADR a proposal would reopen and explain why.

## Terminology

- Use canonical terms from `GLOSSARY.md` across issues, code, tests, contracts, docs, and reports, avoiding `_Avoid_` synonyms.
- Keep `GLOSSARY.md` focused purely on **what each concept is**. Move storage choices, state transitions, frameworks, data formats, or product selections to issues or ADRs.

## Ambiguity and Conflict Reporting

When a request, issue, or codebase conflicts with `GLOSSARY.md`, an ADR, or another confirmed doc—or when a term is overloaded or missing—report the **evidence locations and competing interpretations to the Owner** rather than guessing. Update `GLOSSARY.md` immediately once the Owner confirms the resolution.

## Context Boundary

This repository uses a **single-context layout** with one root `GLOSSARY.md`. `orchestration` and `research-harness` are responsibility boundaries, and Organization isolation is a data/runtime/memory boundary—not separate glossary contexts.

If a domain word genuinely requires conflicting definitions across areas, report concrete cases and first propose disambiguating terms within the root glossary. Introduce per-context glossaries and `GLOSSARY-MAP.md` only after Owner approval.

## ADRs

Create a new ADR in `docs/adr/NNNN-slug.md` only after **Owner confirmation** when all criteria in the `domain-modeling` skill hold. Keep issue-scoped decisions inside the issue.
