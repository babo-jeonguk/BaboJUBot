# Role, Soul and Skill Copy Editing

Integration tests: [instructions API](../../../apps/server/test/instructions.test.ts), [instructions E2E](../../../apps/web/e2e/instructions.spec.ts).

| Task / Symptom | Entrypoints | Tests |
| --- | --- | --- |
| Copy, revision, edit input, wake reason, Event | contracts/harness.ts `instructionCopySchema` · `instructionRevisionSchema` · `editInstructionCopyInputSchema`, contracts/run.ts `instruction_edit`, event.ts `instruction_copy.edited` | instructions API |
| Edit refusal, revision plan, Lead wake | core/harness.ts `planInstructionEdit` | [core](../../../packages/core/src/harness.test.ts) |
| Copy and revision persistence/queries | db/harness.ts `editInstructionCopy` · `insertInstructionCopies` · `listInstructionRevisions` · `findInstructionRevision`; migration 0009 | instructions API |
| Edit API and body size cap | server/app.ts `/agents/:agentId/instructions/:copyId` · `jsonBodyLimitBytes` | instructions API |
| Post-edit bundle version and fresh session on next Run | db/runs.ts `claimNextRun`, core/run.ts `planRunStart` | instructions API |
| Copy editor, revision list, unsaved navigation blocker | agents.tsx `InstructionCopies` · `RevisionList` · `RevisionView`, api.ts `useEditInstructionCopy` · `useInstructionRevisions`, main.tsx (data router required for react-router useBlocker) | instructions E2E |

## Flow Path

Common ordering follows [shared-path.md](shared-path.md).

```text
Copy editor → PUT /api/organizations/:id/agents/:agentId/instructions/:copyId (app)
  → editInstructionCopy (core planInstructionEdit) → instruction_copy.edited → EventHub → kick (Lead)
Next claimNextRun → bundle version from copies → core planRunStart decides session reuse vs. fresh session
```

Start at core/harness.ts `planInstructionEdit` for conflict or closed-org refusals, and the scoping predicates + composite FK in db/harness.ts for cross-organization 404s.
