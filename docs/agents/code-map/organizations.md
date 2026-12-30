# Organization Creation, Events and Common Shell

Integration tests: [organizations API](../../../apps/server/test/organizations.test.ts), [create & cross-tab refresh E2E](../../../apps/web/e2e/create-organization.spec.ts).

| Task / Symptom | Entrypoints | Tests |
| --- | --- | --- |
| Creation input/response and Lifecycle Stage values | [contracts/organization.ts](../../../packages/contracts/src/organization.ts) | [contracts](../../../packages/contracts/src/organization.test.ts) |
| Initial state, dedicated Lead, creation wake, Events | [core/organization.ts](../../../packages/core/src/organization.ts) `planOrganizationCreation` | [core](../../../packages/core/src/organization.test.ts) |
| Creation persistence | [db/organizations.ts](../../../packages/db/src/organizations.ts) `insertOrganizationCreation`; [schema](../../../packages/db/src/schema.ts), [migrations](../../../packages/db/migrations) | [DB](../../../packages/db/src/organizations.test.ts) |
| Legacy goal-less organization test fixture | [db/testing.ts](../../../packages/db/src/testing.ts) `insertLegacyOrganization` | approvals, control, recovery APIs |
| Creation and query APIs | [server/app.ts](../../../apps/server/src/app.ts) `startServer`, `POST /api/organizations` | organizations API |
| Per-org subscriptions and Event isolation | app.ts `attach`, [event-hub.ts](../../../apps/server/src/event-hub.ts); contracts/event.ts | [routing](../../../apps/server/src/event-hub.test.ts), [organizations API](../../../apps/server/test/organizations.test.ts) `Event stream scopes` |
| Cross-tab, Home, and sidebar refresh | [web/live-events.ts](../../../apps/web/src/live-events.ts) `useLiveEvents`, [live-refresh.ts](../../../apps/web/src/live-refresh.ts) `createLiveRefresh`; [api.ts](../../../apps/web/src/api.ts) query keys | [unit](../../../apps/web/src/live-refresh.test.ts), [slow response & reconnect E2E](../../../apps/web/e2e/live-refresh.spec.ts), create E2E |
| Mutation cache write (discarding earlier in-flight fetches) | [mutation-cache.ts](../../../apps/web/src/mutation-cache.ts) `writeMutationResult`; api.ts mutation success handlers · `decisionCachePolicy` | [unit](../../../apps/web/src/mutation-cache.test.ts), conversations E2E |
| E2E mutating before Event subscription or hanging on ready | [e2e/support/live-events.ts](../../../apps/web/e2e/support/live-events.ts) `openWithLiveEvents` | [helper test](../../../apps/web/e2e/support/live-events.spec.ts) |
| E2E waits for fake Lead outputs and initial approval | [e2e/support/organization.ts](../../../apps/web/e2e/support/organization.ts) `readState` · `organizationState` · `firstRunCompleted` · `runCompleted` · `firstApprovalId` · `sendingMessage` · `sentMessage` · `messageAnswered` | chat and approval E2E |
| E2E leaving the shared server idle between tests, or refused because an earlier test left it busy | [e2e/support/idle-server.ts](../../../apps/web/e2e/support/idle-server.ts) `keepServerIdle` · `SharedServerFailure`, [owner.ts](../../../apps/web/e2e/support/owner.ts) `test` | [helper test](../../../apps/web/e2e/support/idle-server.spec.ts) |
| E2E holding a fake run open on the shared server | [e2e/support/organization.ts](../../../apps/web/e2e/support/organization.ts) `heldRuns` | [helper test](../../../apps/web/e2e/support/idle-server.spec.ts) |
| E2E creating an organization by request or on the screen | [e2e/support/organization.ts](../../../apps/web/e2e/support/organization.ts) `createdOrganization` · `createdOnScreen` | [helper test](../../../apps/web/e2e/support/idle-server.spec.ts) |
| E2E isolated server and ID-based org selectors | [e2e/support/isolated-server.ts](../../../apps/web/e2e/support/isolated-server.ts) `test` · `startIsolatedServer`, [organization.ts](../../../apps/web/e2e/support/organization.ts) `railOrganizationLink` · `inboxOrganizationLinks` | [fixture test](../../../apps/web/e2e/support/isolated-server.spec.ts) |
| Delayed UI render after route change | [main.tsx](../../../apps/web/src/main.tsx) `RouterProvider useTransitions={false}` | [research map E2E](../../../apps/web/e2e/research-map.spec.ts) `watchSelection` |
| Creation dialog | [create-organization.tsx](../../../apps/web/src/create-organization.tsx), api.ts `useCreateOrganization` | create E2E |
| Routes, navigation, Home, empty states | [pages.tsx](../../../apps/web/src/pages.tsx), [home.tsx](../../../apps/web/src/home.tsx), [shell.tsx](../../../apps/web/src/shell.tsx), main.tsx routes | create E2E |
| Post-navigation focus and page titles | shell.tsx `useRouteFocus` · `OrganizationTitle` · `DocumentTitle` | [shell focus E2E](../../../apps/web/e2e/shell-focus.spec.ts) `moving between screens…` |
| Skip-to-main link | shell.tsx `Shell` (`skip-link`), index.css `.skip-link` | [shell focus E2E](../../../apps/web/e2e/shell-focus.spec.ts) `a skip link is the first Tab stop…` (desktop & mobile) |
| Focus restore after nav sheet or Inbox drawer closes | shell.tsx `Shell` (sheet `onCloseAutoFocus`) · inbox.tsx `InboxPanel`, ui.tsx `focusLost` | [shell focus E2E](../../../apps/web/e2e/shell-focus.spec.ts) `choosing the current screen…`, `the narrow Inbox drawer…` |
| Home heading (`h1`) | home.tsx `Home` | [shell focus E2E](../../../apps/web/e2e/shell-focus.spec.ts) `moving between screens…`, `the home without organizations…` |
| Inbox trigger and panel focus | [inbox.tsx](../../../apps/web/src/inbox.tsx) `useInboxTrigger` · `DockedInbox` · `focusOpener` | [shell focus E2E](../../../apps/web/e2e/shell-focus.spec.ts) `the docked Inbox…`, `closing the docked Inbox that no button opened…`, `the narrow Inbox drawer…` |
| Instruction copy tab keyboard navigation | [agents.tsx](../../../apps/web/src/agents.tsx) `moveTabFocus` | [shell focus E2E](../../../apps/web/e2e/shell-focus.spec.ts) `the instruction copy tabs…` |
| Inline confirmation cancel for irreversible commands | ui.tsx `useInlineConfirm` | [shell focus E2E](../../../apps/web/e2e/shell-focus.spec.ts) `cancelling the stop…`, `cancelling the final completion…` |
| Undo toast stack and icon tooltips | [toast.tsx](../../../apps/web/src/toast.tsx) `useToast`, [toast-stack.ts](../../../apps/web/src/toast-stack.ts), ui.tsx `Tip` | [unit](../../../apps/web/src/toast-stack.test.ts), research map E2E discard |
| Shared UI components and responsive styles | [ui.tsx](../../../apps/web/src/ui.tsx), [index.css](../../../apps/web/src/index.css) | per-screen E2E |
| Instant-save switch status | ui.tsx `SaveStatus` | [a11y E2E](../../../apps/web/e2e/keyboard-a11y.spec.ts) |
| Reduced motion | index.css `prefers-reduced-motion` | [a11y E2E](../../../apps/web/e2e/keyboard-a11y.spec.ts) |
| Secondary text contrast | index.css `--color-slate-500`; checker [e2e/support/contrast.ts](../../../apps/web/e2e/support/contrast.ts) `lowContrastTexts` | [a11y E2E](../../../apps/web/e2e/keyboard-a11y.spec.ts) |
| Long-form Markdown rendering and HTML safety | [markdown.tsx](../../../apps/web/src/markdown.tsx) `Markdown`, [markdown.css](../../../apps/web/src/markdown.css) | [unit](../../../apps/web/src/markdown.test.tsx) |

## Flow Path

Common ordering follows [shared-path.md](shared-path.md).

```text
create-organization → api → POST /api/organizations (app)
  → harness loadHarnessLibrary · leadRoleOf → core planOrganizationCreation
  → db insertOrganizationCreation → EventHub → dispatcher.kick (Lead)
EventHub → WebSocket /api/events → live-events → live-refresh → refetch queries in other tabs
```

Start at server/after-commit for persistence/notification ordering, and `useLiveEvents` for WebSocket reconnect recovery.
