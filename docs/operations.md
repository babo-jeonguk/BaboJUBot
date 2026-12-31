# Server Operations

How to shut down the server, recover interrupted work and interpret cleanup warnings.

## Server Shutdown and Data Directory

- **Graceful shutdown:** Triggered by `SIGINT`, `SIGTERM`, `SIGHUP`, parent IPC message `{ type: "babojubot:stop" }` ([stop-request.ts](../apps/server/src/stop-request.ts), used by E2E; answered with `{ type: "babojubot:stop-received" }`), or parent IPC disconnect.
  - Stops accepting new connections, drains all accepted HTTP requests and server-initiated DB work (even if clients disconnect), then closes DB. Requests accepted mid-shutdown complete and close their connection.
  - Work whose result was already decided (an isolation or readiness check past its limit, cleanup of a run that never launched) is not waited for by the step that started it. Readiness checks are told to stop when shutdown starts; isolation checks when the isolation gate closes, after the runs have ended. Shutdown waits for its end last, up to 5 seconds or a third of the shutdown timeout counted from the start of shutdown, whichever is shorter; what is still running is reported once as `server.late-work-left` and does not change the exit code.
  - Exceeding `BABOJUBOT_SHUTDOWN_TIMEOUT_MS` (default `30s`) logs stalled components and pending requests to stderr and exits non-zero. Container/service stop timeouts (Docker, Kubernetes, systemd) should exceed this value.
- **Startup failure handling:** Preserves the root startup error (logging subsequent DB/embedded-Postgres cleanup errors separately to stderr). If failure occurs after listening starts, rejects only after closing opened resources; if cleanup also fails, rejects with `FailedStartCleanup` carrying both cause and `stopFailure` codes (and logs both if a stop request arrived mid-startup). Embedded Postgres stops at most once.
- **Embedded Postgres:** Runs under the [Supervisor](providers.md#supervisor); without the supervisor the server refuses to start before touching the data folder (an external Postgres needs none). When the server ends without closing Postgres (killed, crashed, or past its shutdown deadline), the supervisor shuts Postgres down on Linux and macOS. On Windows the supervisor and Postgres end with the server, so the next startup recovers from the write-ahead log. A startup waits for an earlier Postgres, and the supervisor that is stopping it, to let go of the folder; if something still holds it after that, or whether something does cannot be read, or Postgres itself refuses because of its lock file or shared memory, the startup stops nothing, refuses to start, and asks the user to check whether another instance uses the folder. A Postgres that ends by itself while the server runs is reported once and not restarted. A new cluster is created in a sibling folder and moved into the data folder only after its creation has ended successfully; when that end cannot be confirmed (such as after a time limit), the sibling folder is left in place. A data folder that holds content but no cluster is refused, and nothing in it is deleted. A temporary cluster's folder is deleted only after nothing is seen to hold it any more; when that cannot be seen, the folder and its owner record are left and the next start of a temporary cluster looks again. A folder with no evidence to look at (left by an earlier version, or made where `mkfifo` is missing) stays until someone deletes it. A persistent folder that lost this evidence (its `<data folder>.owner` was deleted) gets it back when the Postgres this server started there has been stopped. Ephemeral test/E2E embedded instances disable `fsync`; persistent DBs keep `fsync` enabled.
- **Workspace identity marker:** `organizations/<org-id>/workspace-identity.json` stores the Organization ID. Missing or mismatched markers halt Runs and Artifact reads with an explicit error; move or restore this file alongside data folders. Legacy Organizations write it once on first Run.

## Restart recovery

```text
Server stop ──┬─ graceful ──> persist interrupted Runs ────────┐
              └─ crash ─────> finalize leftovers on startup ──┤
                                                             v
                                              return Wakes to pending
                                                             |
                                                             v
                                                new Run and token
```

- Runs active when the server stops terminate as `서버 재시작` and return their admitted Wakes to pending for delivery to a new Run with a new token.
- Graceful shutdown cancels Providers and persists `서버 재시작` immediately; after a crash, startup finalizes every leftover Run (termination + Wake restoration + Event) in one transaction per Run **before** invoking any Provider, notifying Events and nudging Agents only after all leftover Runs are recorded (so Owner Messages arriving during recovery wait until recovery finishes).
- If recovery persistence fails mid-way, server startup aborts without starting any Runs; the next startup finalizes only remaining Runs. Already-finished Run details preserve their original Wakes. Runs with an existing Owner cancel request terminate as `취소됨` without re-delivering inputs.

### What Is Left to Settle

- Global Settings › `실행 환경` lists, under `해결이 필요한 항목`, what the server could not settle by itself and what the Owner can do about it: programs still running after their Run ended, a Supervisor that cannot start Runs, process records that cannot be read, judged or removed, and Docker containers that could not be removed. Which cases are listed is defined in [providers.md](providers.md#notices-for-what-is-left).
- The settings button in the rail carries the number of items in its badge and its accessible name; it shows `!` when the settings could not be loaded. Changes reach every open dashboard through `settings_changed`.
- `다시 확인` (`POST /api/providers/cleanup/recheck`) checks every item again and first tries to finish the cleanup. Only a check that could look removes an item ([when](providers.md#notices-for-what-is-left)); there is no control to dismiss one. The response holds the current settings and the IDs of items that could not be confirmed (`unconfirmed`), so the screen tells apart an item that is still left from one that could not be checked. Requests made during a check share its result.
- Items do not block new Runs. They are held in memory: after a restart, items backed by a record, a container or the Supervisor are found again.

## Guarantees and Unverified Scope

- **Local trusted Owner API:** No authentication; server and DB bind loopback by default. The server answers `403` before reading anything, on every path and upgrade, unless `Host` is a loopback name (any port), the address that received the connection, or an entry of `BABOJUBOT_PUBLIC_ORIGINS`, and any `Origin` is that same origin. API paths carry the code `forbidden`; screens say which setting to change. This refuses other websites open in the Owner's browser, not other programs, which can send any header. Without `격리 실행`, Agents run under the server's OS account and OS permissions do not block Agents from mutating peer folders, workspace markers, or host loopback APIs/DBs.
- For real Runs, check [isolation support](providers.md#isolated-execution), [per-Organization folders](providers.md#per-organization-product-folders) and [authentication relay recovery](providers.md#auth-relay) before choosing a connection.
- **Platform limits**
  - Hidden token entry during product login is tested on real POSIX TTYs only (not Windows ConPTY).
  - Standard-privilege Windows embedded DB and console `Ctrl+C` shutdown are untested (Windows CI verifies parent IPC stop-message shutdown and E2E; simultaneous parent+server hard kill leaves orphan Postgres for next startup). macOS does not run entrypoint shutdown or E2E in CI.
  - Supervisor finds new-session and escaped descendants via the Run marker env var. It ends them on Linux; on macOS it signals none of them and the Owner is told instead ([What Is Left to Settle](#what-is-left-to-settle)). Processes that deliberately strip the marker escape detection. Unreadable same-user processes created during the Run in the same cgroup (or time window on macOS) are logged as cleanup failures without being ended or shown, and unrelated ones can cause such log lines — see [providers.md](providers.md#linux-and-macos-new-session-cleanup).
