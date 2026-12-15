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

export const testFiles = [
  `**/*.{test,spec}.${codeFormats}`,
  `**/{vitest,playwright}{,.*}.config.${codeFormats}`,
  "apps/web/e2e/**",
  "apps/web/test/**",
  "apps/server/test/**",
  `packages/runtime/src/{testing,runtime-contract}.${codeFormats}`,
  `packages/runtime/src/providers/{test-folders,*-support}.${codeFormats}`,
  `packages/process/src/{testing,test-cleanup,test-connect,test-folders,owned-test,*-support}.${codeFormats}`,
  // 시험이 따로 띄우는 안쪽 vitest 실행(설정과 `*.check.*`, 예: driven-end-run/).
  "packages/process/src/*-run/**",
  `packages/db/src/{testing,test-cluster}.${codeFormats}`,
  // scripts·.agents 시험의 단계 code 선언(JavaScript 시험 파일은 선언 병합을 쓸 수 없어 한 곳에 둠).
  "scripts/test-stage-codes.d.ts",
];

export function isTestFile(file) {
  return testFiles.some((pattern) => path.matchesGlob(file, pattern));
}
