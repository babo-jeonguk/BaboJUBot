# Research Map

Integration tests: [research map API](../../../apps/server/test/research-map.test.ts), [research map E2E](../../../apps/web/e2e/research-map.spec.ts).

| Task / Symptom | Entrypoints | Tests |
| --- | --- | --- |
| Nodes, Secondary Links, edit log, wake reason, Event `research_map.edited` | [contracts/research-map.ts](../../../packages/contracts/src/research-map.ts), contracts/tools.ts, contracts/run.ts `research_map_edit`, event.ts | research map API |
| Primary parent, cycle detection, discard/restore, task links, Owner edit Lead wake | [core/research-map.ts](../../../packages/core/src/research-map.ts) `plan*` | [core](../../../packages/core/src/research-map.test.ts) |
| Map persistence and concurrent edits | [db/research-map.ts](../../../packages/db/src/research-map.ts) `writeResearchMap` · `editResearchMap` · `loadMap` | research map API |
| Tool HTTP, Owner edit API, refusal codes | server/tools.ts, app.ts `/research-*`, [server/problems.ts](../../../apps/server/src/problems.ts) | research map API |
| Map screen, detail panel, edit forms, discard control | [web/research-map.tsx](../../../apps/web/src/research-map.tsx) `DiscardControl`, api.ts `useResearchMap` · `useEditResearchMap`; task-linked node in tasks.tsx | research map E2E |
| Focus on node select and panel close | research-map.tsx `MapWorkspace` `select` · `firstInMap` · `onCanvasKeyDown` | [a11y E2E](../../../apps/web/e2e/keyboard-a11y.spec.ts) `research map nodes move focus…`, `closing the detail panel gives focus…` |
| Map accessible name and keyboard help | research-map.tsx `mapAriaLabels` | [a11y E2E](../../../apps/web/e2e/keyboard-a11y.spec.ts) |
| Kind, link kind, and node search pickers | research-map.tsx `ChipRadios` · `NodePicker` | [a11y E2E](../../../apps/web/e2e/keyboard-a11y.spec.ts) |
| Text alternative for Research Map | research-map.tsx `MapTextView` | [a11y E2E](../../../apps/web/e2e/keyboard-a11y.spec.ts) |
| Pan and selection cost on large maps | research-map.tsx `EdgeLayer` · `focusCss` · `reuse`, [research-map.css](../../../apps/web/src/research-map.css) | [benchmark](../../../apps/web/bench/research-map.bench.ts) (run by hand: `pnpm --filter @babojubot/web run bench`) |

## Flow Path

Common ordering follows [shared-path.md](shared-path.md).

```text
scripted (worker) → /api/tools/research-nodes · research-links · tasks/:id/research-node (server/tools)
  → writeResearchMap (toolWrite) → core plan* → mutation + edit log + Event
Map panel form → /api/organizations/:id/research-* (app) → editResearchMap (core plan*) → Lead wake + Event
  → EventHub → kick (Lead) → refetch
```

Start at core/research-map.ts for refusal codes, and locked `loadMap` in db/research-map.ts for cycles or concurrent edits.
