# Architecture

One self-hosting Owner directs independent Organizations. Each Research Goal gets one Organization. The Control Plane enforces approval and isolation across every entrypoint. See the [glossary](../../GLOSSARY.md) and [technology choices](../adr/0004-paperclip-aligned-stack.md).

| Module | Responsibility |
| --- | --- |
| [Surface](surface.md) | Presents research activity and collects Owner decisions and messages. |
| [Control Plane](control-plane.md) | Owns the Research Record, validates commands and admits Runs. |
| [Agent Runtime](agent-runtime.md) | Adapts external Providers to the Run contract. |
| [Memory Port](memory.md) | Retrieves scoped entries from the Research Record. |
| [Research Harness](research-harness.md) | Supplies the instructions and research methodology for each Agent. |

```text
Surface <──> Control Plane <──> Agent Runtime
                    ^  |             ^
                    |  v             |
                    |  Memory Port   |
Research Harness ───┴────────────────┘
```

## Package Layout

| Location | Contents | Module |
| --- | --- | --- |
| `apps/server` | HTTP and WebSocket API, Run admission/dispatch. One server process owns Run dispatch. | Control Plane, Agent Runtime |
| `apps/web` | Web dashboard. Renders long Agent/Owner prose as GFM via `react-markdown`, `remark-gfm`, and `remark-breaks` (MIT); never renders raw HTML. | Surface |
| `packages/core` | Lifecycle, `Approval Policy`, and organization-boundary domain rules. Zero web-framework or DB dependencies. | Control Plane |
| `packages/contracts` | Per-seam Zod schemas (Control Commands, Owner Messages, Events, Runs, Organization tools), pure shared web/server decision helpers (e.g., `ownerActions` aligning composer buttons with server rejections), intent-explicit error-discard helpers (`failure.ts`), and the one entry every product diagnostic line goes through (`diagnostic.ts`), shared across all packages. | All seams |
| `packages/db` | Drizzle schema and migrations. | Control Plane |
| `packages/runtime` | Provider adapters (starting with fake), job runner adapters, channel adapters, Run transcript/state persistence, and `Server Restart` recovery. | Agent Runtime, Surface |
| `packages/files` | Safe file/folder access for untrusted mutable locations: `openRegularFile` (rejects symlinks/FIFOs/swaps, classifies open errors), `inFolder` (step-by-step verified traversal in-server; directory handles on Linux), `enterFolder` (pins working directory in a separate process), `sameEntry` (file identity check), `publishFile` (atomic temp-file write + rename with failure cleanup), `removeConfirmed` (rename to private name, verify identity, restore on mismatch), and `pipeWriters` (whether any process holds the writing end of a named pipe; `openPipeReader` with `openedPipeWriters` still tells after the pipe is removed; `openPipeWriter` holds that end). Used by workspace identity markers, Artifact reads, runtime login files, per-organization product folders, Antigravity config cleanup, and looking at whether anything holds the data folder of embedded Postgres. | Foundation (all modules) |
| `packages/process` | Process spawn and teardown foundation: `launchTree` and `runTree` (paired spawn + tree `stop()`), `runCommand` and `readCommand` (bounded short commands: exit only, or an output that is an answer only once it closed), cross-OS per-run `Supervisor` (Rust, `packages/process/supervisor`), restart-recovery cleanup via Supervisor, `Clock`, and shared test-cleanup helpers. | Foundation (all modules) |
| `harness/` | Role, Soul, Skill, `Research Flow Template`, and research philosophy assets. | Research Harness |

The Memory Port consists of a `core` interface and a minimal `db` implementation.

### Package Boundaries and Entry Points

- **Exported entry points only (`product/package-entry-only`):** Cross-package imports must use the package name and an entry point declared in `package.json` `exports`. Relative paths into another package (including its entry file) and unexported subpaths are blocked across product code, dev scripts, tests, and configs. Self-imports by package name also resolve exclusively through `exports` (matching Node.js self-reference). Ownership-grouping rules (such as group teardown) evaluate the resolved target file rather than path spelling. When a needed symbol is missing from an entry point, add a meaningful export (or a test-only export).
- **Layer import scoping (`product/package-import-scope`):** Restricts which entry points each layer may import, evaluated by resolved target file. A package's own product code importing its entry file by package name or relative path follows the same allowlist, while relative imports of internal modules re-exported by the entry point remain allowed.
- **Lightweight failure entry point:** `@babojubot/contracts/failure` exports only failure-classification helpers so lightweight spawned test scripts avoid loading Zod schemas.
- **Diagnostic entry point:** `@babojubot/contracts/diagnostic` writes one line per diagnostic, `[group.event] fixed text {fields} (cause code)`. A cause that combines several failures gives their codes joined as `A+B`. It depends only on `failure.ts`, so helper processes can load it too.
- **DB entry points:** `@babojubot/db` (product code), `/testing` and `/test-cluster` (tests), `/admin` (`withClient`, `agentSessions`, `ephemeralCluster` for incident reproduction and live-model test scripts; for tools that wait on embedded Postgres, its stop/start limits such as `fastStopGraceMs` and `startLimitMs`, and `awaitClusterUse`, which tells whether anything still holds its folder, with `notReleased`, which picks the answers that keep a folder), and `/cluster-use` (`openClusterUse`, the same check for tests that go on looking after the folder is removed). The web E2E tests take only these three functions. Product code may import only `@babojubot/db`.
- **Runtime entry points:** `@babojubot/runtime` (product code), `/testing` and `/runtime-contract` (tests), and `/docker-fixture` (the script that prepares the Docker test image). `@babojubot/db` never imports `@babojubot/runtime`, even in tests.

### Process and Files Dependency Direction

```text
(arrows point from dependent to dependency)

apps/server ──> @babojubot/db ─────────┐
     │                                 v
     ├──> @babojubot/runtime ──> @babojubot/process ──> @babojubot/contracts
     │           │                                             ^
     └───────────┴──> @babojubot/files ────────────────────────┘

@babojubot/db ──> @babojubot/files
```

- `@babojubot/process` depends only on `@babojubot/contracts` and `which`; `runtime`, `db`, `server`, and dev scripts depend on it.
- `@babojubot/files` depends only on `@babojubot/contracts/failure` and `/diagnostic` (so it can run inside separate helper processes) and exposes a single entry point, `@babojubot/files`. Any open of a path modifiable by an untrusted party (such as an isolated Agent) must go through `@babojubot/files`; `product/no-own-untrusted-open` blocks a copy of its no-follow and identity checks outside, not a plain open. Tests use only `@babojubot/process` cleanup helpers.

| `@babojubot/process` Entry Point | Exports | Allowed Consumers |
| --- | --- | --- |
| `@babojubot/process` | `launchTree`, `runTree`, `runForAnswer`, `unconfirmedEnd`, `TreeLaunchRefused`, `prepareSupervisor`, `ensureSupervisor`, `requireSupervisor`, `runCommand`, `readCommand`, `boundChild`, `Clock`, `pauseOn`, `repeatOn`, `realClock` (in product code, chosen only by `apps/server/src/main.ts` and handed on as `clock`) | Product code, dev scripts, tests |
| `/remove-folder` | Folder deletion (retries transient Windows locks only), and which file failures are transient | Product code, dev scripts, tests |
| `/test-cleanup` | Test process and folder cleanup (`folderRemoval`, `awaitedLater`, `endLifeline`, etc.), the wait for a server state through its organization Events (`readOnEvent`), and dev-script waits (`pollFor`, `boundedBy`, `ownedUntil`, `observeWithin`) | Dev scripts, tests |
| `/owned-test` | `ownedTest`: one node:test test as one round of a tiered owner, refused (with the same `suiteRefusal` as Vitest) unless the node runner's suite context covers its tier | node:test tests |
| `/launcher-setup-node` | Per-file Supervisor setup for node:test files (a `before` hook bounded by `suiteSetupMs`) | node:test tests |
| `/test-tiers` | Derived test time limits and the CI step formula (`ciStepMs`, `suiteSetupMs`, tier values), the node runner's suite context variable (`suiteContextVariable`); not the margin | Test configs, suite definitions, the node runner, the CI gate |
| `/test-runner-adapter` | Opening and closing tiered owner rounds (`tieredRounds`, `roundRecord`, `runnerTimeoutRefused`) | Runner adapter modules only (Vitest `testFolders({ tier })`, `ownedTest`, the web Playwright owner fixture) |
| `/lifelines`, `/lifeline-holder` | Seeing and requesting the end of a program that is not your child through a connection it holds until it ends (the watching side, the holding side) | Dev scripts, tests |
| `/testing`, `/test-support`, `/launcher-setup` | Vitest helpers (`testFolders`, `ownedConnect`, etc.), non-Vitest environment/clock helpers (`probeEnvironment`, `fileLinks`, `commandFailure`, `manualClock`, `watchDiagnostics`), test deadline tiers and stage timeout failures (`StageTimeout`, `stagesOf`, `testBudgetOf`), per-test-file Supervisor setup | Tests |
| `/call-arming`, `/fs-swap` | Product-call fault injection and Run attribution: `callArming` (scoped to test cleanup), `callAttribution` (unbounded), `armSwap` (scoped to test cleanup), `swapAfter` | Tests |
| `/swap-race` | Swapping a path at a chosen file operation of a child program: `swapRacePreload` (loaded before the program), `swapRaceRounds` (fails when a planned swap did not happen), `plannedStepsPreload` (runs planned steps before or after one chosen file operation) | Tests |
| `/test-needs` | The closed table of behaviours a test may need, the record a skipped test leaves (`absenceOf`, `skipText`), and the verdict on a reported skip (`skipProblems`) | Runner entries (`needs` of `/testing` and `/owned-test`, the web `requires`), the report checkers, tests |
| `/run-folder` | The test run folder for folders a test keeps on purpose (`acquireRunFolder`, `testRunFolder`, `refuseRealUserInRunFolder`) and the Vitest globalSetup `setup` that creates and removes it | Tests |
| `/separate-cleanup` | A cleanup chain kept apart from the round's other resources (`separateCleanup`) | Test helper files that own one run's resources (test files outside `db` and `process` cannot import them) |
| `/recovery` | Supervisor cleanup of what an ended Run left (`cleanThroughSupervisor`, by the Run's marker and recorded Supervisor), which answers what was confirmed (`ended`, or only `supervisor-gone` on Windows), and this boot's ID | Runtime restart recovery (`providers/recovery.ts`) and tests only |

All other callers terminate spawned process trees solely through the `stop()` handle returned at launch.

A cleanup that ends what a Run left accepts only a Run that has ended: `LeftRun`, made by `unconfirmedEnd` when a stop is refused, or a record an earlier server wrote. A live Run of this server has neither, so a recheck cannot end it.

The supervisor acts through the identity it owns. Test and development observers do not regain that authority from a record. Embedded Postgres follows the same rule: its supervisor is the only one that stops it, and a start that finds the data folder still held waits for it to be let go, without signalling its holder, and refuses only when it did not see that in time. That supervisor holds the folder's stream together with Postgres until its stop is over, so a folder it is still working on is seen as held. Whether a folder that was let go can be used is answered by the new Postgres becoming ready.
