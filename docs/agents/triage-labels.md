# Triage Labels

Apply exactly one category and one state to each triaged issue. Replace a template default when the issue fits another category.

## Category

| Label | Meaning |
| --- | --- |
| `bug` | Broken behavior or a regression |
| `enhancement` | A new capability or an improvement to existing behavior |
| `refactor` | Internal restructuring without an intended behavior change |
| `documentation` | Documentation, templates, or contributor guidance |
| `research` | Investigation, evidence gathering, or a comparison that precedes a decision |
| `maintenance` | Repository upkeep, tooling, dependencies, or CI |

Choose the most specific category or split independent outcomes into separate issues. When the triage skill branches on bug versus enhancement, use its enhancement procedure for all five non-bug categories. Keep the chosen category on GitHub.

## State

| Label | Meaning |
| --- | --- |
| `needs-triage` | Maintainer needs to evaluate this issue |
| `needs-info` | Waiting on the reporter for more information |
| `ready-for-agent` | Fully specified and ready for an AFK agent |
| `ready-for-human` | Requires human implementation or judgment |
| `wontfix` | Will not be actioned |

When a skill names a triage role, use the matching label string from this table.

Before moving a `bug` to `ready-for-agent`, record three items in the issue or Agent Brief: the boundary to fix, expected behavior per input/state, and the target platforms to verify.

## Added by this project

Use `priority:*`, `foundation`, `feature`, `orchestration`, `research-harness`, `wayfinder:*` and GitHub contributor labels as optional context. Use `research-required` when another kind of work needs investigation first. Use the `research` category when the investigation itself is the deliverable.

For issue operations, see [issue-tracker.md](issue-tracker.md).
