# Agent Workflow: Design

Decide what to build and how, on evidence, before writing product code.

```text
requirements ──> questions ──┬─ an outside source can answer ─> research ───┐
     ▲                       ├─ only running it can answer ───> experiment ─┼──> design ──> design file
     │                       └─ a product decision ───────────> maintainer ─┤
     └───────────────── an answer changes the requirements ─────────────────┘
```

## 1. Requirements

Read the issue with its comments, parent, and blocking issues, or the request when there is no issue. For review findings, read the findings to fix with their evidence in `$SCRATCH/review/<branch>.md`. For a failed CI check, start from the cause in its log. List what the change must do and every question the design depends on.

**Done when:** each requirement can be checked or waits on a listed question.

## 2. Evidence

- **Research** what a source outside this repository can answer. Call Paseo `create_agent` with the profile `research-codex-main`, or `research-codex-sub` when main has no quota left, as the agent that `mattpocock-skills:/research` asks for. Save the findings in `$SCRATCH/research/`.
- **Experiment** when only running something can answer. Write down which result would decide the question, then call Paseo `create_agent` with the profile `experiment-deepseek` to write and run the smallest throwaway code that can produce it. Follow `mattpocock-skills:/diagnosing-bugs` to find the cause of a bug and `mattpocock-skills:/prototype` for logic and UI. Save the code and its output in `$SCRATCH/experiment/`, the only place the worker may write.
- **Ask the maintainer** for product decisions, with the options and what each one costs. Continue with the questions that do not depend on the answer.

Check every finding the design relies on yourself, at its primary source or in the experiment's output. When an answer changes the requirements, revise them. When it defeats the purpose of the request, report the evidence to the maintainer and stop.

**Done when:** every question has an answer with its source or result.

## 3. Design

Request the design through `babojubus:/babojubus` with the profile `architecture-designer`. Send the requirements, the evidence, the affected code, `mattpocock-skills:/codebase-design`, and `docs/agents/CODING_STANDARDS.md`. The design uses the vocabulary of that skill and settles:

- the modules and interfaces that change
- the seams where tests go
- how each requirement will be verified
- what stays out of scope

Check the answer against the requirements, the evidence, and `docs/agents/CODING_STANDARDS.md`, and send back what fails. Record the design, its reasons, and the evidence in full in `$SCRATCH/design/<issue number>-<topic>.md`, without the number when there is no issue. Update the change's existing design instead of adding another. Record a decision that meets the conditions of `mattpocock-skills:/domain-modeling` as an ADR. On a maintainer's issue, comment what was decided and why in a few sentences. Wait for the maintainer's approval when reverting the change after the merge would not undo its effects.

**Done when:** an agent that has only the repository, the issue or request, and any design could implement it without asking.
