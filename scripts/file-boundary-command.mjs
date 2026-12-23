/** 볼륨 하나를 도는 server 파일 시험 명령의 pnpm 인수. `file-boundary-run.mjs`가 띄우고 CI 시한 판정이 그 스위트를 읽는다. */
export const volumeTestArgs = Object.freeze([
  "--filter",
  "@babojubot/server",
  "exec",
  "vitest",
  "run",
  "--config",
  "vitest.files.config.ts",
]);
