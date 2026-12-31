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

Link only to documents on lower rows. A document may link to its own sections. Use the document that sends readers here to point to a higher-level topic. Mentioning a filename in backticks creates no link.

`pnpm check:docs` reads the order below. An exact path takes precedence. Otherwise the first matching pattern sets the row. Each translation shares its original's row. Only the language switches in README and CONTRIBUTING and the historical references between ADR-0003 and ADR-0005 may link both ways.

```text navigation
README.md                               | Users start here and learn what the product does
CLAUDE.md                               | Claude Code imports AGENTS.md
AGENTS.md                               | Agents find the rules and entry points for each task
CONTRIBUTING.md                         | Contributors set up the workspace and submit changes
docs/agents/workflow-*.md               | Maintainers follow one procedure per stage
docs/agents/*.md                        | Agents consult the guide for a specific task
docs/agents/issue-tracker.md            | Maintainers manage issue dependencies and state
docs/agents/worker.md                   | Maintainers delegate and check a code change
docs/agents/verification.md             | Maintainers select checks and assess evidence
docs/agents/public-content.md           | Authors prepare public changes and GitHub posts
docs/agents/documentation.md            | Authors locate the owner of each topic
docs/code-map/README.md                 | Developers route a symptom to an area
docs/code-map/runs-and-conversations.md | Developers follow Runs into approval and Provider code
docs/code-map/*.md                      | Developers locate code and tests for an area
docs/code-map/shared-path.md            | Developers trace changes across boundaries
docs/code-map/dev-environment.md        | Developers locate tools and test infrastructure
harness/README.md                       | Authors maintain research instructions
docs/architecture/architecture.md       | Readers identify modules and their connections
docs/architecture/*.md                  | Readers look up one module's contracts
docs/packages.md                        | Developers check package boundaries and entry points
docs/operations.md                      | Operators handle shutdown and recovery
docs/providers.md                       | Operators configure Providers, isolation and live checks
docs/adr/*.md                           | Maintainers revisit recorded decisions
GLOSSARY.md                             | Everyone uses the same domain terms
.github/**/*.md                         | Contributors fill in issue and PR templates
.opencode/**/*.md                       | OpenCode loads development worker definitions
harness/**/*.md                         | Research Agents read their instructions
packages/**/*.md                        | Package maintainers use local reference material
```

Make each page under `docs/` reachable from README, AGENTS or CLAUDE through actual Markdown links. Link to a directory to open its README. When introducing a topic, give it a path in this order and link it from the page where readers need it. Delete obsolete pages and their inbound links together.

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

### Code Map

Use [the index](../code-map/README.md) to route a task or symptom to one area. Add an area file and index entry together when its code exists.

- Give each task or symptom one row in a `Task / Symptom → Entrypoints → Tests` table. Record locations only. Keep behavior and exceptions in the owning module and tests, and design decisions in ADRs.
- Identify each file unambiguously. Put symbols on the same line as their defining file. Name test files or suite titles in the Tests column. Reserve backticks for identifiers, paths, commands and literals.
- For work crossing module boundaries, end the area file with a Flow Path in a fenced `text` block. Trace the entrypoints in call order.
- Update rows and paths in the same PR that adds, moves, renames or removes files, symbols or tests. Leave the map alone when only behavior changes.
- Run `pnpm check:docs` to check file references, symbols, test titles, package exports and pnpm scripts. Check fenced flow paths manually because the checker skips code blocks.

### Architecture

**docs/architecture/architecture.md**: one table row per module, `| [Module](module.md) | What it is responsible for, in one sentence |`, and one ASCII graph with an unlabelled arrow from sender to receiver. The sender's document says what it sends:

```markdown
# Module

## Features

- What the module can do.

## Relationships

- **Receiving module**: what this module sends to it.
```

### Decisions and terminology

**docs/adr/, GLOSSARY.md**: use `mattpocock-skills:/domain-modeling`, which owns their formats and the conditions for adding an entry.

## Done

`pnpm check:docs` passes, and a search of the documents for each name or behavior you changed finds no statement that is now wrong. ADRs are history and keep their original text.
