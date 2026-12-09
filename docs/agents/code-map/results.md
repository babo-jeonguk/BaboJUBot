# Result Submission and Final Completion

Integration tests: [results API](../../../apps/server/test/results.test.ts), [result review E2E](../../../apps/web/e2e/result-review.spec.ts).

| Task / Symptom | Entrypoints | Tests |
| --- | --- | --- |
| Submission/decision inputs, detail/list shapes, wake reason, Events `result.*` | [contracts/result.ts](../../../packages/contracts/src/result.ts), [inbox.ts](../../../packages/contracts/src/inbox.ts), contracts/run.ts, event.ts, contracts/tools.ts `submit_result` | results API |
| Submission and decision effects | [core/result.ts](../../../packages/core/src/result.ts) `planResultSubmission` · `planResultDecision`; tool rules in contracts/tools.ts `orgTools` | results API |
| Runs starting after Final Completion, Pause, or Abort | core/run.ts `admitsRuns` · `runBlockingStages`, db/runs.ts `claimNextRun` · `listAgentsWithPendingWakes` | [DB](../../../packages/db/src/runs.test.ts) `admission and organization stage` |
| Submission/decision persistence and stale submission 409 | [db/results.ts](../../../packages/db/src/results.ts) `submitResult` · `decideResult` | results API |
| Inbox query | [db/inbox.ts](../../../packages/db/src/inbox.ts) `listInbox` | results API, notifications API |
| Decision API | server/app.ts `/results`, user-actions.ts `decideResult`; tool handler in server/tools.ts | results API |
| Fake Lead submission and resubmission | runtime/scripted.ts `demoLeadScript` · `submitResultScript` | results API `demo Lead result submission` |
| Result review list, detail, decision form | [web/results.tsx](../../../apps/web/src/results.tsx), inbox.tsx `InboxPanel`, pages.tsx, decision.tsx, api.ts `useDecideResult` · `decisionCachePolicy` | result review E2E |

## Flow Path

Common ordering follows [shared-path.md](shared-path.md).

```text
scripted (Lead) → /api/tools/results (server/tools) → submitResult (toolWrite, core planResultSubmission) → result.submitted
Decision form / channel reply → POST /api/organizations/:id/results/:submissionId/decision (app) · channelInlet → user-actions decideResult
  → decideResult (core planResultDecision) → result.decided → EventHub → kick (Lead)
Wake after Final Completion → claimNextRun (admitsRuns) → no run started
```

Start at `admitsRuns` and claim lock order if a run starts after completion, and the pending check in `decideResult` for duplicate decisions.
