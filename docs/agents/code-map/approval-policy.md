# Approval Policy and Adding Workers

Integration tests: [workers API](../../../apps/server/test/workers.test.ts), [worker approval policy E2E](../../../apps/web/e2e/worker-approval-policy.spec.ts).

| Task / Symptom | Entrypoints | Tests |
| --- | --- | --- |
| Policy and add-worker input/output, per-kind decisions, Events `organization.approval_policy_changed` · `worker.added` | [contracts/organization.ts](../../../packages/contracts/src/organization.ts) `approvalPolicyItems`, contracts/approval.ts `approvalKindDecisions`, event.ts | workers API |
| Policy branching, worker numbering, per-kind decision effects | [core/worker.ts](../../../packages/core/src/worker.ts) `buildAddWorkerProposal` · `planAddWorker` · `nextWorkerName`, core/approval.ts `planApprovalDecision`, core/organization.ts `planApprovalPolicyChange` | [core](../../../packages/core/src/worker.test.ts) |
| Policy persistence, locked policy read during tool write, Lead run context policy | db/organizations.ts `updateApprovalPolicy`, [db/workers.ts](../../../packages/db/src/workers.ts) `addWorker`, db/approvals.ts `decideApproval`, runs.ts `loadRunContext` | workers API |
| Policy API, tool HTTP, `decision_not_allowed` | server/app.ts `/approval-policy`, server/tools.ts `add_worker`, server/problems.ts | workers API |
| Fake Lead add-worker trigger | runtime/scripted.ts `demoLeadScript` · `addWorkerScript` | fake provider tests |
| Policy switches, per-kind approval detail, decision form | [web/settings.tsx](../../../apps/web/src/settings.tsx), approvals.tsx, pages.tsx, api.ts `useUpdateApprovalPolicy` | worker approval policy E2E, [worker provider E2E](../../../apps/web/e2e/worker-provider-choice.spec.ts) |
| Lead instruction enforcing `GitHub에 올리기` | [harness/roles/lead/AGENTS.md](../../../harness/roles/lead/AGENTS.md) | — |

## Flow Path

Common ordering follows [shared-path.md](shared-path.md).

```text
Settings switch → PUT /api/organizations/:id/approval-policy (app) → updateApprovalPolicy (core planApprovalPolicyChange) → EventHub
scripted (Lead) → /api/tools/workers (server/tools) → addWorker (toolWrite, core buildAddWorkerProposal · planAddWorker)
  → off: worker + copies + worker.added (201) / on: approval request + approval.requested (202)
Decision form → decideApproval → worker + copies (approval only) + Lead wake + approval.decided
```

Start at the locked policy read in `addWorker` for policy races, and the branching in `planAddWorker` for workers created before approval.
