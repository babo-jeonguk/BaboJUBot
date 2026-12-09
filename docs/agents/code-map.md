# Code Map

Open the single slice file matching your task, start from its entrypoints and tests, and search outward to trace calls and contracts. If a topic is missing, search from the nearest entrypoint.

## Index

Each slice file has a Task / Symptom → Entrypoints → Tests table; areas where an action crosses multiple boundaries end with a flow path.

| Area | Slice file |
| --- | --- |
| Organization creation, Events, common shell | [organizations](code-map/organizations.md) |
| Runs, organization tools, conversations | [runs-and-conversations](code-map/runs-and-conversations.md) |
| Initial research approval, harness | [initial-approval](code-map/initial-approval.md) |
| Role, Soul, Skill copy editing | [instruction-copies](code-map/instruction-copies.md) |
| Tasks, worker runs, artifacts | [tasks](code-map/tasks.md) |
| Research Map | [research-map](code-map/research-map.md) |
| Result submission, final completion | [results](code-map/results.md) |
| Approval policy, adding workers | [approval-policy](code-map/approval-policy.md) |
| Provider connections, per-agent provider/model, global defaults, concurrency caps | [providers](code-map/providers.md) |
| Pause/resume/abort, Stop Run, Interrupt and Send, Queued Messages | [control](code-map/control.md) |
| Heartbeat, memory, server restart recovery | [heartbeat-and-recovery](code-map/heartbeat-and-recovery.md) |
| Notification outbox, fake channel, Inbox | [notifications](code-map/notifications.md) |
| Dashboard metrics, Home overview | [dashboard](code-map/dashboard.md) |
| Agent org chart, names, faces | [agent-chart](code-map/agent-chart.md) |
| Dev environment: server lifecycle, embedded Postgres, scripts, CI, hooks, code worker | [dev-environment](code-map/dev-environment.md) |
| Shared change path: HTTP route and post-commit ordering across contracts/schema/DB/Events | [shared-path](code-map/shared-path.md) |

## Maintenance Rules

Keep **locations only** in the code map: task/symptom, file and symbol names, and test files or `describe` titles. Behavior, rules, exceptions, and unverified scope belong in `docs/current-implementation.md` and test names.

- Update the affected row or flow path in the same PR whenever files, symbols, or tests are added, moved, or removed. Leave the map untouched when only behavior at an existing location changes.
- `pnpm check:docs` validates file notations, code-span symbols, `Tests`-column titles, package exports, and pnpm scripts on every non-code-block line (`scripts/check-code-map.mjs`).
  - Write unique file notations (like `core/run.ts`), place each symbol on the same line as its defining file, and reserve backticks for real code identifiers, paths, commands, or literals.
  - Fenced Flow Path blocks are unchecked—update renamed symbols in them manually.
- Split a row into separate rows when multiple tasks accumulate in one row.
- Add a new slice file and index row only when an area is implemented.
