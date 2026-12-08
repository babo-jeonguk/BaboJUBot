# Initial Research Approval and Harness

Integration tests: [approvals API](../../../apps/server/test/approvals.test.ts), [approval providers API](../../../apps/server/test/approval-providers.test.ts), [initial approval E2E](../../../apps/web/e2e/initial-approval.spec.ts).

| Task / Symptom | Entrypoints | Tests |
| --- | --- | --- |
| Goal, approval proposal, decision, and copy contracts | [contracts/approval.ts](../../../packages/contracts/src/approval.ts), [harness.ts](../../../packages/contracts/src/harness.ts), event.ts, contracts/tools.ts `orgTools` | approvals API |
| Role/stage tool gate, approval snapshot, decision effects | [core/approval.ts](../../../packages/core/src/approval.ts) `checkToolCall` · `buildInitialResearchProposal` · `planApprovalDecision`; response codes in server/problems.ts | [core](../../../packages/core/src/approval.test.ts), approvals API |
| Bundle version and frontmatter | [core/harness.ts](../../../packages/core/src/harness.ts) | [core](../../../packages/core/src/harness.test.ts) |
| Harness library loading and Lead Role | [harness guide](../../../harness/README.md), [server/harness.ts](../../../apps/server/src/harness.ts) `loadHarnessLibrary` | approvals API |
| Lead pre-approval environment check instructions | harness/roles/lead/role.json, harness/skills/check-research-environment | approvals API (Lead copy), initial approval E2E (env spec table) |
| Refusal Events, transition races, single-apply decision | [db/tool-calls.ts](../../../packages/db/src/tool-calls.ts) `gateToolCall` · `toolWrite`, [db/approvals.ts](../../../packages/db/src/approvals.ts) `decideApproval`, [rows.ts](../../../packages/db/src/rows.ts) `lockOrganization` | approvals API |
| Agent/org template copies and admission bundle version | [db/harness.ts](../../../packages/db/src/harness.ts), db/runs.ts `claimNextRun`, run-reads.ts `selectWakes` | approvals API |
| Decision API and per-worker model check | server/app.ts, server/user-actions.ts `decideApproval`, server/providers.ts `modelsFor`, server/tools.ts | approvals API, approval providers API |
| Fake Lead proposal and resubmission | runtime/scripted.ts `demoLeadScript` · `demoProposal` | fake provider tests |
| Decision form, worker table, proposed criteria | [web/approvals.tsx](../../../apps/web/src/approvals.tsx) `WorkerChoiceTable` · `DecidedWorkerTable` · `ProposedCriteria`, [worker-choices.ts](../../../apps/web/src/worker-choices.ts), pages.tsx `OrganizationDashboard` | initial approval E2E, [worker provider E2E](../../../apps/web/e2e/worker-provider-choice.spec.ts) |

## Flow Path

Common ordering follows [shared-path.md](shared-path.md).

```text
scripted (creation wake) → /api/tools/initial-approval (server/tools; legacy orgs call /api/tools/goal first)
  → gateToolCall (core checkToolCall; tool.refused on denial) → toolWrite → approval proposal
Decision form / channel reply → POST /api/organizations/:id/approvals/:approvalId/decision (app) · channelInlet → user-actions decideApproval (modelsFor if per-worker models set)
  → decideApproval (core planApprovalDecision) → workers + copies + stage + Lead wake + approval.decided
  → EventHub → kick → bundle version computed from copies at claim
```

Start at `decideApproval` for duplicate decisions or partial team creation, and contracts `orgTools` + core `checkToolCall` for pre-approval tool exposure.
