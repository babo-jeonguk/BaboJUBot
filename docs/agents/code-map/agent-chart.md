# Agent Org Chart, Names and Faces

Integration tests: [agent profile API](../../../apps/server/test/agents.test.ts), [org chart E2E](../../../apps/web/e2e/org-chart.spec.ts).

| Task / Symptom | Entrypoints | Tests |
| --- | --- | --- |
| Name rules, face presets, default face, edit input, Event `agent.profile_changed` | [contracts/agent-profile.ts](../../../packages/contracts/src/agent-profile.ts) `agentNameSchema` · `agentAppearanceSchema` · `defaultAgentAppearance`, event.ts | [core](../../../packages/core/src/agent-profile.test.ts) |
| Name collisions and change plan (same rules as worker creation) | [core/agent-profile.ts](../../../packages/core/src/agent-profile.ts) `isAgentNameTaken` · `planAgentProfileChange`, core/worker.ts `nextWorkerName` | core |
| Persistence, face reverting to default | [db/agents.ts](../../../packages/db/src/agents.ts) `updateAgentProfile`, rows.ts `toAgent` · `agentNamesOf`; migrations 0013, 0017 | [DB](../../../packages/db/src/organizations.test.ts) `agent names` |
| Name and face API | app.ts `PATCH …/agents/:agentId` | agent profile API |
| Org chart layout, cards, active-run edges | [web/org-chart.tsx](../../../apps/web/src/org-chart.tsx), org-chart.css, agents.tsx `AgentsScreen` | org chart E2E |
| Org chart accessible name and instructions | org-chart.tsx `chartHelp` | [a11y E2E](../../../apps/web/e2e/keyboard-a11y.spec.ts) |
| Text alternative for org chart | agents.tsx `OrgChartText` | [a11y E2E](../../../apps/web/e2e/keyboard-a11y.spec.ts) |
| Face rendering, mood expressions, reduced motion | [web/agent-face.tsx](../../../apps/web/src/agent-face.tsx) `AgentFace` · `faceMoodOf`, agent-face.css | org chart E2E |
| Rename editor and face customizer | [web/agent-profile.tsx](../../../apps/web/src/agent-profile.tsx) `AgentNameEditor` · `FaceCustomizer`, api.ts `useUpdateAgentProfile` | org chart E2E; name-field errors in a11y E2E |

## Flow Path

Common ordering follows [shared-path.md](shared-path.md).

```text
Detail header → PATCH /api/organizations/:id/agents/:agentId (app)
  → updateAgentProfile (core planAgentProfileChange) → EventHub → other-tab refetch / next run's runContext.team
```

Start at core/agent-profile.ts `planAgentProfileChange` for name collisions, and rows.ts `toAgent` for faces reverting to default.
