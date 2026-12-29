# Heartbeat, Memory and Server Restart Recovery

Integration tests: [heartbeat API](../../../apps/server/test/heartbeat.test.ts), [memory API](../../../apps/server/test/memory.test.ts), [recovery API](../../../apps/server/test/recovery.test.ts), [heartbeat E2E](../../../apps/web/e2e/heartbeat.spec.ts).

| Task / Symptom | Entrypoints | Tests |
| --- | --- | --- |
| Heartbeat config, wake reason, Events, end reason `server_restart` | [contracts/heartbeat.ts](../../../packages/contracts/src/heartbeat.ts), contracts/run.ts `runEndReasonSchema`, event.ts | heartbeat API |
| Config change plan and overdue heartbeat handling | [core/heartbeat.ts](../../../packages/core/src/heartbeat.ts) `planHeartbeatChange` · `planHeartbeat` | [core](../../../packages/core/src/heartbeat.test.ts) |
| Config persistence and scheduled heartbeat wakes | [db/heartbeat.ts](../../../packages/db/src/heartbeat.ts) `updateHeartbeat` · `runDueHeartbeats` | heartbeat API |
| Default Role interval | harness roles/lead/role.json · roles/researcher/role.json `heartbeatMinutes` → server/harness.ts `loadHarnessLibrary` → core/organization.ts `planOrganizationCreation`, core/worker.ts `planWorker` | heartbeat API |
| Scheduler lifecycle, config API, coalesced periodic checks (heartbeat & compaction) | [server/heartbeat.ts](../../../apps/server/src/heartbeat.ts) `HeartbeatScheduler`, server/compaction.ts `CompactionScheduler`, app.ts `PUT …/agents/:agentId/heartbeat` | heartbeat API, [periodic checks](../../../apps/server/test/periodic-checks.test.ts) |
| Heartbeat form and wake reason display | agents.tsx `HeartbeatSettings` · `WakeReasonRow`, api.ts `useUpdateHeartbeat` | heartbeat E2E |
| Memory scope and provenance | [contracts/memory.ts](../../../packages/contracts/src/memory.ts), [core/memory.ts](../../../packages/core/src/memory.ts) `MemoryPort` · `memoryScopeOf` | memory API |
| Memory write and recall | [db/memories.ts](../../../packages/db/src/memories.ts) `writeMemory` | memory API |
| Write-tool Idempotency Key | contracts/tools.ts `idempotencyKeyHeader`, db/tool-calls.ts `toolWrite` · `recordedOutcome`, server/tools.ts `keyOf` · `dispatch` · `dispatchWrite` | [idempotency API](../../../apps/server/test/idempotency.test.ts) |
| Execution Intent acceptance, source pinning, settlement, abandonment | db/intents.ts `acceptIntent` · `findIntentByKey` · `lockIntent` · `settleIntent` · `abandonRunIntents`, tool-calls.ts `IntentMismatchError`, server/tools.ts `dispatchWrite` · `sourcePreparation`; migration 0032 | [intent recovery API](../../../apps/server/test/intent-recovery.test.ts) `execution intent recovery across a server restart`, same file `file artifact preparation outside the locks and its settlement through the shared write path` (DB failure injection db/testing.ts `failArtifactRecord`) |
| Pre-model intent settlement and recovery wake after restart | db/intents.ts `insertIntentRecoveryWake` · `listIntentsToSettle` · `selectRecoveredIntents` · `countSettleAttempt`, runs.ts `findActiveRun` · `loadRunWakeReasons`, dispatcher.ts `#prepare`, server/tools.ts `settle`, core/run.ts `bundleWakes`, web/agents.tsx `WakeReasonRow` | intent recovery API, [core](../../../packages/core/src/run.test.ts) `planRunStart` |
| Recovery Block and Owner recovery retry | db/runs.ts `endRunBeforeModel` · `claimNextRun`, intents.ts `resolveAgentRecovery` · `resetSettleAttempts`, core/run.ts `planRunEndBeforeModel`, core/control.ts `planAgentControl` (`recover`), web/agents.tsx `AgentControl`, ui.tsx `recoveryBlockLabel` · `intentOutcomeLabel`, activity.tsx `describeEvent` | intent recovery API, [DB](../../../packages/db/src/intents.test.ts) `a run that ends before the model`, [core](../../../packages/core/src/control.test.ts) `planAgentControl recover` |
| OpenCode call-key plugin and keyless write refusal | runtime/providers/opencode-keys-plugin.ts, opencode.ts `launch`, server/mcp.ts, contracts/tools.ts `callKeyRequiredHeader` | [plugin](../../../packages/runtime/src/providers/opencode-keys-plugin.test.ts) `OpenCode organization call key plugin`, [real OpenCode](../../../apps/server/test/opencode-real-cli.test.ts) (fake model tool calls: [local-model.ts](../../../apps/server/test/local-model.ts) `respondWithTools`), [MCP API](../../../apps/server/test/mcp.test.ts) |
| Run cleanup on server restart and graceful shutdown | core/run.ts `planRunInterruption`, db/runs.ts `interruptRun` · `recoverInterruptedRuns`, conversations.ts `recoverInterruptedSteers` · `markRequeued`, dispatcher.ts `start` | [DB](../../../packages/db/src/runs.test.ts) `run termination`, [queued messages DB](../../../packages/db/src/queued-messages.test.ts) `steering into the running run`, [recovery API](../../../apps/server/test/recovery.test.ts) `server restart recovery` · `server start recovery barrier` · `accepted steer across a restart` |
| Recorded wakes per Run | db/run-reads.ts `selectRunWakes`, run-views.ts `wakeCount`; migration 0008 | recovery API |

## Flow Path

Common ordering follows [shared-path.md](shared-path.md).

```text
Agent detail form → PUT …/agents/:agentId/heartbeat (app) → updateHeartbeat (core planHeartbeatChange) → EventHub
HeartbeatScheduler.tick → runDueHeartbeats (core planHeartbeat) → EventHub → dispatcher.kick → claimNextRun
Server start → dispatcher.start → recoverInterruptedRuns → interruptRun (core planRunInterruption, insertIntentRecoveryWake)
  → applyAfterCommit → listAgentsWithPendingWakes → kick → start schedulers
claimNextRun → dispatcher #prepare → listIntentsToSettle → tools settle → toolWrite (settlement)
  → reload wake reasons → assemble request → provider / if blocked or cancelled: endRunBeforeModel → Owner recover
```

Start at db/schema.ts `wakes_one_pending_heartbeat_per_agent` and core/heartbeat.ts `planHeartbeat` for duplicate heartbeats, db/schema.ts `run_wakes` for historical redelivered inputs, intent lookup in server/tools.ts `dispatchWrite` and intent lock in db/tool-calls.ts `toolWrite` for repeated writes, and server/dispatcher.ts `#prepare` for missing or duplicate post-restart outcomes.
