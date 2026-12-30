// 패키지의 tsconfig.test.json·tsconfig.src.json은 JSON이라 이 파일을 가져올 수 없어 include/exclude에 같은 범위를 형식 글자 없이(`*.test.*`) 적고,
// scripts/lint-scope.test.mjs가 둘이 맞는지 본다.
// 외부 프로그램을 흉내 내는 가짜 CLI(`*/test-fixtures/`)와 손으로 돌리는 스크립트(`scripts/live/` 등)는 시험 코드가 아니다.
import path from "node:path";

// vitest 기본 include(`**/*.{test,spec}.?(c|m)[jt]s?(x)`)와 Playwright 기본 testMatch가 모으는 형식과 같다.
export const codeFormats = "{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
export const codeFormatNames = codeFormats.slice(1, -1).split(",");
export const javaScriptFormatNames = codeFormatNames.filter((name) =>
  name.includes("j")
);
export const typeScriptFormatNames = codeFormatNames.filter(
  (name) => !javaScriptFormatNames.includes(name)
);
/** 앞의 `\.`은 쓰는 곳이 붙인다. */
export const codeFormatPattern = `(?:${codeFormatNames.join("|")})`;

const runnerConfigs = `**/{vitest,playwright}{,.*}.config.${codeFormats}`;

export const testFiles = [
  `**/*.{test,spec}.${codeFormats}`,
  runnerConfigs,
  "apps/web/e2e/**",
  "apps/web/bench/**",
  "apps/web/test/**",
  "apps/server/test/**",
  `packages/contracts/src/testing.${codeFormats}`,
  `packages/runtime/src/{testing,runtime-contract}.${codeFormats}`,
  `packages/*/src/**/*-support.${codeFormats}`,
  `packages/runtime/src/providers/test-folders.${codeFormats}`,
  `packages/process/src/{testing,test-*,owned-test}.${codeFormats}`,
  // 시험이 따로 띄우는 안쪽 vitest 실행(설정과 `*.check.*`, 예: owned-test-run/).
  "packages/process/src/*-run/**",
  `packages/db/src/{testing,test-cluster}.${codeFormats}`,
];

/** Node의 glob은 `**`로 점으로 시작하는 폴더(.agents)를 찾지 않아, 그 점을 떼고 견준다. */
const matches = (file, pattern) =>
  path.matchesGlob(file.replaceAll(/(^|\/)\./g, "$1"), pattern);
export const isTestFile = (file) =>
  testFiles.some((pattern) => matches(file, pattern));
/** 시험을 모으는 범위를 정하는 Vitest·Playwright 설정. */
export const isRunnerConfig = (file) => matches(file, runnerConfigs);

/** 시험이 자식으로 띄우거나 시험에 입력으로 주는 가짜 프로그램. Node의 glob은 `**`로 점으로 시작하는 폴더를 찾지 않아 .agents를 따로 적는다. */
export const fakePrograms = [
  `.agents/**/test-fixtures/**/*.${codeFormats}`,
  `**/test-fixtures/**/*.${codeFormats}`,
  `scripts/fixtures/**/*.${codeFormats}`,
];
/** 시험 폴더 안에 있어 시험 규칙도 함께 받는 가짜 프로그램. */
export const fakeProgramsAmongTests = [
  `apps/server/test/fixtures/**/*.${codeFormats}`,
  `apps/web/e2e/support/misbehaving-server.${codeFormats}`,
];
