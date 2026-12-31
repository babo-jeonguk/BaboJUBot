# Agent Workflow: Review

Find what is wrong with a committed change, and decide what to do about every finding. When asked only to review, report the findings with their verdicts to whoever asked, and stop.

```text
            comments on an open pull request
                            │
                            ▼
start ──> review ──> verdicts ──┬─ nothing to fix ──> pull request
            ▲                   └─ to fix ──> design ──> implementation ──┐
            └─────────────────────────────────────────────────────────────┘
```

## 1. Review

Request the review through `babojubus:/babojubus` with the profile `code-reviewer`, one task for each axis of `mattpocock-skills:/code-review`. Continue from `$SCRATCH/review/<branch>.md` when it exists. Send that skill, `docs/agents/CODING_STANDARDS.md`, and:

- **The diff** to the head commit, from the base commit in the first round and from the last reviewed commit after that. Start from the base commit again when a fix changed an interface or behavior that other modules use.
- **The spec:** the issue, or the request when there is no issue, with any brief in `$SCRATCH/triage/` and any design in `$SCRATCH/design/`.
- **Earlier verdicts**, from the second round on. A settled finding returns only with new evidence.

**Done when:** both axes have reported on the current head commit.

## 2. Verdicts

Check each finding against the current code, then give it one verdict with its evidence. The reviewer's severity and suggested patch are only input.

| Verdict            | When                                                                                                                                                                                   | Evidence                                                                  | Next                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Fix                | The change misses a requirement, breaks a coding standard, causes or widens a defect, or leaves a security or data-loss risk in code it touches; or a judgement call is worth its cost | The failure reproduced, or the requirement, standard, or benefit at stake | Design, then implementation                                  |
| Refuted            | The finding is wrong, or a judgement call is not worth its cost                                                                                                                        | The code, contract, or run that disproves it, or that cost                | Nothing                                                      |
| Intended           | A requirement or recorded decision calls for it                                                                                                                                        | That requirement or decision                                              | Nothing                                                      |
| Follow-up          | The problem is real but older than the change, and Fix does not apply                                                                                                                  | The same problem at the base commit                                       | Create an issue                                              |
| Maintainer decides | The answer is a product decision, or requirements conflict                                                                                                                             | The question no requirement answers, or the requirements that conflict    | Ask the maintainer, with the options and what each one costs |

Record the round, the base and reviewed commits, and every verdict with its evidence in `$SCRATCH/review/<branch>.md`. Answer a finding made on a pull request there as well: a fix once it is reviewed and pushed, any other verdict at once.

**Done when:** every finding has a verdict and its evidence.

## 3. Next round

Carry out what each verdict calls for, taking the fixes together. Only a fix that depends on an open decision waits for it. Then review again.

**Done when:** a round leaves nothing to fix and no decision open.
