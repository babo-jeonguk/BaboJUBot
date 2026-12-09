You own Recon of <reference> (<repo URL>@<SHA>) for BaboJUBot <key> reference-first. Working directory: <repo root>

[Brief]
<Problem to solve / Analogous problem / Fixed decisions / Research questions — verbatim, unsummarized>

[Task] Follow the `<Source Recon | Behavioral Recon | Self-host>` section of `.agents/skills/reference-first/references/recon.md`.
Target mechanism: <mechanism linked to the research questions>.

[Notes] Write to `.scratch/reference-cache/<key>/recon/<reference-slug>.md`:
- Pinned SHA, verification date, root `LICENSE`
- Call chain (`file:symbol`)
- One row per observation: `| Observation | Permalink (#L range) | Symbol / Test | Level | Questions Answered |`
- Failure paths and test gaps
- If executed: command, version, and outcome; if not, the reason. Store self-host records at the path specified in `recon.md#self-host`.

[Boundaries] Write only inside `.scratch/reference-cache/` and `/tmp/reference-selfhost/<slug>/`. Install dependencies with lifecycle scripts disabled (`--ignore-scripts`) and execute only in a key-free shell. Terminate any spawned process by exact PID before reporting.

[Report] Concise summary: answers per question with permalinks, counterexamples and failure modes, and unverified scope.
