# Triage

Evaluate an incoming issue with `mattpocock-skills:/triage`. Merge a rejection record through a pull request that says `Refs`, not `Closes`, before you link it. Who opened the issue, checked as in `docs/agents/issue-tracker.md`, decides what you post:

- **A maintainer:** post what the skill says.
- **An outside contributor:** apply the label, and save the skill's brief or notes in `$SCRATCH/triage/<issue number>.md`. In their place post only the matching comment, below the skill's AI disclaimer. Fill it in with plain words, for a reader who does not know this workflow.

```text
ready-for-agent, ready-for-human
  @<author> Thank you for opening this! We accept it and plan to <what will change>. <What is left out and why, when anything is.>

needs-info
  @<author> Thank you for opening this! To continue, we need your answer to:
  - <question>

wontfix, already implemented
  @<author> Thank you for opening this! The project already does this: <where it is and how to use it>. If your case is different, reply here.

wontfix, rejected
  @<author> Thank you for opening this! We decided not to do this because <reason>. <Link to the rejection record, when the skill writes one.> If your case is different, reply here.
```
