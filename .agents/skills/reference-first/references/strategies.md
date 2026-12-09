# Research Strategies

## Methods by Issue Type

| Issue type | Primary method | Must examine |
| --- | --- | --- |
| UI / UX | Surface Capture + Behavioral Recon | All UI states (empty, loading, error, unauthorized) and transitions, narrow viewports |
| Execution / Scheduling / Concurrency | Source Recon + runtime/failure | State transitions, claim/lease, timeout/retry/cancel, duplicate execution, restart recovery |
| Security / Permissions / Org isolation | Source Recon + adversarial scenarios | Enforcement sites, bypass paths, cross-org references, missing attribution, trust boundaries |
| Storage / Memory | Source Recon + persistence/recovery | Schema & migrations, atomic writes & transactions, crash recovery, deletion & sharing scope |
| Research methodology | Papers, official docs & live research systems | Evaluation criteria, reproducibility, failure reporting, claim vs. implementation gaps |
| API / Adapter | Protocol, contract & compatibility checks | Version negotiation, capabilities, unknown fields, error model, wire-compatibility tests |
| Dev tooling / Dependencies | Registry metadata + Behavioral Recon | Engine/peer ranges, API presence, real install/execution, combinations in production repos |

Combine rows for mixed issues. Match investigation depth to reversibility risk—read source and run probes for hard-to-reverse decisions (public contracts, storage formats, isolation/approval boundaries).

## Discovery Perspectives

Public OSS products & agent projects / libraries & engines providing the same mechanism as a component / commercial services (official docs & public APIs) / standards & specifications / papers, technical reports & postmortems / adjacent domains (same mechanism in a different product category) / perspectives surfaced by the Brief.

## Search Channels

Widen search channels each round: awesome lists, GitHub topics, symbol/error-message code search, alternatives & comparison posts, dependency graphs & downstream users of found candidates, paper related work & citations, issues/discussions/PRs (failure patterns), and package registries.

## Deep-Dive Selection

Select deep-dive targets by relevance to the research questions, source/test availability, execution path (`Public` / `Self-host` / `None`), maintenance health, diversity of design choices (include counterexamples alongside leading solutions), and license. Treat small or nascent projects as pattern inspiration only and label them as such.
