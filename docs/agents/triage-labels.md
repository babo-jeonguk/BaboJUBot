# Triage Labels

The repository's GitHub labels match the canonical role names in `mattpocock/skills`. Apply one `category` label and one `state` label to every issue.

| Group | Label | Meaning |
| --- | --- | --- |
| category | `bug` | Broken behavior |
| category | `enhancement` | New capability or improvement |
| state | `needs-triage` | Awaiting maintainer evaluation |
| state | `needs-info` | Awaiting more details from reporter |
| state | `ready-for-agent` | Specified clearly enough for AFK agent implementation |
| state | `ready-for-human` | Requires human implementation |
| state | `wontfix` | Declined |

Optional labels (`priority:*`, `research-required`, `foundation`, `feature`, `orchestration`, `research-harness`, `wayfinder:*`, and GitHub defaults) supplement rather than replace `category` and `state`.

Before moving a `bug` to `ready-for-agent`, record three items in the issue or Agent Brief: the boundary to fix, expected behavior per input/state, and the target platforms to verify.

For `gh` label commands, see [issue-tracker.md](issue-tracker.md).
