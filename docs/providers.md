# Real Provider Connections

By default, the server registers only the fake Provider connection. Register real CLI connections by prefixing the server command with `BABOJUBOT_PROVIDERS=claude,codex,opencode,antigravity,kiro,grok,cursor`. For real-model research, build first (`pnpm build`) and run `BABOJUBOT_PROVIDERS=… pnpm start`—use `pnpm dev` only for quick checks because file changes restart the server and interrupt active Runs ([Development vs. Long-Running Research](../CONTRIBUTING.md#development-vs-long-running-research)).

Use aliases such as `claude:work` to register separate account connections of the same CLI with isolated product folders. Select and save active connections in Global Settings. The Owner installs CLIs and performs product logins; real model calls consume subscription quota or billed usage.

## Provider Matrix

| Connection | Verified Versions | Execution Mode | Instructions | In-Run Steering |
| --- | --- | --- | --- | --- |
| Claude Code | `2.1.317` | Per-run duplex `stream-json` | Appended via file to default prompt | Delivered to live input queue |
| Codex | `0.166.0`, `0.169.0` (steering & transcript check) | `app-server` (default); `BABOJUBOT_CODEX_MODE=exec` optional | `developerInstructions` | `app-server` turn ACK (falls back to transcript message-ID check on timeout); unsupported in `exec` |
| OpenCode | `2.2.5`, `2.2.6`, `2.3.2`, `2.4.0`, `2.4.2` (`2.3.2+` verified with real CLI + local mock model) | Per-run `serve --stdio` HTTP server + call-key plugin | Preserves default prompt; appends via session instructions API | `delivery: steer` response |
| Antigravity | `1.5.4`, `1.6.1` (synthetic upstream check) | Per-run `agy acp` (Agent Client Protocol) session | Prepended to first prompt | Unsupported |
| Kiro CLI | `3.6.2` (single-turn live check; tools/contract synthetic) | Per-run `kiro-cli acp` (ACP) session | Prepended to first prompt | Unsupported |
| Grok Build | `1.0.92` (single-turn live check; tools/contract synthetic) | Per-run `grok agent --no-leader stdio` (ACP) session | Prepended to first prompt | Unsupported |
| Cursor Agent | Synthetic contract only (real CLI turn unverified) | Per-run `agent acp` (ACP) session; negotiates `parameterizedModelPicker: true` in `initialize` and probes models via `cursor/list_available_models` (fallback: `session/new` `configOptions` / `models.availableModels`). Rejects malformed lists, IDs >200 chars, or out-of-spec JSON-RPC replies. A complete list stands however the probe program exits, and fails only when cancelled or when the end of its process tree cannot be confirmed. Maps legacy `auto` to `default`. | Prepended to first prompt | Unsupported |

### Host-Login ACP Connections (`Kiro CLI`, `Grok Build`, `Cursor Agent`)

- `Kiro CLI` (`~/.kiro`), `Grok Build` (`grok login`, `~/.grok`), and `Cursor Agent` (`agent login`, `~/.cursor`) reuse existing host logins. Because overriding `HOME` would hide those logins, these connections preserve host `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, and `DBUS_SESSION_BUS_ADDRESS`, prepending `~/.local/bin` to `PATH` (aliases like `kiro:work`, `grok:work`, `cursor:work` share the same host login).
- Organization tool credentials are never written to the workspace or `~/.kiro` / `~/.grok` / `~/.cursor`; they pass solely in-memory via ACP `session/new` and `session/load` MCP server definitions for that Run.
- Selected Models apply via `session/set_config_option` (legacy fallback `session/set_model`); if rejected, the Run aborts. Tool permission prompts (Antigravity included) prefer `allow_once`; other requests from the program are answered as unsupported. After a Run is cancelled mid-prompt, its connection stays open for a `3s` grace, and prompts arriving then are answered `cancelled`; once the connection closes, nothing is answered. Unresumable sessions fall back to a fresh session.
- Because these connections lack an auth relay, enabling `격리 실행` refuses execution as `준비안됨` (`격리 실행 미지원`) without passing raw credentials, falling back to the host, or routing through another billing path.

### Version Policy and OS Coverage

- Versions are not hard-pinned; BaboJUBot invokes whatever CLI version is installed (the table lists tested baselines). Protocol drift surfaces as readiness or Run failure. OpenCode `1.x` uses a different server architecture and is unsupported.
- **OS support:** Linux, macOS, and Windows are supported. Real model calls are verified on Linux (WSL); macOS and Windows run CI checks for CLI spawning, org-boundary file reads, and embedded-DB server boot (including clean stop of leftover DB after hard kill). Windows CI also verifies parent IPC stop-message cleanup and full fake-provider Chromium E2E. Embedded Postgres starts via `pg_ctl` (works under Windows Administrator; standard-privilege Windows is unverified). All three OSes launch Runs through the Rust [Supervisor](#supervisor) built from checkout via `pnpm --filter @babojubot/process run build`.

## Configuration

Normalize a connection name by uppercasing ASCII letters/digits and replacing other characters with `_` (e.g., `claude:work` → connection ID `claude-work`, env prefix `BABOJUBOT_CLAUDE_WORK_…`).

| Environment Variable | Purpose |
| --- | --- |
| `BABOJUBOT_<CONN>_COMMAND` | CLI executable path when not on `PATH`. |
| `BABOJUBOT_<CONN>_PASS_ENV` | Comma-separated env var names forwarded to the connection (e.g., API keys, Bedrock, Vertex). Never forwarded into `격리 실행` containers. |
| `BABOJUBOT_<CONN>_ADDITIONAL_MODELS` | Extra models appended to Claude's built-in list as JSON `[{"id":"…","label":"…"}]`. |

- Proxy, certificate, and locale env vars always forward; all other host env vars stay excluded unless listed in `_PASS_ENV` to prevent accidental billing on another account.
- **Model validation & defaults:** When a connection returns a non-empty model list, selected Model IDs are validated against it. When the list is confirmed empty, could not be fetched, or belongs to a connection that accepts models outside it (Claude), other Model IDs are accepted by the API and invalid IDs surface as Run failures. Blank model labels fall back to the ID. Rows whose ID is blank or longer than 200 characters are left out of any fetched list; when no row is left, the list counts as not fetched. If no Model is chosen for OpenCode, BaboJUBot prefers a free model first and otherwise selects the first available model (continued availability of any free model is not guaranteed).
- **OpenCode background plugin activation:** Starting with OpenCode `2.4.0` ([release notes](https://github.com/anomalyco/opencode/releases/tag/v2.4.0): *"SDK: plugins load in the background again"*), model listing returns immediately before plugins activate, yielding empty or partial lists right after boot. Runs, readiness checks, and model queries therefore open the event stream first, ask `GET /api/plugin` once (activation starts only when a Location route is asked), and ask again on each `plugin.updated` or `model.updated` event until the list is non-empty (requiring only `Plugin.Info` fields `source`, `state`, `features`; any malformed entry invalidates the entire response). The plugin list populates only after the first plugin activation round finishes loading all local plugins, including configured model vendors (consistent across `2.2.6–2.4.2`). Once activated, a specified model is asked for again on those events until it appears (unspecified models pick from the first non-empty list using the rule above; readiness/model listing use that first post-activation list). Wait caps at `60s` (`pluginActivationMs`) from server URL receipt—including full body reads after `503` retries—and per-request `60s` timers clear only after full body receipt or error/disconnect. If no event comes, one more check runs `5s` before the deadline (`lastAskLeadMs`), and an event stream that ends during the wait fails the run by name. At least one check runs even past deadline; cancellation aborts immediately; behavior never branches on version numbers. *Caveat:* During live OpenCode plugin reloads (config edits, npm plugin installs), trailing model-vendor plugins may temporarily vanish from the list, affecting only unspecified-model selection (specified models wait until present).
- **Claude built-in model list:** Maintained in `packages/runtime/src/providers/claude-models.ts` and updated with releases. `_ADDITIONAL_MODELS` appends new IDs or overrides labels of matching built-in IDs in place (cannot remove built-in entries; malformed/blank-label entries warn and skip; requires server restart). Legacy Agent aliases like `opus` continue working and display verbatim.
- OpenCode has no flag to ignore system config; if `/etc/opencode` exists, BaboJUBot warns and loads it.

## Product Login

`BABOJUBOT_HOME` sets the product data folder (default: a Git-ignored local data folder in the repository). Personal configs and credentials are never copied automatically. Run from repository root:

```bash
pnpm provider:login claude   # codex, opencode, antigravity, kiro, grok, cursor, claude:work
```

- Launches the CLI's login flow under the same environment as Runs, storing credentials in `providers/<conn>` shared across Organizations (except host-login connections `Kiro CLI`, `Grok Build`, and `Cursor Agent`).
- **Claude token prompt:** Pasting the displayed token writes it `0600` inside the connection folder. On interactive terminals, input stays hidden and terminal mode restores on exit; blank input skips without writing; `Ctrl-C` exits `130` with `Login cancelled.` without writing; piped input reads directly. Never put tokens in CLI arguments, Git, or issues. Free OpenCode model vendors work without login.
- **Auth status detection:** Determined from CLI output rather than file-path assumptions:
  - `Claude`: `claude auth status` (after aligning org-style login link and checking writability of the original login; unwritable → `준비안됨`; Runs also start without file checks and report login-required on rejection).
  - `Codex`: `codex login status` (same link/writability pre-check).
  - `Antigravity`: `agy models` (same pre-check; missing login exits with error text and no result, also treated as login-required).
  - `Kiro CLI`: `kiro-cli whoami --format json` (falls back to `kiro-cli whoami` on older CLIs; unrecognized output → `check_failed`).
  - `Grok Build`: `grok models` (model list / login prompt; unrecognized output → `check_failed`).
  - `Cursor Agent`: `agent status --format json` expecting a single JSON status object (`isAuthenticated` or `status`); plaintext, unsupported `--format`, any non-empty stderr (even whitespace), timeout, cancel, or signal exit → `check_failed`.
- Product `HOME`/`XDG` and env allowlists isolate personal config leakage (except host-login connections). Host filesystem and network isolation apply only when `격리 실행` is enabled. Never commit home directories, credentials, or real research data.

## Per-Organization Product Folders

- **Host-login connections (`Kiro CLI`, `Grok Build`, `Cursor Agent`):** Keep user `HOME` intact so `~/.kiro`, `~/.grok`, and `~/.cursor` remain visible. Process records live in `providers/<conn>`, and `planning` Runs without a workspace use `providers/<conn>/organizations/<org>` as `cwd` to keep them separated from recovery records and other Organizations.
- **All other connections:** Set `HOME` and config directories to `providers/<conn>/organizations/<org>` per Run so configs, sessions, hooks, and plugins never cross Organizations (preventing one Organization's config from exfiltrating another Organization's Run token). Applies whether isolation is on or off (when off, it prevents accidental cross-org mixing rather than acting as a security boundary).
- The connection folder `providers/<conn>` holds login originals, readiness checks, model lists, and process records and is never mounted into containers.

| Connection | How Organizations Access Login |
| --- | --- |
| Claude | Injects connection token via env var on unisolated Runs; under `격리 실행`, omitted and supplied by [Auth Relay](#auth-relay). |
| Codex | Original lives in `providers/<conn>/login/auth.json`; connection and org `auth.json` are symlinks to it (Codex updates through the symlink). A regular file in the connection slot migrates to the login slot; any regular file left in an org slot (mutable by isolated Agents) moves to non-mounted `providers/<conn>/set-aside/` instead of being trusted. Symlink creation is tested before moving credentials; on symlink-restricted hosts (e.g., standard Windows or no-symlink FS), unisolated Runs stay in the connection folder with a warning (re-checked every Run/readiness check, migrating the original back only if the connection slot is unreadable). On such hosts, if both slots contain regular files (e.g., a copied data folder with dereferenced symlinks), the connection slot is treated as active and the login slot moves to `set-aside/` with a warning rather than being deleted—credentials are never copied so only one login exists. Login migrations run one at a time across Organizations even when multiple Organizations start concurrently. Isolated Runs never use login symlinks or mount the login folder, so they always run in per-org folders via [Auth Relay](#auth-relay), which reads whichever slot host Runs read (the login original if present, else the connection slot—following a symlink or reading the migrated regular file—serialized with login migration so neither slot is missed mid-move). Simultaneous login refreshes by two Organizations can race and require re-login. |
| OpenCode | Login and sessions share one SQLite DB. Servers sharing a product folder start one at a time (concurrent cold-starts collide on DB creation, verified on `2.2.6`; waiting Runs emit activity `먼저 시작한 OpenCode가 준비될 때까지 기다립니다.`), then run concurrently once up. On unisolated Runs with empty org logins, copies connection logins (matching `auth import`, skipping duplicate IDs and sessions; API keys work smoothly while rotating account tokens may diverge). Isolated Runs never import logins and refuse to start if imported logins remain in the org folder. While an isolated Run for that Organization is active (e.g., after toggling isolation off mid-run), unisolated Runs skip import; isolated Runs wait for in-flight imports (`로그인 정보를 옮기는 중이라 끝날 때까지 기다립니다.`) before checking residual logins. |
| Antigravity | Same symlink + `providers/<conn>/login/antigravity-oauth-token` architecture as Codex (`agy` overwrites through the symlink on refresh when no OS keyring is present, verified on `1.5.3`, using `~/.gemini/antigravity-cli/antigravity-oauth-token`). Same simultaneous-refresh and symlink-restricted host rules. On hosts storing login in an OS keyring, unisolated Runs use the keyring while containers cannot see it and may fail as login-required (unverified). |
| Kiro CLI, Grok Build, Cursor Agent | Shared host login (`kiro-cli login`, `grok login` / `grok login --device-code`, `agent login`); never copied to product folders; refused under `격리 실행`. |

- Codex and Antigravity execute identical prep steps (org check → connection login prep → residual login check + per-run dummy login file if isolated, else org symlink → working product folder). Cancelling mid-prep finishes started file operations and ends `cancelled` without spawning CLI/container. Legacy pre-separation sessions remain in the connection folder; all real connections start fresh if a prior session is not found.

## Isolated Execution

Toggling `격리 실행` in Global Settings (off by default; saves immediately and applies to subsequent Runs while active Runs finish untouched) runs real CLI Runs and Claude pre-compaction inside a per-run Docker container. Connections without an auth relay or not verified with an existing subscription (currently `Kiro CLI`, `Grok Build`, `Cursor Agent`) report `준비안됨` (`격리 실행 미지원`) and never pass raw credentials, fall back to the host, or route through another billing path. Fake connections are unaffected.

```text
+-----------------------------------------------------------------------------+
| Docker Container (--network none, --pull never, cap-drop ALL, no-new-privs) |
|   Trusted PATH (/usr/local/sbin:...) | No host env / GH tokens / credentials|
|   Mounts: shared (rw), own personal (rw), peer personal (ro),               |
|           org product folder (rw), attempt token dir (ro), /run/babojubot   |
|                                                                             |
|   Provider CLI ──> HTTP(S)_PROXY 127.0.0.1:39280 ──> relay.mjs ──┐          |
|                ──> Tools/Auth    127.0.0.1:39281 ──> relay.mjs ──┼─┐        |
|   OpenCode srv <── 0.0.0.0:4096  <────────────────── relay.mjs <-┼-┼─┐      |
+------------------------------------------------------------------+-|-|------+
                                            /run/babojubot sockets | | |
                                 egress.sock <─────────────────────┘ | |
                                  tools.sock <───────────────────────┘ |
                                inbound.sock ──────────────────────────┘
                                       |
                                       v
+-----------------------------------------------------------------------------+
| Host Per-Run Relay & Server (outside container)                             |
|   - External Proxy: re-reads policy per request, resolves DNS on host,      |
|     blocks private/loopback/link-local/host IPs, enforces allowlist         |
|   - Tools & Auth Relay: overwrites Run/Org identity headers (401 mismatch), |
|     routes /api/tools/* and /api/relay/<conn> (injects host creds upstream) |
|   - Owner API & DB loopback ports: NEVER reachable under any exception      |
+-----------------------------------------------------------------------------+
```

### Container Security, Mounts, and Environment

- **Container flags:** Runs as server user's `uid:gid`, drops all Linux capabilities, sets `no-new-privileges`, disables networking (`--network none`, loopback only), and uses `--pull never`.
- **Identity-verified mounts:** Mounts only server-resolved paths matching `(org, agent)`: `organizations/<org>/shared` (RW), `agents/<self>` (RW), same-org peer folders (RO), `providers/<conn>/organizations/<org>` (RW), and per-run temp `babojubot-attempt-*` (RO, user-only perms). Every path segment beneath the resolved data root is checked to be a real non-symlink directory. Any symlink, missing/wrong type, wrong org/agent, out-of-bounds path (user home, `/var/run`, etc.), overlap, or out-of-bounds `cwd` fails pre-launch with `격리 실행에 넣을 폴더가 권한과 맞지 않아 …` and a reason code (e.g., `mount_link`, never exposing host paths). A path that exists but cannot be read (permissions etc.) is refused as `mount_unreadable` with its cause, separately from a missing path. Mounted folders' parent directories and checked segments are never mounted into any container, preventing an isolated Agent from swapping paths between check and mount; unisolated host Agents sit outside this premise (running as the same OS user as the server). Login originals, connection folders, other Organizations, server data, user home, and Docker socket are never mounted.
- **Safe server access to org product folders:** Because containers in an Organization can write to `providers/<conn>/organizations/<org>`, the server never opens paths inside it directly. On Linux it traverses segment-by-segment via `@babojubot/files` `inFolder` directory handles (`/proc/self/fd/<dir>/<name>`) and `openRegularFile` (no symlink follow, no FIFO hang) for residual login checks, placeholder writes, OpenCode DB checks, and Claude transcript reads:
  - Non-regular/symlink/FIFO path components fail login checks as unverifiable (blocking launch with a distinct error—never treated as "no login"), fail placeholder/host-symlink operations, and treat session logs as absent. Only genuinely missing entries count as "no login".
  - Existing placeholders are never overwritten; new ones publish atomically via temp file + `rename` serialized per org login slot. Host Runs remove placeholders via `removeConfirmed`.
  - OpenCode DB checks copy DB + WAL, then re-read the entire DB and WAL header through the same handle; mid-check checkpoints/WAL resets fail cleanly with `확인 중에 바뀌어 … 다시 실행하세요` rather than misreporting residual logins. Unreadable/oversized (>512 MiB combined)/non-regular DBs also report unverifiable rather than residual login. Non-Linux hosts do not run isolated execution and validate per-segment by path.
- **Startup environment:** Image entrypoint enforces trusted read-only `PATH` (`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`), strips code-injection vars (`LD_PRELOAD`, `NODE_OPTIONS`, `PYTHONPATH`, `BASH_ENV`), disables user site-packages (`PYTHONNOUSERSITE`) and git `core.fsmonitor`, and never creates or adds `shared/.venv` to `PATH` (existing `shared/.venv` directories are neither deleted nor moved). Research packages use personal virtualenvs explicitly (e.g., `"$BABOJUBOT_PERSONAL/.venv/bin/python"`); a personal virtualenv is not an isolation boundary and does not make intentionally executing shared-folder code safe. Never forwards `GH_TOKEN`/`GITHUB_TOKEN`, `_PASS_ENV`, host `PATH`, temp dirs, or host proxies. Env secrets/relay values pass via Docker process env (names only on CLI args).
  - *Remaining intra-org trust boundary:* Same-organization, same-connection product folder (`HOME`) and workspace provider configs (`.claude/settings.json` hooks, `opencode.json`, Codex config, `AGENTS.md`/`CLAUDE.md`, `~/.bashrc`/`~/.profile`) are shared among Agents in that Organization and can influence commands run by that Provider. Git repo hooks execute only on git operations like commit.

### Per-Run Relay, Network Policy, and Lifecycle

- Each Run opens a [recorded](#run-launch-cancellation-recovery-and-background-tasks) host temp dir `babojubot-relay-*` mounted RO at `/run/babojubot`; image entrypoint `docker/runner/relay.mjs` bridges container loopback ports to its Unix sockets:
  - **External proxy (`127.0.0.1:39280`):** Sets `HTTP(S)_PROXY` and `NODE_USE_ENV_PROXY=1`. Host relay accepts only `CONNECT` and absolute-URI HTTP, re-reads policy per destination, resolves DNS on host, verifies every returned IP, and connects directly to verified IPs (ignores host upstream proxies). Truncated/malformed upstream HTTP responses abort the client socket instead of forwarding partial bodies and log the root cause once; client disconnect closes upstream. Bypass attempts (`NO_PROXY`, raw sockets, custom DNS, IPv6, UDP/QUIC) fail due to `--network none`; SOCKS and HTTP upgrades are rejected.
  - **Allowed destinations:** Always allows required connection endpoints (zero direct model hosts for the 4 auth-relayed connections; only OpenCode's unauthenticated public catalog `models.opencode.ai`, verified on `2.2.6` where blocking it caused OpenCode to fall back to an outdated built-in catalog and pick a defunct free model) plus operator-configured `BABOJUBOT_MODEL_DESTINATIONS` (no telemetry endpoints). After `Initial Research Approval` (`연구 진행`, `결과 검토 중`, and pauses therein), adds the Organization's `외부 연결 허용 목록` (empty/deny-all by default; no `*` wildcard; Owner-only via Settings, no Agent tool; entries specify `host` or `*.subdomain` or IP + single port).
  - **Blocked IP ranges:** Denies loopback, unspecified, RFC 1918 private, CGNAT, link-local (including cloud metadata), multicast, broadcast, reserved, documentation, IPv6 loopback/ULA/link-local/site-local/multicast/Teredo, IPv4-embedded IPv6 (`mapped`, `NAT64`, `6to4`), and all host interface IPs—rejecting if **any** A/AAAA answer is blocked. Internal servers require explicit per-IP exceptions on the entry (e.g., `models.lan:8000` with `10.0.0.5`; CIDRs like `10.0.0.0/8` or `0.0.0.0/0` are rejected and ignored even if unvalidated). Owner API and DB ports never open even with IP exceptions.
  - **Refusals & live policy tightening:** Refusals return `403` with `X-BaboJUBot-Refusal` (`destination_not_allowed`, `address_not_allowed`, `not_resolved`, `protocol_not_supported`, `policy_unavailable`) and record activity `외부 연결 거부: <host>:<port>.` followed by the refusal reason and configuration instructions (deduplicated per Run up to 50 entries; retry-recorded if persistence fails). Tightening policy, removing IP exceptions, or transitioning to a closed stage immediately drops newly disallowed open connections (`policy_changed`). Policy or host-address read errors fail closed on new connections (`policy_unavailable`) and narrow re-evaluation on open connections instead of opening access: if the Organization's `Network Allow List` is unreadable → required destinations only; if protected ports are unreadable → block all host ports; if host addresses are unreadable → treat every address as a host address (opening only explicitly listed entry IP exceptions and never opening protected ports anywhere), dropping non-compliant open connections as `policy_unavailable` (checking recorded connected IP without re-resolving DNS). Note: data exfiltration over an explicitly allowed TLS site is not inspected.
  - **Organization tools & Auth Relay (`127.0.0.1:39281` → `tools.sock`):** Relay overwrites Run/Org identity headers; server rejects mismatches with `401` so stolen tokens from other Runs fail. Serves both Organization tools and `/api/relay/<conn>` without exposing any extra host listener.
  - **OpenCode control (`inbound.sock`):** Image entrypoint connects OpenCode's container server (`0.0.0.0:4096`) outbound to `inbound.sock`; server bridges a host loopback ephemeral port authenticated with a per-run password.
  - **Teardown order:** The server never opens the relay before attaching policy or after closing it (so the Run does not start), stops the container if opening the relay fails, and runs health-check/probe containers through the exact same lifecycle. On exit/cancel (protocol stop → `2s` → `TERM` → `2s` → `KILL`), closes the Relay **first** (severing all external and tool sockets immediately), then removes the container and verifies removal. Failures to remove log to server logs; next server startup cleans up containers matching this product folder's `babojubot.owner` label and tells the Owner about any it cannot remove ([Notices](#notices-for-what-is-left)). Never falls back to bridge/host networking.

### Probe Verification, Image Build, and Platform Constraints

- **Fail-closed safety probe:** Runs on toggle enable, server boot, Global Settings open, and `다시 확인` (Runs waiting on an active probe show activity `격리 실행 환경이 안전한지 확인하고 있습니다.`):
  1. Verifies local Linux Docker Engine (rejects non-unix `DOCKER_HOST`, Docker Desktop, rootless, Windows engine) and runner image label `babojubot.runner=2`.
  2. Launches a probe container with Run flags/relay verifying: no non-loopback network interfaces; Owner API and DB ports unreachable directly on `127.0.0.1` and host IPs; Relay refuses those ports with `403` + `address_not_allowed` even when listed (`502` counts as open!); positive controls confirm tools reachability via Relay and proxy env setup.
  3. Any open boundary marks all real connections `준비안됨` (`격리 경계 열림`). Missing Docker/image, failed positive controls, inconclusive/uncompleted sub-checks (direct timeout >3s or unexpected error, wrong refusal reason, relay/tools error or >5s timeout), or >60s overall timeout mark `준비안됨` (`격리 환경 없음`). Inconclusive checks never count as "blocked"; connection readiness timeout (30s) starts after probe finishes. Failed probes abort Runs without falling back to the host.
- **Image build & env:** Build with `pnpm runner:build` (`docker/runner`: Node 24, git, Python, base tools, Claude Code, Codex, OpenCode `2.x` via `OPENCODE_VERSION` default `2.2.5`, `entry.sh`, `relay.mjs`; optional `--build-arg ANTIGRAVITY_INSTALL="<cmd>"`). Env vars: `BABOJUBOT_DOCKER_COMMAND`, `BABOJUBOT_CONTAINER_IMAGE` (default `babojubot-runner`), `BABOJUBOT_MODEL_DESTINATIONS` (JSON array, e.g., `[{"host":"models.lan","port":8000,"addresses":["10.0.0.5"]}]`). Legacy `BABOJUBOT_CONTAINER_NETWORK` and bridge network `babojubot` are unused and can be deleted (`docker network rm babojubot`).
- **Platform constraints:** Supported on local Linux Docker Engine only. Windows does not support Docker isolation (gate immediately reports `격리 환경 없음`). Artifact-read folder pinning is also incomplete on Windows because Windows tracks working directories by path string and Node lacks directory-handle-relative opens; supporting Windows isolation requires a handle-based opener such as Go `os.Root`. Docker Desktop, rootless, and remote daemons fail safety probe as `격리 환경 없음`. Running the server as `root` runs containers with root `uid` (still with all capabilities dropped). Readiness checks and model listing run on the host CLI.

### Auth Relay

Containers never receive host login originals or secret env vars. Instead, each Run receives an ephemeral per-run grant token and sends model traffic to `/api/relay/<conn>` over its `tools.sock` (`http://127.0.0.1:39281`).

```text
Container CLI ──(per-run grant)──> /api/relay/<conn> (via tools.sock)
   │
   ├─ [1. Verify Grant]   Bearer / x-api-key / x-goog-api-key (12h max, in-memory) ──> 401 if invalid/revoked
   ├─ [2. Allowlist]      Connection-specific method + path only                   ──> 403 otherwise
   ├─ [3. Forward]        Strip client auth/cookies/account/relay headers,
   │                      inject host credential, request identity encoding,
   │                      block 3xx/compressed/secret-echo headers (502),
   │                      abort stream before echoing secret bytes (credential_echoed)
   ├─ [4. Revoke]         Immediate revocation + stream abort on Run cancel or end
   └─ [5. Upstream 401]   Revoke ALL grants for connection, fail Run, lock connection
                          as 준비안됨 (인증 중계 실패) until a different login is read
```

1. **Grant check:** Locates the relay-issued grant across `Authorization: Bearer`, `x-api-key`, and `x-goog-api-key` (two distinct grants → `401`), verifying connection/org/Run match, non-revocation, and `12h` max TTL. Grants live in memory only (cleared on restart); request `Host`, org ID, and account headers are ignored.
2. **Operation allowlist:** Permits only per-connection allowed methods/paths (others → `403`). Paths using public keys (OpenCode Zen) skip reading host credentials.
3. **Forwarding & anti-exfiltration:** Strips client auth, cookies, relay identity headers (`x-babojubot-relay-*`), and per-connection account headers (e.g., Codex `chatgpt-account-id`), injects host credentials, and forwards to a fixed upstream. Strips response cookies, blocks redirects (`3xx` → `502`), requests uncompressed responses (`502` if compressed or if response headers echo injected secrets), and scans response streams with a small tail buffer to cut the stream *before* secret bytes pass (`credential_echoed` in server logs; encoded/truncated echoes are not caught). Abrupt upstream disconnects or HTTP parse errors abort the client socket instead of forwarding partial payloads.
4. **Revocation:** Cancelling or finishing a Run immediately revokes its grant and terminates in-flight streams.
5. **Failure lockout:** Unreadable/malformed host credentials (e.g., embedded newlines) or an upstream `401` on a valid grant revokes all active grants for that connection, fails in-flight Runs, and locks the connection as `준비안됨` (`인증 중계 실패`) without retrying the failed request. Unlocking requires `다시 확인` reading a *different* secret value (same login stays locked; for Codex and Antigravity, reads whichever slot host Runs read—on symlink-restricted hosts, re-logging in at the connection slot drives recovery).

- **Unsupported & residual login checks:** When `격리 실행` is enabled, any connection lacking an auth relay or not verified with an existing subscription reports `준비안됨` (`격리 실행 미지원`) and never passes raw credentials, falls back to the host, or routes through another billing path. Isolated Runs also refuse to start if host-style credentials remain in the org product folder (regular `config/.credentials.json`, `auth.json`, Antigravity token file, OpenCode DB `credential`/`account`/`control_account` rows or legacy `auth.json`, oversized >512 MiB DB, non-regular file, or escaping symlink). Valid host symlinks to the login slot and dummy placeholders are allowed; unreadable/unknown paths fail closed.

| Connection | Relay Mechanism | Isolation Support |
| --- | --- | --- |
| Claude | Official gateway path: `ANTHROPIC_BASE_URL` = relay, `CLAUDE_CODE_OAUTH_TOKEN` = grant. Allows only `POST /v1/messages` and `/v1/messages/count_tokens`, injecting setup-token (no refresh). `_PASS_ENV` vars like `ANTHROPIC_API_KEY` are never passed. | Supported. Verified end-to-end (real container → relay → Anthropic) on a Claude Code login Team subscription; the product connection's setup-token account (which the relay injects) was not verified due to subscription quota limits. |
| Codex | Custom provider (`requires_openai_auth`) via `-c` pointing `base_url` and `chatgpt_base_url` at relay; mounts RO dummy `auth.json` (grant only) over an inert placeholder in org folder. Allows `POST /responses` and `GET /models`, injecting host access token + account ID; `CODEX_REFRESH_TOKEN_URL_OVERRIDE` is blocked. | Supported (verified end-to-end with real container + ChatGPT subscription on `0.167.0`). |
| OpenCode | Injects `baseURL` = relay and grant via `OPENCODE_CONFIG_CONTENT` (never stored in org DB); policy blocks other model vendors. Injects Go key (`Authorization` for OpenAI, `x-api-key` for Anthropic); uses public key without host creds for Zen free models. Google-family Go models lack a route and fail. | Supported for Go (OpenAI/Anthropic, verified end-to-end on `2.2.6`); Zen free models verified for route only (host IP free quota); Google-family Go unsupported. |
| Antigravity | Points `agy acp` `CLOUD_CODE_URL` at relay with RO dummy login file like Codex. Allows only fixed `v1internal:*` methods with host access token. Pre-run Google auth check (`www.googleapis.com`) and telemetry are blocked, which `agy acp` tolerates. | Supported (verified end-to-end with real container + Google account `daily-cloudcode-pa` on `1.5.4`). |
| Kiro CLI, Grok Build, Cursor Agent | None. | Unsupported (`준비안됨`, `격리 실행 미지원`; never falls back to host or another billing path). |

- **Credential refresh:** Claude setup-tokens and OpenCode Go keys do not rotate. For rotating logins (Codex: within 10m of access-token expiry or ~8 days since last refresh; Antigravity: within 10m of expiry), Auth Relay refreshes on the host via the official CLI (`codex app-server` `account/read` + `refreshToken`, or `agy models`), which writes the refreshed credential through the connection symlink to the original slot—or directly to the regular file in the connection slot on symlink-restricted hosts (verified by source for Codex and by execution on `agy 1.5.9`). Refreshes serialize per connection so concurrent requests await one refresh, then re-read the updated slot. Still-expiring credentials trigger the failure lockout above. Concurrent refresh with an unisolated Run can race and require re-login.
- Per-run grant tokens authorize allowed relay calls during the Run and must be treated as sensitive.

## Sessions and Cleanup

### Codex Connection Handling

- Model listing, Runs, and login refresh share `codex-connection.ts`, which sits on the same JSON-RPC connection as the ACP providers (`json-rpc-connection.ts`); pending requests stay bound to one process and never retry silently.
- Timeouts: general request `120s` (fails Run), steering `10s`, full model listing `60s` (a list missing a page fails as a whole), full login refresh `60s` (overall deadlines do not reset per page/step).
- If steering times out without ACK, reads transcript (`thread/read` with turns) once under a `10s` cap: matching user-message `clientId` confirms delivery; absence or read error reports unknown delivery while the Run continues (explicit rejection or disconnect skips transcript check). When this side closes the connection, all pending requests fail at once; when the program ends by itself, they fail after its process tree is stopped and its remaining output is processed. When a write fails, that request fails at once, no further request is sent, and requests already sent wait for their answer or the exit. The Run returns only after process, container, relay, and grant cleanup finishes.

### Run Launch, Cancellation, Recovery, and Background Tasks

- **Common launch & teardown (`launch.ts` `launchTree`):** Every Run spawns via `launchTree`, which pairs spawn with `stop()`. Cancel sequence: protocol abort (or `SIGINT`) → close stdin → `2s` → `stop()` via [Supervisor](#supervisor) (Linux/macOS process group `TERM` → `2s` → `KILL` + [new-session sweep](#linux-and-macos-new-session-cleanup); Windows Job Object teardown). Teardown skips if the process already exited. After exit, closes Relay first, calls `stop()` on any remaining tree, drains stdout, then waits for the frames received so far to be handled. Relay close, the drain and the frames each get at most `10s`; past it the Run fails with that cause and goes on to the next step, so a Relay that does not close never keeps the tree running. Frames left at the limit are dropped. A launch that fails after the Relay opened closes it. If full tree termination cannot be confirmed, releases the Agent slot, retains the process record for next startup, and tells the Owner about the programs confirmed to be left ([Notices](#notices-for-what-is-left)). Short commands use the same teardown through `runTree`, which gives no answer unless the whole tree is confirmed ended. Read-only queries (probes, org-folder reads) use `runForAnswer`: once the command itself ended and its output closed, programs left outside its process group do not discard its answer, and what is left is handed on separately. For Runs, once a final result is received, it is used regardless of exit code and unknown output is skipped. Non-tree short commands (`pg_ctl`) enforce hard deadlines via `@babojubot/process` `bounded-command.ts`.
- **Restart recovery (`providers/<conn>/processes`):** Each Run has one record, stored outside Agent-writable org folders and named after the Run's marker, which no other Run has. It holds that marker and identifies the Run's Supervisor by PID, exact start time and boot ID, as the Supervisor told them in its first message. The server writes the record once, after that message, and asks for the program's start only when the write succeeded. If the write fails, or the Run is stopped before it, the program is never started and the Run fails with `RECORD_UNSAVED` or `STOPPED_BEFORE_START`. A Supervisor that lost its server removes the record itself once it ended its own tree. Startup settles every record that remains, all at the same time, before Run recovery. The state of a record decides how: the first row that fits applies. None of them stops the server from starting.

  | State of the record | A Supervisor is asked (`clean`) | The record | Notice to the Owner | A recheck |
  | --- | --- | --- | --- | --- |
  | It cannot be read, or its form or name is wrong (earlier versions named it after the PID, which is still read) | No | Stays | The record | Judges the file again |
  | It is known to be of another boot, even if the marker or start time is missing | No, its processes are gone | Is removed | None | None |
  | This server wrote it | No, the Run's own stop decides | Is removed once that stop confirmed the end, the output closed, the container is gone and the received frames were handled, else stays | As for a whole record, once that stop failed | Asks a Supervisor about that Run; if that cannot tell what is left, the notice stays |
  | It lacks the marker, start time or boot ID | No, a PID alone proves nothing | Stays | The record | Judges the file again |
  | It is whole | Yes; without an answer the end is not confirmed | Is removed once the end is confirmed, else stays | The programs left that are confirmed to be the Run's; without any, only the log tells | Judges the file again; if that cannot tell what is left, the notice stays |
  | The end is confirmed, but the file could not be removed | Not again | Stays | The record; the Run does not fail for it | Only tries to remove it |

  A removal that fails puts the record in the last row, whichever row it was in. Windows has no boot ID, so there no record is known to be of another boot, and one that lacks only the boot ID is whole.
  - **How a whole record is settled:** The recorded Supervisor gets no signal at first, since it ends its own tree when its server is gone; it is given the `14s` that takes at most. One that still runs has stopped working: Linux and Windows end it through a handle verified against the record, and macOS reports it as left. Then Linux ends the programs that carry the Run's marker, and macOS reports them; on Windows the job object ended them with the Supervisor ([New-Session Cleanup](#linux-and-macos-new-session-cleanup)).
- **Folders a Run uses (`owned-folder.ts`):** Attempt folders, the Antigravity log folder, Relay folders and the copy OpenCode's login state is read from are all made one way. A folder record (`<UUID>.folder` beside the Run records) with the folder's path and whether a container was given it is written first, then the folder is made under a new name; a name already taken is a failure, not another try. The Run record names the folder records the Run uses. Once the folder is removed, so is its record.
  - **Collecting:** A folder that no Run record names is no longer used, because a Run record goes only once the end is confirmed. Startup removes such folders after it settled the Run records and removed leftover containers, and before any Run starts; a recheck that settles a record does the same. A folder a container was given is removed only when startup confirmed that no container is left. While one Run record of a connection cannot be read, all of its folders stay. So does a folder whose record does not name a real folder with a name in this product's form. What stays is logged and tried again at the next start.
  - **Limits:** The end a later start sees is the end of the program tree, so it cannot tell that a program outside the tree still holds such a folder. A folder whose record did not reach the disk before a power loss stays.
- **Background tasks (Claude vs. other CLIs):**
  - Claude closes stdin after the first turn result and stays open until `run_in_background` commands complete or hit timeout (default `30m`, up to `2h` via `timeout`; see [Claude docs](https://code.claude.com/docs/en/headless.md#background-tasks-at-exit)), finishing on the final turn's result (summing tokens per turn, taking final cumulative cost). Waiting emits activity `백그라운드 작업이 끝나기를 기다립니다.`, refuses steering, and cancels cleanly including background commands. Tracks active background tasks via `background_tasks_changed` (ignoring foreground subagents); exiting with tasks still listed fails the Run without saving session (preserving reported turn usage and login diagnostics).
  - Codex, OpenCode, Antigravity, Kiro CLI, Grok Build, and Cursor Agent currently close after the first turn, terminating lingering background commands without waking later. Worker instructions direct Agents to collect results of commands they need within the same Run and note that some Providers terminate the Run at turn end.
- **MCP token delivery & legacy cleanup:** Passes bearer tokens via `0600` temp file (Claude), child env (Codex, OpenCode), or ACP `mcpServers` (Antigravity, Kiro CLI, Grok Build, Cursor Agent)—never CLI args. Antigravity no longer writes `.agents/mcp_config.json` (`agy 1.5.4` appeared not to read it in synthetic checks); startup safely removes only legacy BaboJUBot-marked/temp files via rename-and-verify (`removeConfirmed`), restoring any concurrently replaced user file and logging only status code + quoted filename. Whether a real Antigravity model invokes that MCP tool has not been verified with a real subscription.
- **OpenCode per-run plugin & errors:** Writes a plugin into `OPENCODE_CONFIG_DIR/plugins/` using `ctx.tool.transform` to attach call-identity keys (`params._meta`) without altering inputs, pairing with `babojubot-call-key: required` (verified on `2.2.6` with real CLI + local mock model). On `session.execution.failed` (`2.2.6`), inspects only error kind (`provider.invalid-request`, `provider.auth` → login-required, else unknown) and HTTP status (`100–599`), never forwarding raw upstream bodies/messages or retrying failed requests. Distinct pre/post-launch errors (plugin activation timeout, no usable model, missing requested model ID, malformed JSON/schema/session responses, premature disconnect, HTTP status, `60s` request timeout, server start/relay failure) surface individually rather than collapsing into a generic error.
- **Session fallback & activity:** Failed session resume retries once with a fresh session regardless of CLI phrasing (login rejection is never treated as session failure; Codex `app-server` retries fresh only on explicit resume error responses, not timeout/exit/cancel). Incomplete Runs never erase saved sessions. Public activity never exposes raw model output or private reasoning.
- **Claude `cost-state` accounting:** On exit (including cancel), Claude writes cumulative session cost and tokens to a `cost-state` row in its session log and resumes counting from the last row (verified on `2.1.317`). BaboJUBot reads the last `cost-state` entry before and after each Run (~20–26ms on a 2.7 MB log) to diff incremental cost/tokens on cancelled or resultless Runs without double-counting compaction or prior Runs. If no new `cost-state` row is written (e.g., hard kill), usage falls back to results received so far, or `보고 안 됨` if none; any cost spent after the last result is absent from Claude's cumulative state, so it neither carries into the next Run nor is counted anywhere. Missing/invalid fields become `보고 안 됨` (never zero-filled); unreadable resumed logs set cost to `보고 안 됨` while preserving result tokens.
- **Attempt folder cleanup (`attempt-folder.ts`):** Deletes per-run temp dirs after confirmed process exit (retrying transient Windows locks via `remove-folder.ts`). When process termination is unconfirmed (tree/stdout/container lingers) or a received frame is still being handled, keeps the folder, deletes only credential copies (logging failure if any), and logs folder kind/connection/Run ID/path without file contents or altering the Run outcome. A later start [collects](#run-launch-cancellation-recovery-and-background-tasks) the folder (tokens and grants are already invalid). OpenCode cleans up attempt folders and cancel handlers immediately on server-start failure.
- **Probe cleanup:** Readiness and model-list probes terminate their tree on timeout/cancel (`TERM` → `2s` → `KILL`, up to `10s` drain; immediate teardown once main process exits; fails if stdout stays open >10s). A probe that prints past its output limit gives no answer at all, however it exits: readiness is `check_failed`, the model list fails, and Kiro is not asked again without `--format`. `program_missing` means only that the program itself could not be found; a missing connection folder is `check_failed`.

### Supervisor

All three OSes launch Run processes (plus Docker CLI and probes) through a per-run Rust Supervisor (`packages/process/supervisor`), communicating over a 4th standard handle (`src/protocol.rs`).

```text
Server (Node.js)
   │  4th handle: netstring control protocol ([len]:[bytes],)
   │    -> env <NAME>=<VALUE> / marker <value> / record <path> / start
   │       marker <value> / recorded <pid> <start> / clean
   │       stop <grace ms>
   │    <- babojubot-supervisor <v> <start> <boot>
   │       ok <pid> | failed: <why> | not-started <code>: <why>
   │       exit <code> | exit-signal <name>
   │       ended[ <steps>: <what>]
   │       left-program <place> <pid>[ <name>] ... left <reason>[ <counts>]: <what>
   v
Rust Supervisor (own session; does NOT carry BABOJUBOT_PROCESS_LEASE)
   ├── Linux:   new process group + PR_SET_CHILD_SUBREAPER + PR_SET_PDEATHSIG
   │            + pidfd-verified BABOJUBOT_PROCESS_LEASE sweep
   ├── macOS:   new process group + BABOJUBOT_PROCESS_LEASE search (reports, never signals)
   └── Windows: PROC_THREAD_ATTRIBUTE_JOB_LIST (KILL_ON_JOB_CLOSE, no breakaway)
```

- **Framing & protocol state machine:** Every message is a [netstring](https://cr.yp.to/proto/netstrings.txt) (`[len]:[bytes],`) verified against shared test vectors (`protocol-vectors.txt`) and a single transition table (`protocol-transitions.txt`). Legacy unframed v1/v2 supervisors are rejected. Framing errors, unknown versions, or out-of-order messages distrust and force-kill the Supervisor as a launch failure; Supervisor treats broken pipes as server death and tears down its tree.
- **Control messages:**
  - **Supervisor → server:**
    - `babojubot-supervisor <protocol> <start> <boot>`: written first, before launching the program, reporting this Supervisor's protocol version, its own start time in the system's finest unit (Linux: clock ticks after boot; macOS: microseconds since the epoch; Windows: creation time in 100-nanosecond intervals since 1601), and the system's ID of this boot. `-` stands for a value the system does not have (Windows boot), `-:<code>` for one that could not be read. Restart recovery uses these values to distinguish this Supervisor from another process later.
    - `ok <pid>`: the program is running with process ID `<pid>`.
    - `failed: <why>`: Supervisor setup failed so the program did not run; nothing follows.
    - `not-started <code>: <why>`: the program failed to start (`<code>` is an errno name such as `ENOENT`); nothing follows.
    - `exit <code>` | `exit-signal <name>`: the program ended; descendants it started keep running until `stop`.
    - `ended[ <steps>: <what>]`: reply to `stop` or `clean` that nothing remains (to `stop`, only after the program exits). `<steps>` names, comma-separated, the kinds of steps that failed on the way without changing that result: `CHANNEL_FAILED`, `MESSAGE_REFUSED`, `SIGNAL_REFUSED`, `LOOK_FAILED`.
    - `left <reason>[ <counts>]: <what>`: the reply when the end is not confirmed. `<reason>` is the code of the cause (`Cause::code` in `src/leftover.rs`). `TREE_NOT_ENDED` counts the programs in the process group, those outside it, and those that could not be checked; `UNCHECKED` counts only the last kind.
    - `left-program <group|outside> <pid>[ <name>]`: comes before `left TREE_NOT_ENDED`, one per program confirmed to be the Run's, for the first `16`. `<name>` is the file name of its executable, up to `64` bytes.
    - The server treats an unknown reason or step as a protocol violation. The Supervisor exits right after its reply, with code `3` when the control channel failed or the server broke the protocol.
  - **Server → supervisor:**
    - Before launch: `env <NAME>=<VALUE>`, `marker <VALUE>`, `record <PATH>` (this Run's record, which must come after `marker` and be named after it; the Supervisor removes it only when the server is gone and the tree ended), and `start`. Restart recovery sends `clean` in place of `start`, preceded by both `marker <VALUE>` and `recorded <PID> <START>`.
    - After launch: `stop <grace ms>` (end the tree, report, and exit), `kill-leader` (end only the program itself, as in a crash), and `interrupt` (`SIGINT` to the program's process group; no-op on Windows).
    - Channel EOF (server gone) and malformed messages (server protocol violation) perform the same teardown as `stop` with the default grace (`2s`).
- **Shared protocol test files:** Both the TypeScript reader (`packages/process/src/supervised.ts`) and the Rust reader (`packages/process/supervisor/src/protocol.rs`) read `protocol-vectors.txt` and `protocol-transitions.txt` in tests. Blank lines and `#` lines are skipped; any unrecognized line kind fails the test.
  - **`protocol-vectors.txt`:**
    - `ok <message hex, or - when empty> <encoded hex>`: the message encodes to these bytes and decodes back from them.
    - `bad <code> <encoded hex>`: readers reject these bytes with this refusal code (leading zero, missing `:` or `,`, non-digit length, over the 1 MiB limit, or not UTF-8).
    - `hello <start> <boot> <message hex>`: the Supervisor's first message for these values (`protocol::hello`), which the server parses as the current protocol and the same values (`readSupervisorLine`).
    - `old-hello <message hex>`: a first message of an earlier protocol; the Supervisor never writes it, and the server rejects it as requiring a rebuild.
    - `ended <steps, or - for none> <message hex>` and `left <reason> <message hex>`: the final reply for these steps or this reason (`leftover::end_messages`), which the server reads back as the same; both sides check that every reason has a row.
    - `left-program <place> <pid> <name hex, or - for none> <message hex>`: one program the reply names.
  - **`protocol-transitions.txt`:**
    - `transition <phase> <event> <next phase>`: the messages each phase accepts from the Supervisor and the resulting phase. Event `stop` is the server's stop request, and `clean` is restart recovery's request in place of `start` (no program runs; only the stop reply follows). Anything absent from the table breaks the protocol.
    - `accept|reject <event> ...`: whether the table accepts or rejects a complete sequence from the first phase (`hello`).
    - At runtime, the product TypeScript reader follows only this table; Rust tests check that Supervisor output conforms to it, and both sides verify the sequence lines.
- **Pre-launch markers:** Server sends `env NAME=VALUE`, `marker <lease>`, and `start` over the pipe. Inherited leases not matching `randomUUID` format are refused; Supervisor rejects blank/NUL entries and injects markers into the child only—never itself, so marker sweeps never hit the Supervisor.
- **Stop & clean-only modes:** `stop` (or broken control pipe, or `SIGTERM`/`SIGINT`/`SIGHUP` on Linux/macOS) tears down the tree and reports `ended` strictly after child exit, or `left` with what remains; Supervisor runs in its own session so terminal `Ctrl-C` to the server group does not kill it. Restart recovery sends `clean` instead of `start` to settle what an earlier Run left without launching a process. A Supervisor whose program's start is unknown is never reported as ended. All steps of one stop share a single deadline: its grace, plus `10s` for the tree's end, plus `2s` for the recheck of programs that could not be checked (`14s` with the default grace). A step reached after it looks once and waits for nothing.
- **OS tree ownership:**
  - **Linux & macOS:** Spawns child in a new process group and delays reaping the leader until the final kill signal so PID/PGID cannot be recycled (Buck2/Bazel pattern). Sends `TERM` → grace (`2s`) → `KILL`, polling up to `10s` until empty (treating Linux processes with zombie main thread + live worker threads as still alive via `proc-stat.ts`).
  - **Linux subreaper:** Supervisor acts as subreaper (`PR_SET_PDEATHSIG` on child), reaping exited orphans immediately while holding live orphans (including new-session descendants) and killing them repeatedly during `KILL`, preventing PID reuse even if marker sweep misses. Marker sweep remains a second layer for subreaper/PID-namespace escapes.
  - **Windows:** Atomically assigns child to a no-breakaway `KILL_ON_JOB_CLOSE` Job Object via `PROC_THREAD_ATTRIBUTE_JOB_LIST`. Closing the Supervisor (or parent server Job Object on crash) terminates the entire Job; `stop` terminates the Job and polls up to `10s` for `0` processes.
- **Handles & executable resolution:** Child inherits only stdin/stdout/stderr (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST` on Windows), never the control pipe; Supervisor closes its own stdio copies (redirected to `/dev/null` on Linux/macOS) so stdout closes immediately on tree exit. Linux/macOS resolve via `PATH`; Windows passes `cross-spawn`-resolved command/args (including `.cmd` via `cmd.exe`), failing `ENOENT` pre-Supervisor if missing.
- **Startup self-test & build:** Server boot runs `/bin/sh -c 'exit 7'` (`cmd /c exit 7` on Windows) through `supervised.ts` under a `15s` cap (without passing inherited outer leases), verifying `version → ok → exit 7 → stop → ended → clean exit + pipe close`. A reply of `left UNCHECKED` to that `stop` passes too: the test program starts nothing, so a program that could not be checked is not its own. Missing binary, mismatched protocol, or self-test failure allows the server to boot while logging the error, telling the Owner ([Notices](#notices-for-what-is-left)), and failing all subsequent Runs with the exact missing-prerequisite reason (there is no direct Node.js spawn fallback). A recheck prepares the Supervisor again, so a rebuild needs no server restart. Built from checkout at `packages/process/supervisor/target/<target>/release/` (Linux static musl; untracked in Git).
- **CI coverage:** All three OSes test `TERM`-ignoring children, leader-exits-first orphans, sibling-tree isolation, forced-kill cleanup, stdout closure while Supervisor lives, missing/unprepared refusal (plus protocol mismatch on Linux/macOS), and Windows `.cmd`/PATH args (`launch.test.ts`, `launch-stop.test.ts`, `process-windows.test.ts`). Untested: stock Windows 10/11 antivirus (Defender/Smart App Control) and unsigned-binary execution policies.

### Linux and macOS New-Session Cleanup

`Claude Code`, `Codex`, and `Antigravity` launch shell commands in new sessions/process groups that escape PGID cleanup if the CLI dies abruptly (`SIGKILL`, OOM, crash). Each Run injects a unique `BABOJUBOT_PROCESS_LEASE=<lease>` inherited by all descendants (nested `launchTree` calls preserve outer leases and add `BABOJUBOT_PROCESS_LEASE_1`, etc.). Supervisor (`packages/process/supervisor/src/marked.rs`) searches the whole system for it—the server only generates and passes the lease. Linux ends what it finds; macOS only reports it.

- **Triggers:** Every Run teardown (normal exit, crash, cancel), broken control pipe, and post-crash recovery (`clean` via `cleanThroughSupervisor`). Unused for containers (deleted via Docker) and Windows (Job Object).
- **Matching:** Exact env-entry match on `BABOJUBOT_PROCESS_LEASE` or `BABOJUBOT_PROCESS_LEASE_<n>` via `/proc/<pid>/environ` (Linux) or `KERN_PROCARGS2` env section (macOS). Ignores argv, other variables, other Runs, Supervisor itself, and untagged processes (e.g., embedded DB). Never matches by process name, command line, or port.
- **Safe signaling:** A signal goes only to a process that is held, so its number cannot have been given to another. Linux opens a `pidfd` (Linux 5.3+) before reading environ and signals strictly through that handle. macOS has no such handle: Supervisor signals only the program it launched and has not reaped, with its process group, and no program found by marker or record.
- **Stages & tracking:** Linux follows `TERM` → `2s` → `KILL` alongside PGID/orphans, killing newly discovered tagged processes during the `10s` drain. macOS watches tagged processes for `2s` after the process group is empty, since they may end by themselves, and then reports those that remain. Once tagged, a process remains tracked by handle (Linux) or `(pid, start_time)` (macOS) until confirmed exited (unreadable liveness stays tracked as unverifiable without signaling).
- **Unverifiable processes:** Only a fully read environment lacking the lease proves "untagged". Unreadable environments (non-dumpable `gpg-agent`/`ssh-agent`, restricted macOS binaries, empty Linux `/proc` environ during `exec` where `env_end == 0` or zombie-leader multi-thread processes—double-checked via stat→environ→stat confirming stable non-zero `env_end`; malformed/empty macOS `KERN_PROCARGS2` double-checked for non-restricted status) are **not** killed and mark cleanup unverifiable **if** owned by the same user, still alive, created after the Run's Supervisor started, and (on Linux) in the same cgroup. Pre-existing processes and other cgroups (desktop apps, systemd services) are ignored; macOS inspects `sysctl(KERN_PROC_PID)` for start time/uid/state. Re-checks during a `2s` post-tree grace window so transient `ssh`-like commands clear and newly readable tagged processes are treated as tagged.
- **Failure & limits:** When the end is not confirmed, the Agent slot is released and the process record stays for next startup. Programs confirmed to be the Run's are shown to the Owner ([Notices](#notices-for-what-is-left)); scan errors and unverifiable processes alone go to server logs. *Limits:* Processes that deliberately unset the lease escape detection; unrelated unreadable same-cgroup processes that outlive the Run cause cleanup-failure log lines until they exit; restarting the server in a different cgroup hides prior-cgroup unreadable processes.

### Notices for What Is Left

One in-memory list per server process (`cleanup-list.ts`) holds what a person must settle. Screen behavior is in [current-implementation.md](current-implementation.md#what-is-left-to-settle).

- **What is listed:** Programs confirmed to be an ended Run's, a Supervisor that cannot be used, process records in the states the [Restart recovery table](#run-launch-cancellation-recovery-and-background-tasks) names, and containers of earlier Runs that could not be removed. Programs that only *may* be a Run's are logged, not listed.
- **What a recheck does:** It checks every entry again; that table says how for records and Runs. An entry leaves once it is settled, or once no program confirmed to be the Run's is left. In the second case the record stays and later rechecks still include it. A recheck that could not look keeps the entry as it was. Notices never block a new Run.
- **Limits:** What a query without a record left is forgotten when the server restarts. Whether a CLI left on macOS after its server and Supervisor both died ends by itself once its input closes has not been verified.

## Claude Pre-Compaction

- Configured via Global Settings (saved alongside existing settings): token threshold (default `400,000`, range `50,000–1,000,000`) and cache TTL ratio (default `90%`, range `50–95%`). Schedules from last main-session input size, timestamp, and cache creation TTL (default `1h` if unknown) read from product transcripts; never guesses when metadata is absent.
- Normal Run start cancels a pending compaction for that session. Compaction and Runs are mutually exclusive per Agent (compacting any session delays other Tasks for that Agent; multiple session compactions serialize). Uncancellable from UI, so capped at `15m`. Counts toward connection concurrency limits. Permitted while paused; skipped for aborted/completed Organizations. On restart, re-evaluates non-expired schedules, drops expired ones, and never auto-resends in-flight compactions with unknown outcomes.
- Resumes the exact session with saved Model, instructions, and workspace, offering the same MCP list backed by a maintenance token that rejects every tool call. Creates no Run, Event, or Activity entry. Requires confirmed compact boundary, success result, and matching session ID; a confirmed success still persists even if a stop signal arrives afterward.
- *Cost characteristic:* Measured on Claude Code `2.1.317` (Haiku 4.5), compaction + continuation saved ~37% at API rates vs. an uncompacted control (estimated API cost, not subscription quota). Because Claude Code places the tool step before the final reply after the cache breakpoint (reading it uncached—e.g., 21% cache hit on a ~92k-token tool step), savings vary by trailing tool size, but worst-case remains cheaper than rewriting the full prompt after cache expiry.

## Manual Live Tests and Replay Verification

Run manually **only** when real model calls are authorized (never run in CI). Each smoke run times out at `60s` inside an isolated temporary Organization, requesting one `get_run_context` call and a one-line `OK` reply via `send_message`. Claude uses Haiku, OpenCode picks a free model, and Codex/Antigravity/Kiro CLI/Grok Build/Cursor Agent require setting `BABOJUBOT_SMOKE_MODEL` to the cheapest available Model ID on the account:

```bash
BABOJUBOT_HOME="$product_root" node scripts/provider-smoke.mjs claude --allow-live
# Also accepts: codex, opencode, antigravity, kiro, grok, cursor
# Optional: BABOJUBOT_CODEX_MODE=exec
# Required for codex/antigravity/kiro/grok/cursor: BABOJUBOT_SMOKE_MODEL=<cheapest-model-id>
```

- For multi-scene live verification (45s background command, session resume, steering, cancel, session failure, compaction), run `node scripts/provider-live.mjs <conn> --allow-live` (`--record` saves raw recordings outside Git). `--scenes=a,b` validates scene names and connection capabilities before invoking any model and succeeds only when every selected scene passes all assertions. Once a scene ends with an error, including at its scene deadline, the remaining selected scenes are not started and are reported as not run (`PREVIOUS_SCENE_FAILED`), because work the failed scene started on the server could otherwise run into the next scene (`scripts/live/provider-scenes.mjs`).
- Automated tests use **synthetic** CLI/HTTP/SSE peers under `packages/runtime/test-fixtures` (never raw recordings); see [test-fixtures README](../packages/runtime/test-fixtures/README.md).

### Verifying a New OpenCode Version

CI tests the real OpenCode CLI against a local fake model on two required versions: `tests / opencode` (oldest supported baseline `2.2.6`) and `tests / opencode newest` (latest verified stable), configured by `env.OPENCODE_VERSION` in `.github/workflows/scaffold.yml` (product code never branches on version). No live model calls or logins occur. To verify and bump to a new stable release:

1. Download the platform archive (e.g., `opencode-linux-x64.tar.gz`) from [OpenCode Releases](https://github.com/anomalyco/opencode/releases) into a fresh empty folder, verify `<dir>/opencode --version`, and read the release's *Upgrade notes* for server/SDK behavior changes.
2. In a checkout with Supervisor built, run:
   ```bash
   BABOJUBOT_TEST_OPENCODE=<dir>/opencode pnpm --filter @babojubot/server exec vitest run --config vitest.opencode.config.ts
   ```
   Confirm `Tests 3 passed (3)` with zero skipped tests.
3. Open a PR bumping `OPENCODE_VERSION` in `test-opencode-newest` and updating the verified version table above; verify CI `Check test counts` reports `3` executed and `3` passed for `server-opencode`. On failure, file a product-fix issue without bumping the version.

## Live Model Chaos Verification

Repeatedly verifies product invariants (cancellation, server `SIGKILL`, concurrency limits, steering, session resume) under live OpenCode Runs. Run manually only when live calls are authorized; CI rejects execution even with `--allow-live`.

```bash
node scripts/chaos-live.mjs --allow-live                 # all scenes
node scripts/chaos-live.mjs --allow-live --scenes=a,b    # selected scenes
```

| Scene | Invariants Verified |
| --- | --- |
| `a` In-run cancel | Cancelled Run token rejected, next Run waits for process cleanup, cancelled input never re-delivered. |
| `d` Cross-org concurrency cap | At cap `2`, 3 requesting Organizations never exceed 2 active Runs; queued requests start once a slot frees (`not_run` if cap never saturated). |
| `e` In-run message delivery | Accepted steer applies only to active Run (no extra Run); real and injected declines fall back to next Run. |
| `f` Session resume & switch | Resumes across same connection/instructions; switching to fake and back starts a fresh session (model-only switch verified on fake connection). |
| `b` Post-`SIGKILL` recovery | After server `SIGKILL` and restart on same home/DB: prior Run ends `server_restart` once, Wake re-queues once, orphan process cleaned up. |
| `c` Idempotency across restart | Same call key under new Run token replays first result (no extra effect/Event/Wake); mismatched input/tool returns `409`; old token rejected. |
| `g` (optional) `SIGKILL` mid-steer | Post-recovery Run delivers message (`not_run` if kill missed the post-accept/pre-result window). |

- **Isolation & free-model gate:** Executes basic → `SIGKILL` → optional scenes, each using a fresh temp product home and loopback child server on an ephemeral port (temp DB for basic scenes; disposable embedded DB for restart scenes). Creation Wakes run on fake Provider, `Heartbeat` is disabled, then Lead switches to OpenCode using free-model auto-selection only (`BABOJUBOT_CHAOS_MODEL` and `BABOJUBOT_CHAOS_ALT_MODEL` are rejected to guarantee free usage). Before any scene, a separate program checks for a free model; its temp home is removed only once that program's whole tree ended and its output closed. An in-server gate verifies free-model availability via readiness check (cached `60s`) before every live launch; login-required models are unsupported.
- **Clean env:** Child processes inherit only `PATH`, network, certificate, locale, and temp vars (never `_PASS_ENV`, `_COMMAND`, API keys, or external DB URLs).
- **Budgets & artifacts:**
  - Caps: `BABOJUBOT_CHAOS_MAX_LIVE_RUNS` (`1–24`, default `24`), per-scene cap (`10` for `d`, `4` for others), `35m` overall (reserving `90s` for final cleanup), `480s` per scene, `≤90s` test commands (enforced in-server pre-launch, counting recovery/retry Runs). `200,000` input tokens is an advisory marker in results.
  - Per-run tokens write to a `0600` temp file solely for restart idempotency replay (no Owner API exposes tokens).
  - Results write to `chaos/<timestamp>/results.json` (`0600`) inside the Git-ignored local workspace folder, recording only verdicts, sources (`live`/`fake`/`injected`), Event kinds/counts, statuses, durations, Run counts, token counts, and structured failure records (codes, cleanup steps, cause codes, process IDs, server exit states)—scanning for leaked secrets/raw message fields before writing (redacting and failing the run if found).
  - Exit codes: `0` all pass, `1` fail, `2` invalid args/live disallowed, `3` `not_run` scenes present, `130` `Ctrl-C`. Every exit path cleans up servers, embedded DBs, leftover CLI processes, and temp homes (failing the scene if cleanup fails; retaining the temp home with terminal notice if unverifiable process or folder records remain so the Owner can inspect).
  - `not_run` verdicts indicate model non-compliance or budget/time exhaustion; missed product obligations (e.g., failing to launch a queued Wake or deliver a recovered message in time) fail the run.
- **Automated harness test (`apps/server/test/chaos-harness.test.mjs`):** Exercises the same runner against fake connections (no real models) covering gating, budgets, verdicts, secret-leak checks, and `SIGKILL`/timeout/interrupt cleanup with the tool's default limits (the scene that must time out reads its limits on a test clock), run in CI as the dedicated `server-chaos` suite (up to 3 server launches per scene).
