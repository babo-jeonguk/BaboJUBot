# Pause/Resume/Stop, Stop Run, Interrupt and Send, and Queued Messages

Integration tests: [control API](../../../apps/server/test/control.test.ts), [queued messages API](../../../apps/server/test/queued-messages.test.ts), [control E2E](../../../apps/web/e2e/pause-resume.spec.ts).

| Task / Symptom | Entrypoints | Tests |
| --- | --- | --- |
| Pause stage, agent `paused`, `interrupt`, cancel reasons, delivery modes, control Events | contracts/organization.ts `pausedFrom` · `closedStages`, contracts/run.ts `runCancelReasons`, message.ts, event.ts | control API |
| Per-command transitions/no-ops, decisions while paused, Stop Run and Interrupt and Send plans | [core/control.ts](../../../packages/core/src/control.ts) `planAgentControl` · `planInterrupt` · `planDecisionStage`; core/run.ts `acceptsToolCalls` · `planRunFinish` | [core](../../../packages/core/src/control.test.ts), control API |
| Control command persistence and lock order | [db/control.ts](../../../packages/db/src/control.ts) `controlOrganization` · `controlAgent`, rows.ts `lockCancellableRuns` · `requestCancellation`, db/inbox.ts | [DB](../../../packages/db/src/runs.test.ts) `control commands` |
| Paused-agent admission and resume targets, cancelled run tokens/completion, active run list | db/runs.ts `claimNextRun` · `listAgentsWithPendingWakes` · `authenticateRun` · `finishRun`, run-views.ts `listRunningRuns`, rows.ts `lockRunningRun` | control API `cancellation boundary` · `running runs` |
| Wakes admitted by an Interrupt and Send run | core/run.ts `bundleWakes`, db/run-reads.ts `selectWakes` | [DB](../../../packages/db/src/queued-messages.test.ts) `interrupt runs`, [queued messages API](../../../apps/server/test/queued-messages.test.ts) `interrupt order` |
| Mid-run steering (`실행 중 끼워 넣기`) | core/control.ts `steerTarget`; db/conversations.ts `insertOwnerMessage` · `settleSteer` · `recoverInterruptedSteers`, run-reads.ts `notSteering`; server/user-actions.ts `sendOwnerMessage`, dispatcher.ts `steer` | DB `steering into the running run`, extended contract API |
| Composer/queued-message buttons and server refusal reasons (shared by web and core) | [contracts/owner-actions.ts](../../../packages/contracts/src/owner-actions.ts) `ownerActions` · `newMessageRefusal` · `queuedMessageRefusal` | [unit](../../../packages/contracts/src/owner-actions.test.ts) |
| Queued message edit, withdrawal, and send-now plans | [core/queued-message.ts](../../../packages/core/src/queued-message.ts) `planEdit` · `planWithdrawal` · `planSendNow` | [core](../../../packages/core/src/queued-message.test.ts) |
| Queued message persistence and queue cap counting | [db/queued-messages.ts](../../../packages/db/src/queued-messages.ts) `editQueuedMessage` · `withdrawQueuedMessage` · `sendQueuedMessageNow`; db/conversations.ts `countQueuedMessages`; migration 0016 | DB queued-messages |
| Conversation Delivery Order and delivery timestamps (canonical ordering lives in conversations.ts only) | [db/conversations.ts](../../../packages/db/src/conversations.ts) `markDelivered` · `markRequeued` · `messagePosition` · `positionRank`; migrations 0018, 0019 | [DB](../../../packages/db/src/conversations.test.ts) `delivery order` · `delivery time`, [conversations API](../../../apps/server/test/conversations.test.ts) `shows when the Lead received each owner message…` |
| Conversation paging and queued-message list API | contracts/message.ts `conversationPageSchema`; db/conversations.ts `listConversationPage` · `listQueuedMessages`; server/app.ts `listChatMessages` · `listChatQueue` | [DB](../../../packages/db/src/conversations.test.ts) `transcript pages`, [conversations API](../../../apps/server/test/conversations.test.ts) `serves the transcript in pages…` |
| Queued message API and post-commit cancel/kick | server/app.ts `/messages/:messageId/{edit,withdraw,send-now}` | queued messages API |
| Post-commit provider cancel, resume kick, retry | server/dispatcher.ts `cancel` · `kickOrganization` · `#retrying`, app.ts `/pause` · `/resume` · `/stop` · `/agents/:agentId/interrupt` | control API |
| Org/agent controls, composer buttons, queued message list, decision form notices | pages.tsx `OrganizationControl`, agents.tsx `AgentControl`, chat.tsx `Composer` · `QueuedMessages` · `QueuedEditor`, approvals.tsx · results.tsx `DecisionForm` (notice slot in decision.tsx `DecisionFormFrame`), ui.tsx `RunStatusBadge` · `PausedBadge`, api.ts `useControlOrganization` · `useControlAgent` · `useQueuedMessageCommand` | control E2E |

## Flow Path

Common ordering follows [shared-path.md](shared-path.md).

```text
Dashboard / Agent Detail → POST /api/organizations/:id/{pause,resume,stop} · /agents/:agentId/{pause,resume} (app)
  → controlOrganization · controlAgent (lock org → agent → active run, core plan*)
  → EventHub → dispatcher.cancel → finishRun (cancelled) → on resume: kickOrganization · kick
Lead chat (Interrupt and Send) → POST /messages {delivery: interrupt} → insertOwnerMessage
  → dispatcher.cancel → claimNextRun bundles only that message wake (core bundleWakes) → next run bundles the rest
Queued message → POST /messages/:messageId/{edit,withdraw,send-now} (app)
  → editQueuedMessage · withdrawQueuedMessage · sendQueuedMessageNow (core planEdit · planWithdrawal · planSendNow)
  → EventHub → (send-now) dispatcher.cancel · kick
Lead chat (Stop Run) → POST /agents/:agentId/interrupt → controlAgent → dispatcher.cancel
```

Start at `cancelReason` in `lockRunningRun` for late tool writes after cancellation, and the agent `paused`/stage filter in `listAgentsWithPendingWakes` when runs do not resume.
