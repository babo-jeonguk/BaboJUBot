# Notification Outbox, Fake Channel and Inbox

Integration tests: [notifications API](../../../apps/server/test/notifications.test.ts), [Inbox E2E](../../../apps/web/e2e/inbox.spec.ts).

| Task / Symptom | Entrypoints | Tests |
| --- | --- | --- |
| Notification/outbox/channel ports, Inbox item and filter predicates, Event `inbox_item.updated` | [contracts/notification.ts](../../../packages/contracts/src/notification.ts) `NotificationChannel` · `ChannelInlet`, [inbox.ts](../../../packages/contracts/src/inbox.ts) `awaitsDecision` · `needsAttention` · `inboxFilters` · `inboxDetailPath`, event.ts | notifications API, [contracts](../../../packages/contracts/src/inbox.test.ts) |
| Which Events notify, retry backoff, notification content | [core/notification.ts](../../../packages/core/src/notification.ts) `notificationOf` · `retryDelayMs` · `notificationContent` | [core](../../../packages/core/src/notification.test.ts) |
| Outbox persistence, claim/settlement, replied notification lookup | [db/notifications.ts](../../../packages/db/src/notifications.ts) `claimNotifications` · `settleNotification` · `findRepliedNotification`, rows.ts `insertEvent`; migrations 0010, 0020 | [DB](../../../packages/db/src/notifications.test.ts) |
| Inbox list and organizing state persistence | db/inbox.ts `listInbox` · `updateInboxItem`, contracts/inbox.ts `canArchiveInboxItem`; migrations 0010–0012 | notifications API `Inbox` |
| Delivery lifecycle and notifications/channels/organizing APIs | [server/notifications.ts](../../../apps/server/src/notifications.ts) `NotificationRelay`, app.ts `GET /api/notifications` · `PUT /api/organizations/:id/inbox/:kind/:sourceId`, `/api/channels/<name>/*` in [server/channel-routes.ts](../../../apps/server/src/channel-routes.ts) `channelRoutes` | notifications API |
| Fake channel and channel reply intake | [runtime/fake-channel.ts](../../../packages/runtime/src/fake-channel.ts) `createFakeChannel`, [server/channel-replies.ts](../../../apps/server/src/channel-replies.ts) `channelInlet`, user-actions.ts `createUserActions`, app.ts `fakeChannelResponse` | notifications API `channel replies` |
| Inbox panel, triggers, Needs Attention badge count | [web/inbox.tsx](../../../apps/web/src/inbox.tsx), shell.tsx, [global-settings.tsx](../../../apps/web/src/global-settings.tsx), api.ts `useUpdateInboxItem` · `useMarkInboxItemsRead` | Inbox E2E |
| Inbox detail and inline decision form | [web/inbox-detail.tsx](../../../apps/web/src/inbox-detail.tsx) `InboxDetailPage` · `Organize`, inbox.tsx `InboxItemOrganize`, approvals.tsx `ApprovalDecision`, results.tsx `ResultDecision`, decision.tsx `DecisionArea` · `DecisionFormFrame` · `DecisionRecord`, ui.tsx `Block` | Inbox E2E, initial approval / worker / result review E2E, [decision display E2E](../../../apps/web/e2e/decision-display.spec.ts) |
| Truncated summary excerpt | inbox-detail.tsx `Excerpt` | [a11y E2E](../../../apps/web/e2e/keyboard-a11y.spec.ts) |

## Flow Path

Common ordering follows [shared-path.md](shared-path.md).

```text
Record event → insertEvent → core notificationOf → notification_outbox (same transaction)
Post-commit → NotificationRelay.kick → claimNotifications → channel.deliver (outside transaction) → settleNotification
Server start → channel.listen({ inlet: channelInlet })
Fake channel reply → POST /api/channels/fake/messages/:id/reply → createFakeChannel → inlet
  → findRepliedNotification → user-actions (sendOwnerMessage · decideApproval · decideResult) → fakeChannelResponse
Inbox organizing → PUT /api/organizations/:id/inbox/:kind/:sourceId → updateInboxItem → inbox_item.updated
```

Start at `notificationOf` and the event's `insertEvent` call for missing notifications, claim expiry for duplicate sends, and `updateInboxItem` if organizing mutates a decision.
