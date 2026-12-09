# Runs, Organization Tools and Conversations

Integration tests: [runs API](../../../apps/server/test/runs.test.ts), [conversations API](../../../apps/server/test/conversations.test.ts), [Lead chat E2E](../../../apps/web/e2e/lead-chat.spec.ts), [multi-conversation E2E](../../../apps/web/e2e/lead-conversations.spec.ts).

| Task / Symptom | Entrypoints | Tests |
| --- | --- | --- |
| Run request, public activity, completion/cancel, tool and message contracts | [contracts/run.ts](../../../packages/contracts/src/run.ts), [tools.ts](../../../packages/contracts/src/tools.ts), [message.ts](../../../packages/contracts/src/message.ts), event.ts | [contracts](../../../packages/contracts/src/run.test.ts) |
| Organization tool catalog and currently available tools | contracts/tools.ts `orgTools` · `splitOrgToolInput`; core/approval.ts `checkToolCall` · `availableOrgTools` | [catalog](../../../packages/contracts/src/tools.test.ts), [core](../../../packages/core/src/approval.test.ts) |
| Message, wake, bundle, session continuity, and token rules | [core/run.ts](../../../packages/core/src/run.ts) | runs API, [core](../../../packages/core/src/run.test.ts) |
| Queue admission, single active run per agent, finish persistence | [db/runs.ts](../../../packages/db/src/runs.ts) `claimNextRun` · `finishRun`, conversations.ts `insertAgentMessage` | [DB](../../../packages/db/src/runs.test.ts) |
| Wake dispatch, provider invocation, activity filtering, persistence retry | [server/dispatcher.ts](../../../apps/server/src/dispatcher.ts) `RunDispatcher`, [run-token.ts](../../../apps/server/src/run-token.ts) | runs API |
| Run request assembly | [server/run-request.ts](../../../apps/server/src/run-request.ts) `createRunRequestAssembler`, db/runs.ts `loadRunContext` | runs API |
| Tool HTTP routes, token auth, cross-org 404 | [server/tools.ts](../../../apps/server/src/tools.ts) `orgToolsRouter` · `ToolDispatch`, db/runs.ts `authenticateRun` | [runs API](../../../apps/server/test/runs.test.ts) `organization tools`, [tool routes](../../../apps/server/test/tool-routes.test.ts) |
| MCP transport | server/mcp.ts `mcpRoutes` | [MCP API](../../../apps/server/test/mcp.test.ts) |
| Conversation, run, and agent detail queries | server/app.ts, [db/run-views.ts](../../../packages/db/src/run-views.ts) `listRuns` · `findRunDetail` · `findAgentDetail`, run-reads.ts | runs API |
| Multi-conversation contracts | contracts/message.ts `conversationSchema` · `startConversationResultSchema` · `sendAgentMessageInputSchema`, event.ts `message.created` | contracts |
| New thread title, default conversation, reply target | core/run.ts `planOwnerMessage` · `conversationTitle` · `chooseReplyConversation` · `planDefaultConversation` | core run |
| Conversation persistence, list, unread state, read cursor | [db/conversations.ts](../../../packages/db/src/conversations.ts) `insertOwnerMessage` · `runConversations` · `listConversations`; migration 0014 | [DB](../../../packages/db/src/conversations.test.ts) |
| Conversation API | server/app.ts `findChat`, user-actions.ts `sendOwnerMessage`, problems.ts `conversation_required` | conversations API |
| Fake provider, tools client, fake Lead reply | [runtime/scripted.ts](../../../packages/runtime/src/scripted.ts) `leadReplyScript`, [tools-client.ts](../../../packages/runtime/src/tools-client.ts), [testing.ts](../../../packages/runtime/src/testing.ts) | [fake provider](../../../packages/runtime/src/scripted.test.ts) |
| Shared provider contract suite | [runtime/runtime-contract.ts](../../../packages/runtime/src/runtime-contract.ts) `describeRuntimeContract` | [fake provider contract](../../../packages/runtime/src/scripted.contract.test.ts) |
| Adding a new real provider adapter | Add a factory returning contracts/run.ts `ProviderConnection` to [runtime/index.ts](../../../packages/runtime/src/index.ts) `kinds` ([providers.md](providers.md)) | shared provider contract suite |
| CONTRIBUTING demo scenario broken | runtime/scripted.ts `demoLeadScript` · `demoWorkerScript` | [demo flow E2E](../../../apps/web/e2e/demo-flow.spec.ts) |
| Organization/personal folder prep and org ID marker | server/workspace.ts `Workspaces` · `confirmIdentity` · `readIdentity` (`@babojubot/files`), after-commit.ts `ensureWorkspace`, db/organizations.ts `recordWorkspaceIdentity`; migration 0029 | [identity](../../../apps/server/test/workspace-identity.test.ts), [concurrent prep](../../../apps/server/test/workspace-identity-race.test.ts), [swap & non-marker](../../../apps/server/test/workspace-identity-swap.test.ts), [symlink follow](../../../apps/server/test/workspace-identity-follow.test.ts) |
| Chat, activity, run detail, and agent screens | [chat.tsx](../../../apps/web/src/chat.tsx), [activity.tsx](../../../apps/web/src/activity.tsx), [agents.tsx](../../../apps/web/src/agents.tsx) | Lead chat E2E |
| Conversation list, new thread, unread dots | chat.tsx `LeadChat` · `ConversationList` · `DraftThread`, api.ts `useConversations` · `useStartConversation` · `useMarkConversationRead` | multi-conversation E2E |
| Long transcript scrolling, older pages, catch-up, trimming | chat.tsx `useTranscriptScroll` · `Transcript`, [transcript-window.ts](../../../apps/web/src/transcript-window.ts) `useConversation` · `catchUpConversation` · `afterListChange` · `shouldTrim` | [long chat E2E](../../../apps/web/e2e/lead-chat-history.spec.ts), [unit](../../../apps/web/src/transcript-window.test.ts) |

## Flow Path

Common ordering follows [shared-path.md](shared-path.md).

```text
chat → POST /api/organizations/:id/messages · /conversations · /conversations/:id/messages (app) user-actions sendOwnerMessage
  → core planOwnerMessage → db insertOwnerMessage → dispatcher kick
  → claimNextRun → createRunRequestAssembler → runtime execute
      → /api/tools/* with run token → message/tool Events (send_message uses core chooseReplyConversation)
      → emit → run.activity
  → finishRun → applyAfterCommit → next wake
```

Start at claim/kick for missed or duplicate runs, server/tools for token refusals, and `gateToolCall` in [initial-approval.md](initial-approval.md#flow-path) for role/stage refusals.
