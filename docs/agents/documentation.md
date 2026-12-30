# Documentation

Where to write something down, and how to write it.

## Where it goes

```text
What do you have to write down?
├─ how a piece of code works, or a setting ──> the code or config itself
├─ a plan or unfinished work ────────────────> an issue
├─ what one change did ──────────────────────> its commit and pull request
└─ anything else ────────────────────────────> the document below that owns it
```

Each line names a document, its reader, and what it owns.

```text
│ README.md                          product users: what the product does today, how to install and use it
│ CLAUDE.md                          Claude Code: the import of AGENTS.md, nothing else
│ AGENTS.md                          agents, every session: what every task needs, and when to read the rest
│ CONTRIBUTING.md                    outside contributors: from reporting a problem to a merged pull request
│ docs/agents/*.md                   agents and maintainers, for one kind of task: one procedure or rule set per file
│ docs/code-map/                     maintainers: task and symptom entrypoints and tests
│ docs/providers.md                  operators: Provider setup, isolation and live checks
│ docs/operations.md                 operators: shutdown, recovery and limits
│ harness/README.md                  harness authors: library and instruction conventions
│ docs/architecture/architecture.md  anyone learning the system: its modules and which ones connect
│ docs/architecture/<module>.md      the same readers: one module, as seen from outside it
│ docs/adr/                          anyone reopening a decision: what was decided and why
▼ GLOSSARY.md                        the same readers: each term of one context, its meaning, and the synonyms to avoid
```

Keep navigation acyclic. Link from a workflow to its guides and from a guide to a more specific reference. Treat a pair of translations as one document. Preserve historical ADR cross-references. When the fact belongs to a higher line, leave it out. If the reader could miss it, link it from the document that sends them here. A name in backticks is not a link.

When no document owns a topic, add `docs/<topic>.md` and link it from the document that should send readers there. When a topic is gone, delete its document and the links to it.

## How to write it

- **One topic per document.** Move anything else to the document that owns it.
- **Once.** State each fact only in its owner. A higher document that needs it links to it.
- **Integrate, don't append.** Rewrite the part that is now wrong.
- **Principles, not examples.** State the rule and the action it requires.
- **In English (keep Korean README and contribution translations aligned, and preserve existing ADR languages), for a reader who has only this repository and no earlier context.** Include what they need to act correctly. Cut a sentence when they would do the same without it.
- **As a script when a machine can do it.** Put repeatable steps and checkable rules in `scripts/`. The owner document states the purpose or the rule in one line, with the command.
- **As an ASCII graph** for structure, order, and flow, in a `text` code block, instead of prose.

## Rules for one document

**AGENTS.md**: write it with `mattpocock-skills:/writing-for-agents`. Every line costs context on every task. Add a rule only when agents have made the same mistake twice. Before editing, read the guides from [Anthropic](https://code.claude.com/docs/en/memory) and [OpenAI](https://learn.chatgpt.com/docs/agent-configuration/agents-md).

**docs/agents/**: write these with `mattpocock-skills:/writing-for-agents`. `docs/agents/CODING_STANDARDS.md` holds only principles that code design, lint, and typecheck cannot enforce. A specific banned pattern goes to the linter.

**docs/architecture/architecture.md**: one table row per module, `| [Module](module.md) | What it is responsible for, in one sentence |`, and one ASCII graph with an unlabelled arrow from sender to receiver. The sender's document says what it sends:

```markdown
# Module

## Features

- What the module can do.

## Relationships

- **Receiving module**: what this module sends to it.
```

**docs/adr/, GLOSSARY.md**: use `mattpocock-skills:/domain-modeling`, which owns their formats and the conditions for adding an entry.

## Done

Update code-map entries for changed locations. `pnpm check:docs` passes, and a search of the documents for each name or behavior you changed finds no statement that is now wrong. ADRs are history and keep their original text.
