/**
 * CI가 E2E를 도는 단계의 명령(조각은 뒤에 `--shard`를 붙인다). 단계 시한이 끊는 신호가 Playwright에 닿아야 멈춘 시험의 보고서와 trace가
 * 남으므로, 사이에 pnpm을 두지 않고 Linux의 셸은 `exec`로 자리를 내준다. Windows의 셸에는 `exec`가 없다.
 */
export const e2eStepCommand = Object.freeze({
  linux: "cd apps/web && exec node node_modules/@playwright/test/cli.js test",
  windows: "cd apps/web && node node_modules/@playwright/test/cli.js test",
});
