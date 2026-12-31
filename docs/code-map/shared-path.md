# Shared Change Path

| Task / Symptom | Entrypoints | Tests |
| --- | --- | --- |
| Check request and upgrade origins | server/request-source.ts `fromTrustedSource` | [addresses and settings](../../apps/server/test/request-source.test.ts) |
| Locate Owner route refusals | [server/owner-routes.ts](../../apps/server/src/owner-routes.ts) `ownerRoutes` · server/app.ts | [Owner refusals](../../apps/server/test/owner-refusals.test.ts) |
| Locate Organization tool refusals | server/tools.ts `respondWrite` | [tool refusals](../../apps/server/test/tool-refusals.test.ts) |
| Trace EventHub publication and Agent kicks after commit | server/after-commit.ts `applyAfterCommit` · server/dispatcher.ts `#settle` · `start` · [call restrictions](../../eslint.config.js) | [effects](../../apps/server/src/after-commit.test.ts) `applyAfterCommit` · `applyAfterCommit when an effect fails` |
| Trace periodic reruns | server/heartbeat.ts `HeartbeatScheduler` · server/compaction.ts `CompactionScheduler` · server/notifications.ts `NotificationRelay` · server/rerun-loop.ts `RerunLoop` | [reruns](../../apps/server/src/rerun-loop.test.ts) |
| Trace per-Agent Wake dispatch | server/dispatcher.ts `kick` · server/rerun-loop.ts `RerunLoops` | [reruns](../../apps/server/src/rerun-loop.test.ts) |
| Find outstanding work at shutdown | server/server-work.ts `ServerWork` | [watched work](../../apps/server/test/watched-work.ts) |

## Flow Path

```text
Owner HTTP → app.ts parseInput (422) → db write function (Stored: value + post-commit effects, or refusal reason)
  → server/after-commit.ts completeStored → app.ts respond (refusals via problems.ts ownerRefusalResponses)
Owner message / approval decision / result review → app.ts routes · channel-replies.ts channelInlet → server/user-actions.ts createUserActions → (modelsFor for approval decisions) → db write
  → completeStored (per commit) → app.ts respond · channel-replies.ts reply
Post-commit effects (applyAfterCommit) → publish Events / settings_changed → cancel → wake resumed org → kick agents → kick freed provider slots
```
