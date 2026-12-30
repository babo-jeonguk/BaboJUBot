English | [한국어](CONTRIBUTING.ko.md)

# BaboJUBot Contributing & Development Guide

This guide covers how to contribute to BaboJUBot, set up the local development environment, run demos, and pass local checks and CI. For a product overview and end-user setup, see [README](README.md). For currently implemented behavior, see [Current Implementation](docs/current-implementation.md).

## How to Contribute

External contributors and AI coding agents are welcome. Before opening a pull request, please follow these conventions:

- **Start with an issue:** Check existing issues first. For non-trivial changes or design trade-offs, open an issue before implementing so scope and direction are aligned. Use the repository templates:
  - [Bug Report](.github/ISSUE_TEMPLATE/bug.md)
  - [Work Ticket](.github/ISSUE_TEMPLATE/ticket.md)
  - [Feature Spec](.github/ISSUE_TEMPLATE/spec.md)
- **Branches & PR format:** Work on a feature branch (from your fork if you are an external contributor) and open a PR targeting `main`. Follow the [PR template](.github/PULL_REQUEST_TEMPLATE.md).
- **Language & commits:** Write commit messages, GitHub issues, and PR descriptions in **English**. Follow [Commit Messages](docs/agents/commit-messages.md) (`<type>(<scope>): <summary>`).
- **AI-assisted contributions:** If you use an AI coding agent, point it to [AGENTS.md](AGENTS.md) and [CODING_STANDARDS.md](CODING_STANDARDS.md). You remain responsible for understanding, reviewing, and verifying all submitted changes.
- **Quality gate (required):** Every PR must follow [CODING_STANDARDS.md](CODING_STANDARDS.md) and pass static analysis, tests, and all required CI checks (`ci / …`):
  - `pnpm verify:changed` (local tests related to the change; CI runs every suite)
  - `pnpm lint` (inline `eslint-disable` comments are forbidden; see [Getting Started](#getting-started))
  - `pnpm typecheck`
  - `pnpm check`
  - Relevant `pnpm test` and `pnpm test:e2e` suites
- **Review & maintainer edits:** Maintainers may request changes or push follow-up commits directly to your PR branch (for small fixes, formatting, or rebasing). Keep GitHub's **Allow edits by maintainers** option enabled when opening a PR.

## Getting Started

### Prerequisites

- **Node.js**: 24.x, 24.20.0 or later (`engines` in `package.json`; `.npmrc` makes `pnpm install` refuse an older one)
- **pnpm**: 10.33.0 (pinned in `package.json`)
- **Git**
- **Rust (`rustup`)** and a **system C linker** (Linux `cc`, macOS Xcode Command Line Tools, or Windows MSVC build tools) — required to build the per-run native supervisor (`packages/process/supervisor`) from the checkout. The Rust version is pinned in `packages/process/supervisor/rust-toolchain.toml`, which `rustup` installs automatically. Without building the supervisor, the server and tests refuse to launch runs and report the reason ([ADR-0006](docs/adr/0006-per-run-native-supervisor.md)).
- **GitHub CLI (`gh`)**: authenticated, required for GitHub issue and PR workflows.

### Setup & Commands

```bash
pnpm install
pnpm --filter @babojubot/process run build
pnpm dev
```

| Command | Purpose & Notes |
| --- | --- |
| `pnpm --filter @babojubot/process run build` | Builds the native supervisor for this host. Re-run whenever supervisor source or `Cargo.lock` changes. |
| `pnpm dev` | Hot-reload development mode: server (`http://127.0.0.1:3100`, built-in fake provider demo) and dashboard (`http://127.0.0.1:5173`). |
| `pnpm test` | Runs Vitest per package (server/DB tests start one embedded Postgres per run and clone a DB per test), followed by `pnpm test:root` (exit-code propagation and boot-check tests). |
| `pnpm test:e2e` | Runs Playwright E2E tests against a production dashboard build. Run `pnpm --filter @babojubot/web exec playwright install chromium` once beforehand. |
| `pnpm typecheck` | Full typecheck across all packages, out-of-package tools (`typecheck:tools`), and remaining JS (`typecheck:js`). |
| `pnpm typecheck:src` | Typechecks product source code only. |
| `pnpm typecheck:test` | Typechecks starting from test code (including imported product code). |
| `pnpm typecheck:tools` | Strict typecheck (`tsconfig.tools.json`) for TypeScript outside workspace packages (agent tools and `.ts` scripts). Included in `pnpm typecheck`. |
| `pnpm typecheck:js` | Typechecks remaining JS files (scripts, fake programs, JS tests). Included in `pnpm typecheck`, CI (`ci / typecheck`), and `verify:changed`. |
| `pnpm lint` | ESLint with dedicated test rules (e.g., delete folders via `removeFolder`) and product rules (validate external data, no immediate type assertions on parsed JSON/responses, no floating promises, no deprecated APIs, processes launched only through `@babojubot/process`). Inline directive comments (`eslint-disable`, `/* eslint … */`, `/* global */`) have no effect and fail as errors; narrow exceptions must live in `eslint.config.js` with a documented reason. |
| `pnpm check` | Runs the checks below in order. `node:test` suites run via `scripts/run-node-tests.mjs <suite>[,<suite>...]` using `scripts/test-suites.ts` so CI verifies executed/passed counts per suite without spawning extra Bash shells. The runner gives each test file its suite's tier and owners, and `ownedTest` refuses a test outside a suite that covers it, so run `node:test` files through the runner, not `node --test`; `node scripts/run-node-tests.mjs <suite> <file>...` runs part of one suite, only where no report folder is given or required (a part cannot pass the count check). |
| `pnpm check:docs` | Validates local links and their sections in Markdown and code comments, Git-ignored paths, required files, and worker config (`scripts/check-project.mjs`), plus code-map file notations, symbols, test names, package entries, and `pnpm` scripts (`scripts/check-code-map.mjs`). |
| `pnpm check:comments` | Applies the comment rules of `pnpm lint` (no work history, no separator lines, at most three lines of 120 characters per run) to the tracked files ESLint does not read: Rust, SQL, shell, PowerShell, CSS, HTML, Dockerfile, TOML, hash-line and INI files, plain text (`.txt`), JSON with comments, YAML, every multiline YAML string value, and single-line `run` values (`scripts/check-comments.ts`). In shell, PowerShell, Dockerfile, HTML, SQL, CSS, INI, and plain text files, every comment marker is treated as a comment regardless of context (such as strings or heredocs); the same applies to `#`, `<# #>`, `//`, and `/* */` in multiline YAML string values and to `#` and `<# #>` in single-line `run` values. A shape its scanner cannot read and an unknown file format fail the check. |
| `pnpm check:mock-loads` | Fails when a module that a `vi.mock` or `vi.doMock` factory loads reaches the mocked module through value imports, because that load would wait on itself (`scripts/check-mock-loads.ts`). |
| `pnpm check:rules` | Lint rule regressions (`scripts/*lint-rules.test.{mjs,ts}`, `scripts/eslint-imports.test.mjs`) and access-shape generator tests (`scripts/lint-access-shapes.test.mjs`), building type info only when the tested rule needs it (`scripts/lint-rule-testing.mjs`). |
| `pnpm check:agents` | Tests worker runtime limits, shutdown, attempt/stall verdicts, and change acceptance (`.agents/scripts/*.test.ts`). |
| `pnpm check:scripts` | CI/reporting regressions (test aggregation, failure classification, unassigned macOS retry and skip, download retries, run verdicts, file-boundary tables, E2E verdicts, suite counts, changed-file scopes, post checks) and live provider/chaos test tooling (`scripts/live/*.test.mjs`). |
| `pnpm lint:unreached-code` | Fails when a product function, class, method, function field, or constant is reached from no product code and no development script, so only tests use it or nothing does (`scripts/check-unreached-code.ts`). It reads the types of the whole repository, so CI (`ci / typecheck`) runs it and `pnpm check` and `verify:changed` do not. |
| `pnpm verify:changed` | Rejects newly added JS files (write new scripts/tests in TypeScript; `scripts/javascript-files.ts`). Checks what changed since the last commit it fully passed in this worktree (or since the merge-base with `origin/main`): lints the changed files, runs `pnpm typecheck` and the needed `pnpm check` parts, and runs only the related tests inside the changed packages; it names the suites and files left to CI. Shared config changes run the full `pnpm lint`, `pnpm typecheck`, and `pnpm check` and leave the package tests and the other suites to CI. `--base <ref>` compares against the merge-base of HEAD and that ref instead and never moves the verified commit; `--dry-run` prints the plan only. |

**Note on `pnpm install`:** `pnpm-workspace.yaml` restricts build scripts via `onlyBuiltDependencies` to `@embedded-postgres/*` postinstall only. That postinstall creates symlinks for Postgres native libraries, so installing with `--ignore-scripts` prevents embedded Postgres from starting. Embedded Postgres runs under the native supervisor, so build it first (`pnpm --filter @babojubot/process run build`); it also runs under Windows Administrator accounts.

### Development vs. Long-Running Research

`pnpm dev` runs the server with `node --watch` and restarts whenever any file loaded by the server (including files inside `node_modules`) changes. Each restart ends in-flight runs with `server_restart`. Wakes are re-queued to continue, but repeated `git pull`, branch switches, or edits from another session will keep interrupting long research. Use `pnpm dev` only for active code iteration; run long research or real-model sessions without file watching:

```bash
pnpm build                              # Builds the native supervisor and dashboard (apps/web/dist)
BABOJUBOT_PROVIDERS=opencode pnpm start # Serves both the dashboard and API without file watching
```

Both the dashboard and API are served at `http://127.0.0.1:3100` (or the port set in `PORT`). The server requires `apps/web/dist` at startup to serve the dashboard, so build first. Pass provider and other environment variables before `pnpm start`. Code changes are not hot-reloaded—re-run `pnpm build` and restart the server manually. This mode only prevents automatic restarts; it is not deployment isolation against modifying dependencies or deleting files while running.

### Demo Scenario

By default, `pnpm dev` uses the built-in fake provider. You can walk through the entire Phase 1 flow on the dashboard (`http://127.0.0.1:5173`) without real models, paid APIs, or credentials. Because the dev DB (`postgres` under `BABOJUBOT_HOME`) persists across restarts, previously created organizations remain visible.

1. Click `＋` (new research organization) on the sidebar rail and create an organization with a name, research goal `공개 자료로 오류 유형을 정리한다`, and completion criteria `유형 목록과 근거 메모`.
2. The Lead conversation opens, and the Lead—woken by organization creation—replies that it has submitted an initial research approval request. If you leave completion criteria blank, the Lead proposes criteria derived from the goal in the same request.
3. Open the initial research approval request in **Inbox**, review the plan, team, and research environment specification, and approve it. Two workers are created and the Lead assigns one task to each.
4. Under Organization › Tasks, inspect a completed task's self-report, artifacts, and linked research node (clicking it opens the Research Map). Having artifacts does not automatically finish research—the stage remains `연구 진행`.
5. Under Organization › Agents, inspect the org chart showing two workers under the Lead, and click a card to open Agent Detail. You can rename the agent (`Enter` to save, `Esc` to cancel), customize its face, and toggle heartbeat. Under Organization › Settings, enable the `작업자 추가` approval policy.
6. Under Organization › Dashboard, pause the organization and send `작업자 추가: researcher` in Lead chat. The message stays in `줄 세운 메시지` above the composer. Resume the organization so the Lead submits a worker-addition approval request; approve it in **Inbox** and confirm the org chart now has 3 workers.
7. Send `결과 제출 부탁해요` in Lead chat so the Lead submits results backed by artifacts. Open the submission in **Inbox**, inspect the summary, completion criteria, and evidence artifacts (full details via `원래 화면에서 자세히 보기`), and confirm `최종 완료`. Requesting revisions with feedback returns the organization to research so the Lead submits again.

[Demo Flow E2E](apps/web/e2e/demo-flow.spec.ts) enforces this exact UI walkthrough (`pnpm test:e2e demo-flow`). Additional fake-provider triggers let you test edge states:

- `실패 연습` / `실행 유지 연습` in Lead chat (or in a task comment for that task's worker) simulate a failed run or a continuously active agent (useful for verifying worried faces and work speech bubbles on Home).
- `끼워 넣기 연습` makes the fake Lead wait mid-run until it receives a steer message and confirm it applied it.
- `메모해 주세요: <text>` and `세션 메모를 알려 주세요` demonstrate session continuity (in-session memory distinct from agent memory).
- All of the above run in the default conversation. Starting another topic with `＋ 새 대화` causes the fake Lead to reply in that thread, while proactive messages (post-approval delegation, task completion reports) always post to the default conversation.

## CI

[CI](.github/workflows/scaffold.yml) runs on PRs targeting `main` (opened, synchronized, reopened) and on pushes to `main`. Feature-branch pushes alone do not trigger CI, and newer runs cancel stale runs for the same PR. The workflow file is the source of truth for job names, environments, and timeouts.

- Runs doc checks, typecheck, lint, build, and E2E (`ci / …`) plus independent test jobs (`tests / …`, `runtime on …` for macOS/Windows, and two Windows E2E shards). When only Markdown files change, only doc checks run and the remaining jobs are skipped as passing.
- When organization-boundary file reading, its contracts/tests, environment prep, dependencies, or CI config change ([detection script](scripts/ci-changes.mjs)), full per-filesystem verification jobs (`files / …`) also run and publish per-volume result tables in job summaries and artifacts. Full Windows verification provisions dedicated NTFS and FAT32 VHDX volumes plus an NTFS-backed SMB loopback share regardless of `RUNNER_TEMP`'s filesystem; regular Windows runs (`runtime on windows-latest`) record the OS temp folder's actual filesystem and require the 8.3 short-name test (C34) via `BABOJUBOT_REQUIRE_WINDOWS_SHORT_NAMES=1`.
- All `ci / …` jobs are required checks on `main`. `ci / test` evaluates every test job directly and records each failure's reason (test failure, runner unassigned, cancelled, unknown) in the job summary table. When a macOS job (`runtime on macos-latest`, `files / macos`) never receives a runner on the first attempt, the [retry workflow](.github/workflows/ci-unassigned-retry.yml) reruns the failed jobs once, but only when the finished first attempt concluded as failure, `ci / test` failed, and every other failure is an unassigned macOS job (at least one). It also checks, before classifying and again right before the rerun request, that the run has the highest `run_number` for the same workflow, branch, and event. If that macOS job is unassigned on both the previous attempt and the current one, `ci / test` skips it, passes on the remaining results, and marks it "macOS 미검증(실행 컴퓨터 미배정 2회)" in the job summary and a warning annotation. Test failures, manual cancellations, unknown causes, failed lookups, and unassigned Linux or Windows jobs still fail; so does a skip whose table cannot be written to the job summary, and a job list that is incomplete or longer than 100 jobs makes the failures unknown (the gate fails and the retry is refused). The retry workflow runs only from `main`, so it takes effect after it is merged.
- Real OpenCode tests run when `BABOJUBOT_TEST_OPENCODE` points to the binary, and auth-relay tests on a no-link filesystem run when `BABOJUBOT_TEST_NO_LINK_DIR` points to that folder; otherwise they are skipped. CI sets both variables.
- Real Docker isolation tests run on Linux only when `BABOJUBOT_DOCKER_FIXTURE` points to the hand-off file written by `node scripts/prepare-runtime-docker-fixture.ts prepare --invocation <id> --out <file>`; otherwise they are skipped. `remove --invocation <id>` deletes the images that preparation made. CI prepares the image before the tests and removes it afterwards.
- Real OpenCode tests run as independent jobs per version: `tests / opencode` (oldest supported baseline) and `tests / opencode newest` (latest verified stable). See [Verifying a New OpenCode Version](docs/providers.md#verifying-a-new-opencode-version) for the upgrade procedure.
- You can trigger the full suite manually on any branch with `gh workflow run CI --ref <branch>` (or `-f sha=<40-char SHA>` for a specific commit).
- Because this is a public repository using standard GitHub-hosted runners, CI minutes are free ([GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)).

Locations of CI verdict and reporting scripts are listed in [Code Map: Dev Environment](docs/agents/code-map/dev-environment.md).

## Database & Configuration

- If `DATABASE_URL` is set, the server connects to that external Postgres instance. Otherwise it starts embedded Postgres under `postgres` inside `BABOJUBOT_HOME` (default: a Git-ignored local data folder in the repository; defined in [`apps/server/src/main.ts`](apps/server/src/main.ts)). Both paths run the same migrations on startup.
- **One server per `BABOJUBOT_HOME`:** Embedded Postgres blocks a second server on the same folder, but running with `DATABASE_URL` or `BABOJUBOT_EPHEMERAL_DB=1` does not. Launching a second server on the same `BABOJUBOT_HOME` lets the newer server's startup cleanup delete containers and process records belonging to the first server, and organization login slots are not coordinated across servers.
- For production-style operation, run `pnpm build` followed by `DATABASE_URL=… pnpm start` so the server serves both the API and the built dashboard.
- Shutdown and data-folder behavior is detailed in [Current Implementation](docs/current-implementation.md#server-shutdown-and-data-directory). The technology stack follows [ADR-0004](docs/adr/0004-paperclip-aligned-stack.md).

| Variable | Meaning & Default |
| --- | --- |
| `PORT` | Server listening port (default: `3100`). Setting `0` picks a free port on startup. |
| `HOST` | Bind host (default: `127.0.0.1`). The Owner API has no authentication, so binding an external address exposes the API and Event stream to anyone on that network (see [Local trusted Owner API](docs/current-implementation.md#guarantees-and-unverified-scope)). |
| `BABOJUBOT_PUBLIC_ORIGINS` | Exact origins, separated by commas, at which the server may be opened besides loopback names and the address it listens on (default: none). Example: `https://research.example`. Set it when browsers reach the server by a name, through an HTTPS proxy, or through a translated address; the proxy must pass the original `Host`. An empty entry, or one that is not an exact origin, prevents server startup. |
| `EMBEDDED_POSTGRES_PORT` | Embedded Postgres port (default: `54329`). Setting `0` picks a free port on startup. |
| `BABOJUBOT_EPHEMERAL_DB=1` | Temporary embedded Postgres instance (E2E), deleted when the server exits. |
| `BABOJUBOT_FAKE_PROVIDERS` | Number of fake Provider connections (default: `1`). Values of `2` or more add connections starting from `fake-2` (`가짜 프로바이더 2`) (E2E). |
| `BABOJUBOT_FAKE_PROVIDER_SETTINGS` | Per-connection JSON settings for fake Providers: capabilities, readiness, usage, steer response, and login command (E2E). Example: `{"fake-2":{"capabilities":{"steer":false},"readiness":{"status":"not_ready","reason":"product_login_missing"}}}`. |
| `BABOJUBOT_SHUTDOWN_TIMEOUT_MS` | Deadline in ms from a shutdown signal to process exit: integer `1`–`2147483647` (default: `30000`; other values prevent server startup). See [Server Shutdown and Data Directory](docs/current-implementation.md#server-shutdown-and-data-directory) for what embedded Postgres does after a server that ran out of time. Set stop timeouts for any tool wrapping the server (Docker, Kubernetes, Playwright) longer than this value: if it force-kills the server first, runs and requests are cut off mid-work. |
| `BABOJUBOT_DOCKER_COMMAND` | Docker executable used by `격리 실행` (default: `docker`). Docker is used only when `격리 실행` is enabled. |
| `BABOJUBOT_CONTAINER_IMAGE` | Shared container image for `격리 실행` (default: `babojubot-runner`, built from `docker/runner`; see [Image Build](docs/providers.md#probe-verification-image-build-and-platform-constraints)). |
| `BABOJUBOT_MODEL_DESTINATIONS` | JSON array of extra model/login destinations (contracts `Destination`) opened for all connections, e.g., `[{"host":"models.lan","port":8000,"addresses":["10.0.0.5"]}]`. Added to each connection's required destinations and open before Initial Research Approval. |

For `BABOJUBOT_PROVIDERS`, see [Real Provider Connections](docs/providers.md).

## Verification

- Check timing, completion gates, and reusing check results: [Verification](docs/agents/verification.md)
- Product code, test, and CI authoring rules: [CODING_STANDARDS.md](CODING_STANDARDS.md)

## Documentation

- Find feature, architecture, glossary, and development operations docs by question in [Documentation Map](docs/README.md).
- Package responsibilities: [Architecture](docs/architecture.md#package-layout)
- Code and test locations: [Code Map](docs/agents/code-map.md)
- Live instance files, memory, and experiment outputs are stored under `BABOJUBOT_HOME` (default: a Git-ignored local data folder in the repository) or configured external storage; final storage backends will be decided in follow-up issues.

## License & Upstream Reuse

BaboJUBot is written independently while referencing upstream project architectures where appropriate. Verify the license of the specific version, file, and dependencies before reusing external code. BaboJUBot itself is distributed under the [MIT License](LICENSE).
