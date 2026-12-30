# Code Worker

How to delegate product-code edits during implementation and review fixes. A **code worker** is a development tool—distinct from a product Worker.

## 1. Roles

| Mode | When to use | Parent provides |
| --- | --- | --- |
| Implementation worker | Product code for a slice whose test the parent has committed | Requirements, observable completion behavior, allowed file scope, tests & check commands |
| Review-fix worker | Product code for a verified review finding | Finding verdict, confirmed root cause, fix direction, regression test |

- **Parent owns:** design, root-cause analysis, reproduction, tests, docs, dependencies, check configs, dev scripts (`scripts/`), acceptance, commits, push/PR, and spawning agents. Always commit tests before launching a worker.
- **Worker owns:** editing only product files allowed by the brief, running the brief's package-level test/typecheck/lint commands until green, and passing `pnpm verify:changed --base <test-commit>` right before reporting.
- **Worker stops and reports** when a test appears wrong, a fix requires changes outside the brief or design decisions, or a required command is denied.

Test/config write denials and allowed shell commands are enforced by `.opencode/agents/dev-worker.md` (backed by `.agents/scripts/protected-files.ts`) and re-verified by the post-run check in §6.

## 2. Models for the standalone script

Only when the maintainer requests the standalone runner, select models in `primary` → `fallback` order from [worker-models.json](../../.agents/worker-models.json) (keep model IDs in that JSON only; omit them from docs and briefs). Reserve the final free tier strictly as a last resort.

## 3. Brief

Include:

- Issue/PR and round number, test-commit base SHA, role (`implementation` / `review-fix`), and finding ID/axis for review fixes.
- Observable completion behavior, exact test/typecheck (`pnpm --filter <pkg> run typecheck:src`)/lint (`pnpm exec eslint <files>`) commands, and the pre-report `pnpm verify:changed --base <test-commit>` command.
- Allowed file patterns/symbols and structural constraints.
- Confirmed root cause with `file:line`, target structural change, and obsolete guards to remove.
- Report format: changed files, commands and results, failures/unverified items.
- Stop conditions: test defect, design conflict, out-of-brief edit, disallowed command, unclear root cause.

## 4. Execution

Both execution paths run under the `dev-worker` agent (`.opencode/agents/dev-worker.md`), which enforces shell allowlists, step limits, and subagent denials. Run at most one editing agent per directory at a time, and keep Git operations out of that directory while a worker is active.

- **Script:** Launch `.agents/scripts/run-worker.ts` in the background from the checkout root (under Claude Code use `run_in_background` with `timeout: 7200000` and wait for completion notification; under Codex launch in the background and wait). The script applies `.agents/opencode-worker.json` as a baseline guardrail and pipes the brief via `stdin` (avoiding Windows `.cmd` newline truncation):

  ```bash
  node .agents/scripts/run-worker.ts --model <provider/model> --title "pr-<N> <cause>" \
    --out <output>.jsonl (--brief <brief-file> | --message "<message>") [--session <sessionID>] [--limit <minutes>]
  ```

  Store output JSONL, stderr (`.err`), and brief files in a Git-ignored local folder separate from product runtime data.

- **Paseo:** Materialize the `worker-deepseek` profile into `create_agent` as specified in `AGENTS.md`.

## 5. Exit Codes and Retries

| Exit code | Meaning | Next action |
| --- | --- | --- |
| `0` | Completed without `error` events | Review final report and diff (§6) |
| `2` | Provider `error` event (rate limit, quota, 429) | Advance to the next model for this round; resume with `--session <id> --message "Continue the brief from where you stopped."` if a session exists, otherwise resend the same brief |
| `3` | No session started within `--start-check` (3m) even after one retry | Stop launching workers; parent implements directly |
| `4` | Non-provider failure: OpenCode failure without `error` event, refused launch (missing supervisor), brief delivery failure (`could not send the brief: <code>`—not a model error, so keep the model), `--limit` timeout (default 110m across retries), unconfirmed process-tree stop, or incomplete stdout summary (`128 + signal` if runner was signaled) | Inspect `.err` and `git diff`; if tree stop was unconfirmed, clean up remaining processes first |

If every model hits quota, the parent implements directly and records the reason in the report.

## 6. Review and Acceptance

- Review the runner summary (`status`, `session`, `written`, `denied`, `errors`, final report; under Paseo, the final report) for check results and unverified items.
- Before committing, run `.agents/scripts/check-worker-change.ts` (repeatable `--allow`, `--reported`, `--test`) to verify `HEAD == base`, edits stay within allowed paths and match the worker's report, protected files remain untouched, and the slice's core tests plus `pnpm verify:changed --base <test-commit>` pass:

  ```bash
  node .agents/scripts/check-worker-change.ts --base <test-commit> --allow '<file-pattern>' \
    --reported <worker-reported-file> --test '<core-test-cmd>' --test 'pnpm verify:changed --base <test-commit>'
  ```

- Inspect `git diff` to confirm the root cause is eliminated and structural constraints hold; run any additional checks per [When to Run](verification.md#when-to-run).
- On rejection, send concrete feedback to the same session (`--session` or same Paseo agent ID). After two rejections, the parent implements directly.

## 7. Data Protection

- Briefs and diffs are sent to the worker model provider; exclude `.env*`, credentials, and real research data.
- DeepSeek requires the OpenCode Go workspace region to be set to `Global`.
