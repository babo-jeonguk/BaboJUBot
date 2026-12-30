# Research Harness

Library of Role, Soul, Skill, and Research Flow Template assets following `AGENTS.md`, `SOUL.md`, and `SKILL.md` conventions. Architecture and per-agent copy freeze rules live in [architecture.md](../docs/architecture/research-harness.md#research-harness-to-control-plane-and-agent-runtime).

The server reads this directory on demand. Changes here apply only to newly created Organizations and Workers; existing per-agent copies stay intact.

```text
roles/<name>/role.json          label, agent (lead|worker), skills (Skill name list), heartbeatMinutes (default 60)
roles/<name>/AGENTS.md          Role instructions → agent copy AGENTS.md
roles/<name>/SOUL.md            Soul → agent copy SOUL.md
skills/<name>/SKILL.md          Agent Skills format (frontmatter name & description) → copy skills/<name>/SKILL.md
templates/<name>/template.json  Research Flow Template: label, description, nodeKinds, linkKinds
```

- Names use lowercase letters, digits, and hyphens; each `SKILL.md` `name` must match its directory name. Files must be UTF-8 and at most 1 MiB.
- `roles/lead` is assigned to every new Organization's Research Lead. Team staffing accepts only roles with `"agent": "worker"`.
- Instructions guide agent judgment; tool scopes and approvals are enforced by product code, not by prompt prohibitions.

| Asset | Purpose |
| --- | --- |
| `roles/lead` | Research Lead: goal alignment, planning, initial research approval request; receives `check-research-environment` |
| `roles/researcher` | Worker researcher; receives `record-research-node` |
| `skills/record-research-node` | Procedure for recording Research Nodes and links |
| `skills/check-research-environment` | Read-only environment check before initial approval and writing results into the environment spec |
| `templates/basic-research` | Default research flow: Research Problem → Hypothesis/Idea → Verification Method → Experiment/Verification → Result |

## Language and Authoring

- Write agent-facing instructions (Role docs, Souls, Skills) in **English** using canonical English terms from [GLOSSARY.md](../GLOSSARY.md) (for example, `the Owner`).
- Agent-facing instructions, memory and inter-agent messages use English. User-facing Organization records are in **Korean**, so every Role doc includes an instruction to communicate with the Owner and produce deliverables in Korean.
- Keep `role.json` `label` and `template.json` `label`/`description` in Korean (shown in the UI), while keeping identifiers (`name`) in English.
- Keep tool facts (behavior, recorded effects, refusal rules, input constraints) exclusively in `packages/contracts/src/tools.ts`. Role docs cover phase workflows, tool ordering, and output quality criteria (referencing tools by name only); Skills cover multi-tool procedures; Souls cover disposition only.
