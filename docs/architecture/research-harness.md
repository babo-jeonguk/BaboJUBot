# Research Harness

## Features

Defines the default research flow and the Role, Soul and Skill library. Agents decide how to revise hypotheses, evaluate evidence and propose results.

## Relationships

- **Control Plane** receives templates and instruction snapshots.
- **Agent Runtime** receives an assembled instruction bundle for each Run.

### Research Harness to Control Plane and Agent Runtime

- The library stores Roles, Souls, Skills, `Research Flow Template`s, and research philosophy under `AGENTS.md`, `SOUL.md`, and `SKILL.md` conventions, independent of any Provider.
- Submitting `Initial Research Approval` freezes a snapshot of the proposed team's Role, Soul, Skill, and flow template; approval copies from that snapshot. Resubmission after rejection or revision request creates a new request referencing the prior one, preserving prior proposals and decisions.
- Lead Role and Soul are copied from the library on Organization creation. On Initial Research Approval, the flow template becomes an Organization copy and team Role, Soul, and Skill become independent per-agent copies; later Workers also receive independent copies from the library.
- Editing one Agent's copy never mutates other Agents of the same Role or the library. Both Lead and Owner can refine copies; each save records an immutable revision (number, editor, timestamp, full body). Instruction bundle versions hash copy contents rather than revision numbers. The Owner maintains the shared library.
- Flow templates declare valid node kinds and link kinds. Control Plane enforces structural validity; Agents own research judgment.

## Per-Agent Harness Copy Editing

- Edited under Agent Detail › Role/Soul/Skill tabs using a manual-activation tablist (only selected tab in Tab order; `←`/`→` wrapping and `Home`/`End` move focus; `Enter`/`Space` activates, triggering unsaved-change confirmation only on activation; `aria-controls` / `aria-labelledby` wired).
- Saving submits full body plus starting revision number under the Organization row lock, atomically writing the updated copy, an immutable revision (number, editor, server timestamp, full body), an Event, and a Lead edit Wake. Saving identical content still records a revision.
- Concurrent edits fail with `revision_conflict` while preserving editor text; closed Organizations are rejected; cross-org Agent/copy/revision paths return `404`.
- Skill saves validate `SKILL.md` frontmatter (`name` matching directory name, plus `description`). Initial copied content is revision 1 (editor `복사로 생김`); source metadata never changes on edit; peer Agents of the same Role and the harness library stay untouched.
- In-flight Runs finish with their original instructions; the next Run computes its instruction bundle version from copy contents and starts a fresh session only if contents differ from the session's bundle version (re-saving identical text or reverting before running preserves session continuity). Revision history is read-only (no revert, diff, or Agent copy-edit tool). Navigating away or refreshing with unsaved edits prompts before discarding.
