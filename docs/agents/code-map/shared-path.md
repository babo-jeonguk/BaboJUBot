# Shared Change Path

Persistence happens inside a transaction; notifications and kicks run after commit. Check every boundary below whenever contracts, schemas, and web responses change together.

```text
Owner HTTP → app.ts parseInput (422) → db write function (Stored: value + post-commit effects, or refusal reason)
  → server/after-commit.ts completeStored → app.ts respond (refusals via problems.ts ownerRefusalResponses)
Owner message / approval decision / result review → app.ts routes · channel-replies.ts channelInlet → server/user-actions.ts createUserActions → (modelsFor for approval decisions) → db write
  → completeStored (per commit) → app.ts respond · channel-replies.ts reply
Post-commit effects (applyAfterCommit) → publish Events / settings_changed → cancel → wake resumed org → kick agents → kick freed provider slots
```

Every request and upgrade to the main server first passes server/request-source.ts `fromTrustedSource`, which refuses other websites ([entries, addresses, and settings](../../../apps/server/test/request-source.test.ts), [owner routes](../../../apps/server/test/owner-refusals.test.ts)).

Owner routes are declared in [server/owner-routes.ts](../../../apps/server/src/owner-routes.ts) `ownerRoutes` and handled in app.ts. What each entrypoint refuses by organization, record, Role, and `Lifecycle Stage` is one line in the table of its kind: [owner routes](../../../apps/server/test/owner-refusals.test.ts), [organization tools](../../../apps/server/test/tool-refusals.test.ts).

Organization tools (server/tools.ts `respondWrite`), heartbeat ticks, run completion (dispatcher.ts `#settle`), and startup recovery (dispatcher.ts `start`) also go through `applyAfterCommit` ([unit](../../../apps/server/src/after-commit.test.ts) `applyAfterCommit` · `applyAfterCommit when an effect fails`). Direct calls to `hub.publish` and `dispatcher.kick` outside these modules are blocked by [eslint.config.js](../../../eslint.config.js). Every slice file's `EventHub → kick` arrow refers to this step.

Periodic checks (server/heartbeat.ts `HeartbeatScheduler`, server/compaction.ts `CompactionScheduler`, server/notifications.ts `NotificationRelay`) delegate single-flight coalesced re-runs to rerun-loop.ts `RerunLoop`, and per-agent wake dispatch (dispatcher.ts `kick`) delegates per-key coalescing with idle cleanup to `RerunLoops` ([unit](../../../apps/server/src/rerun-loop.test.ts)). Each loop holds one entry of server/server-work.ts `ServerWork` from its first request until its last rerun ends. Closing waits on that register, and so do tests ([watched-work.ts](../../../apps/server/test/watched-work.ts)).
