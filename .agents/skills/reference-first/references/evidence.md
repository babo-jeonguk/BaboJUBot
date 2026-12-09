# Evidence Rules

Link every claim to its primary source via an Evidence ID (`E01`, `E02`, …). When reusing prior notes from `.scratch/research/`, copy the needed primary-source URLs and summarize the reused observations directly into the self-contained issue receipt rather than linking local-only files.

| Level | Meaning |
| --- | --- |
| Executed | Behavior directly executed or interacted with during this investigation; record target, version, and outcome summary |
| Source-verified | Fact read directly from a pinned-SHA file, symbol, and line range—proves what the code says |
| Documented | Statement from official docs, README, spec, paper, or issue |
| Inferred | Conclusion derived from the above; cite source `E` IDs |
| Unverified | Inaccessible, execution failed, or out of scope; state the reason |

- Cite GitHub source as `https://github.com/<owner>/<repo>/blob/<40-char SHA>/<path>#L<a>-L<b>` with symbol or test name. Never cite branch-name URLs.
- Because the issue receipt is posted publicly on GitHub, never reference `.scratch/` paths, probes, logs, or note files inside it; summarize decision-relevant details and primary-source URLs directly in the receipt.
- Distinguish **Source-verified** from **Executed** (likewise distinguish reading a test from running it).
- Record an unfound feature as *"Not observed within inspected scope (`<paths/docs>`)"*. Claim *"Not supported"* only with positive evidence of absence (explicit documentation or a rejecting branch).
- When reusing prior pinned-SHA evidence, compare blob SHAs per file across refs (the GitHub compare API truncates at 300 files). Record `Unchanged` / `Changed: <summary>` / `Unverified`, and re-read at the new SHA if a change touches a decision:

  ```bash
  gh api 'repos/<owner>/<repo>/contents/<path>?ref=<sha>' --jq .sha
  ```

- Worker reports provide candidate leads and locations only. The main agent must reopen primary sources for every piece of evidence used in the decision table and record matches or corrections in `.scratch/reference-cache/<key>/main-verification.md`.
- Whenever recommending code reuse, verify the pinned SHA's `LICENSE`, file headers, `NOTICE`, and transitive dependencies; otherwise state explicitly that it is design reference only.
