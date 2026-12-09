You own the <perspective> perspective for BaboJUBot <key> reference-first Discovery. Working directory: <repo root>

[Brief]
<Problem to solve / Analogous problem / Fixed decisions / Research questions — verbatim, unsummarized>

[Known Candidates — do not re-investigate]
<Candidate names from prior research and other perspectives>

[Tasks]
1. Find projects, libraries, services, specifications, and papers addressing the analogous problem from the <perspective> perspective until saturation rather than stopping at a fixed count. Widen search channels each round: awesome lists, GitHub topics, symbol/error-message code search, alternatives & comparison posts, dependency graphs & downstream users, paper related work & citations, issues/discussions/PRs, and package registries.
2. Stop once the final round's new candidates add no new pattern, variant, or failure mode to any question.
3. For high-relevance candidates, record pinned-SHA permalinks (`blob/<40-char SHA>/<path>#L..`). Resolve HEAD SHA via `gh api repos/<o>/<r>/commits/HEAD --jq .sha` and inspect files via raw `gh api`.
4. Record one execution path per candidate (actual execution happens later in Recon):
   - Public: login-free live demo, playground, or service URL showing the mechanism/interaction plus exact navigation steps (e.g., `Task list → Running task → Cancel`). Open the URL to confirm no login wall.
   - Self-host: repo URL, lightest runnable path (example/dev server), required external APIs, and whether its provider base URL can point to an OpenAI-compatible endpoint.
   - None: requires login/account/paid plan or is documentation-only; state why.
   Screenshots and videos on help or marketing pages count as **Documented** evidence with execution path `None`.

[Notes] Write progressively to `.scratch/reference-cache/<key>/notes/<perspective-slug>.md`:
| Candidate | Official URL | Category | Verified Date | Evidence Level | Maintenance & License | Questions Answered | Patterns / Counterexamples | Key Locations | Execution Path |
Evidence levels: `Executed` / `Source-verified` / `Documented` / `Search-result only` / `Inaccessible`. Attach a primary source to every claim. Never write "not supported" for an unfound feature. Append per-round search channels and new candidates at the end.

[Boundaries] Write only inside `.scratch/reference-cache/`. Never access paths requiring login, paid APIs, or credentials; never install packages or execute external code.

[Report] Concise summary: candidate count, top 3–5 patterns with permalinks, 2–3 deep-dive recommendations with rationale, saturation evidence, candidates with execution paths (public URL + steps or self-host method), and inaccessible sources.
