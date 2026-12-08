# Dashboard Metrics and Home Overview

Integration tests: [dashboard API](../../../apps/server/test/dashboard.test.ts), [dashboard E2E](../../../apps/web/e2e/dashboard.spec.ts), [home E2E](../../../apps/web/e2e/home.spec.ts).

| Task / Symptom | Entrypoints | Tests |
| --- | --- | --- |
| Summary and home overview shapes, success rate, active run count | [contracts/dashboard.ts](../../../packages/contracts/src/dashboard.ts) `organizationDashboardSchema` · `overviewSchema` · `runSuccessRate` · `activeRunCount` | [contracts](../../../packages/contracts/src/dashboard.test.ts) |
| Org metrics, daily buckets, timezone, home overview query | [db/dashboard.ts](../../../packages/db/src/dashboard.ts) `getOrganizationDashboard` · `getOverview`, run-views.ts `listRunningRuns` | dashboard API `rooms on the home` and others |
| Query API and `invalid_time_zone` | server/app.ts `GET /api/organizations/:id/dashboard` · `GET /api/overview` | dashboard API |
| Metrics, 14-day chart, active agents, recent activity | [web/dashboard.tsx](../../../apps/web/src/dashboard.tsx) `RunningCountText`, pages.tsx `OrganizationDashboard`, activity.tsx `ActivityScreen`, api.ts `useOrganizationDashboard` · `dashboardQuery` | dashboard E2E, [timezone fallback](../../../apps/web/src/dashboard-query.test.ts) |
| Chart numeric table (`숫자로 보기`) | dashboard.tsx `DayChart` | [a11y E2E](../../../apps/web/e2e/keyboard-a11y.spec.ts) |
| Home lobby: summary, room order, seating, state avatars, speech bubbles | [web/home.tsx](../../../apps/web/src/home.tsx) `Home` · `Summary`, [home-model.ts](../../../apps/web/src/home-model.ts) `arrangeHome` · `placeOf` · `columnsOf` · `relativeTime`, [home-room.tsx](../../../apps/web/src/home-room.tsx) `Room` · `Seat` · `Lounge`, [home.css](../../../apps/web/src/home.css) | [layout rules](../../../apps/web/src/home.test.ts), home E2E |
| Home overview refetch after Events | web/live-events.ts, web/api.ts `queryKeys.overview` | dashboard E2E |
| Midnight boundary chart/table E2E (pinned server clock) | e2e/support/isolated-server.ts `withServerClock`, server/test/clock-server.ts; [dev-environment.md](dev-environment.md) | dashboard E2E |
| Fake dashboard scenes (`실행 유지 연습` · `실패 연습`) | runtime/scripted.ts `demoLeadScript` · `demoWorkerScript` | [fake provider](../../../packages/runtime/src/scripted.test.ts) |
