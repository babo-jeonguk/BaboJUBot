# Recon

How to investigate a single deep-dive target. Follow only the sections matching the strategy chosen in Brief. Write working notes to `.scratch/reference-cache/<key>/recon/<reference>.md`, and promote only decision-relevant observations to the references doc's Evidence table.

## Source Recon

Record the pinned SHA, verification date, and root `LICENSE`. Fetch raw files when inspecting only a few files; clone and checkout when tracing call chains:

```bash
git clone --filter=blob:none https://github.com/<owner>/<repo> .scratch/reference-cache/src/<owner>-<repo>@<sha7>
git -C .scratch/reference-cache/src/<owner>-<repo>@<sha7> checkout <sha>
```

Trace a single mechanism in order:

1. **Entrypoints:** public APIs, routes, CLI commands, event handlers.
2. **Call chain:** trace where state mutates as a `file:symbol` chain, actively looking for write paths that bypass guards or tables.
3. **Contracts:** types, schemas, protocols, DB definitions—distinguishing enforced invariants from comment-only promises.
4. **Tests:** what is asserted and which cases are missing.
5. **Failure paths:** exceptions, timeouts, retries, cancellation, partial failures, restart recovery.
6. **Rationale:** `git log`/blame on core files and linked issues/PRs.

For isolation or permission targets, write concrete adversarial scenarios (e.g., *"An Agent in Org A submits a result using a Task ID from Org B"*, *"Connect without an Organization ID"*) and trace where the code rejects them. Cite the rejecting branch lines as evidence; if no rejection exists in the inspected code, mark **Unverified**.

## Behavioral Recon

Use when a decision-relevant claim can be executed cheaply without credentials. For flows requiring a model API, run against the mock provider in [Self-host](#self-host) without keys.

- Install dependencies with lifecycle scripts disabled (`npm install --ignore-scripts`, `pnpm install --ignore-scripts`). Run in a clean, key-free shell: `env -i HOME="$HOME" PATH="$PATH" <command>`.
- Place probes under `.scratch/reference-cache/<key>/probes/` and pass the checkout path as an argument.
- Run both positive cases and negative controls that must be rejected.
- Record command, version, and output in `probes/run-log.txt`. If installation or execution fails, mark the behavior **Unverified**—never cite a broken setup as proof that the feature does not work.

## Surface Capture — UI Issue

Capture **live screens only**—rendered in a browser opened by the agent and operated until the target interaction is visibly on screen: login-free live services, official demos/playgrounds/design-system examples, or locally run OSS via [Self-host](#self-host). Choose viewport widths and states matching the acceptance criteria.

- If the interaction is not visible on initial load, perform the required steps (open panel, select text, scroll) before capturing.
- Save images under `.scratch/reference-cache/<key>/captures/` and log URL, timestamp, viewport width, state, and interaction steps in `captures.md`.
- The main agent must open every capture to confirm the interaction is clearly visible. If an image shows only a landing page, cookie banner, blank screen, spinner, block page, or error, fix the interaction and re-capture or drop it from evidence.
- Skip services behind login or account-creation walls. Find the same interaction in a public demo or via [Self-host](#self-host); otherwise mark that state **Unverified**.
- Images and demo videos on help or marketing pages count as **Documented** evidence only (secondary proof a pattern exists); layout and visual decisions require live-screen observation.
- Keep third-party screenshots out of Git, issues, and PRs—record service names and written observations only.

## Self-host

When an OSS target lacks a public live screen, or when a decision-critical state cannot be triggered on a public demo (model-API flows, provider errors, timeouts, empty/slow responses, tool calls), run it locally. Behavioral Recon and Surface Capture treat the local URL like a public demo.

1. **Checkout:** Clone the pinned SHA into an empty directory outside this repo at `/tmp/reference-selfhost/<slug>/` so root `pnpm-workspace.yaml` never treats it as a workspace package. Prefer the lightest runnable target (single example or dev server).
2. **Memory cap:** Check free RAM with `free -g` and run install/execution under a memory limit—`systemd-run --user --scope -p MemoryMax=2G <cmd>` or `docker --memory 2g`. If available memory is below the cap, skip and mark **Unverified**. Apply the same install/shell hygiene as [Behavioral Recon](#behavioral-recon) (`--ignore-scripts`, key-free shell).
3. **Model API:** Attach [scripts/mock-llm.ts](../scripts/mock-llm.ts) instead of real keys. It emulates OpenAI-compatible `/v1/chat/completions` and `/v1/models`, selecting normal replies, error statuses, delays, empty/stalled responses, or tool calls from rules matching the last user message (run with `--help` for rule format). Set the app's provider base URL to `http://127.0.0.1:<port>/v1` and API key to `sk-dummy`. If the provider URL is hardcoded, patch only that line and document the patch.
   - Run once without rules using `--log` to inspect the exact request shape; if the app expects tool calls, write `message.tool_calls` rules matching its schema.
   - Rule `match` patterns are case-insensitive regexes—anchor prefixes like `^fail` (`hang` also matches `"change"`).
   - Skip targets that reject custom OpenAI-compatible base URLs or require external paid/OAuth/billing/email services, and mark **Unverified**.
4. **Record:** Log `repo@SHA`, any patch, launch command, and mock rules file in `.scratch/reference-cache/<key>/selfhost/<slug>.md`, and cite both `repo@SHA` and the mock in the evidence source. Mock runs verify how the product handles responses and errors; real model output quality remains **Unverified**.
5. **Cleanup:** Record spawned PIDs at launch and terminate by exact PID when done. Avoid `pkill -f <pattern>`, which can match and kill your own shell.
