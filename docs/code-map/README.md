# Code Map

Open the single slice file matching your task, start from its entrypoints and tests, and search outward to trace calls and contracts. If a topic is missing, search from the nearest entrypoint.

## Index

Each slice file has a Task / Symptom → Entrypoints → Tests table; areas where an action crosses multiple boundaries end with a flow path.

| Area | Slice file |
| --- | --- |
| Organization creation, Events, common shell | [organizations](organizations.md) |
| Runs, organization tools, conversations | [runs-and-conversations](runs-and-conversations.md) |
| Initial research approval, harness | [initial-approval](initial-approval.md) |
| Role, Soul, Skill copy editing | [instruction-copies](instruction-copies.md) |
| Tasks, worker runs, artifacts | [tasks](tasks.md) |
| Research Map | [research-map](research-map.md) |
| Result submission, final completion | [results](results.md) |
| Approval policy, adding workers | [approval-policy](approval-policy.md) |
| Provider connections, per-agent provider/model, global defaults, concurrency caps | [providers](providers.md) |
| Pause/resume/abort, Stop Run, Interrupt and Send, Queued Messages | [control](control.md) |
| Heartbeat, memory, server restart recovery | [heartbeat-and-recovery](heartbeat-and-recovery.md) |
| Notification outbox, fake channel, Inbox | [notifications](notifications.md) |
| Dashboard metrics, Home overview | [dashboard](dashboard.md) |
| Agent org chart, names, faces | [agent-chart](agent-chart.md) |
| Dev environment: server lifecycle, embedded Postgres, scripts, CI, hooks, code worker | [dev-environment](dev-environment.md) |
| Shared change path: HTTP route and post-commit ordering across contracts/schema/DB/Events | [shared-path](shared-path.md) |
