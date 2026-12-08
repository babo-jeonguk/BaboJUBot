# Tasks, Worker Runs and Artifacts

Integration tests: [tasks API](../../../apps/server/test/tasks.test.ts), [tasks E2E](../../../apps/web/e2e/tasks.spec.ts).

| Task / Symptom | Entrypoints | Tests |
| --- | --- | --- |
| Task, comment, artifact, and peer-message contracts | [contracts/task.ts](../../../packages/contracts/src/task.ts), contracts/run.ts `wakeReasonSchema`, event.ts, contracts/tools.ts | tasks API |
| Wake targets and start/complete permissions | [core/task.ts](../../../packages/core/src/task.ts) `planTaskCreation` · `planTaskCompletion` | [core](../../../packages/core/src/task.test.ts) |
| Task persistence and same-organization references | [db/tasks.ts](../../../packages/db/src/tasks.ts), [db/tool-calls.ts](../../../packages/db/src/tool-calls.ts) `toolWrite` | tasks API |
| Wake reasons and run context team | db/run-reads.ts `selectWakes`, runs.ts `loadRunContext` | tasks API, runs API |
| Task tool HTTP and Owner comments | server/tools.ts `respondWrite`, app.ts, db/tasks.ts `insertOwnerTaskComment` | tasks API |
| Fake Lead delegation and fake worker | runtime/scripted.ts `demoLeadScript` · `demoWorkerScript` | fake provider tests |
| Task list, detail, comments, and artifacts screens | [web/tasks.tsx](../../../apps/web/src/tasks.tsx) `ArtifactsScreen` · `ArtifactList`, web/artifact-file.tsx, shell.tsx | tasks E2E, [file artifacts E2E](../../../apps/web/e2e/file-artifacts.spec.ts) |
| File artifact registration, path confinement, refusal reasons | server/workspace.ts `Workspaces.readArtifact`, server/workspace-reader.ts, server/workspace-reader-contract.ts `readerExit`, contracts/task.ts `recordArtifactInputSchema` · `artifactFileRefusals`, db/tasks.ts `recordArtifact` · `taskInOrganization`, server/tools.ts `prepare`; migration 0024 | [file integration](../../../apps/server/test/file-artifacts.test.ts), [prepare/settle race](../../../apps/server/test/intent-recovery.test.ts) `file artifact preparation outside the locks and its settlement through the shared write path (#142)`, [path boundary](../../../apps/server/test/workspace.test.ts), [stepwise swaps](../../../apps/server/test/workspace-race.test.ts), [case matrix C01–C37](../../../apps/server/test/workspace-cases.test.ts) · [test volumes & swap harness](../../../apps/server/test/files-volume.ts), [server never inspects inside folder](../../../apps/server/test/workspace-resolve.test.ts) |
| Organization artifact list | db/tasks.ts `listArtifacts`, server/app.ts `/artifacts` | file artifacts E2E |

## Flow Path

Common ordering follows [shared-path.md](shared-path.md).

```text
scripted (Lead) → /api/tools/tasks (server/tools) → toolWrite → db createTask (core planTaskCreation)
  → EventHub → dispatcher.kick (assignee) → claimNextRun → scripted (worker)
      → /tasks/:id/start → /artifacts → /tasks/:id/complete (core planTaskCompletion)
      → wake parent assignee or creator → kick
Task detail comment → POST /api/organizations/:id/tasks/:taskId/comments (app) → insertOwnerTaskComment → kick (assignee)
```

Start at target selection in core/task.ts for missing assignment/completion wakes, and the checks + composite FK in db/tasks.ts for cross-organization references.
