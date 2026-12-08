// 따로 실행하는 vitest(이 폴더)의 이름 있는 단계 상한. 설정(vitest.config.ts)이 그대로 쓰고, 바깥 시험(../test-folders.test.ts)이 그
// 실행의 상한을 이 값들의 차례 합으로 센다. 값은 vitest의 기본값과 같다.

/** 시험 하나의 상한(vitest `testTimeout`). */
export const drivenTestMs = 5_000;
/** hook 하나의 상한(vitest `hookTimeout`). 시험 끝의 정리가 이 안에서 돈다. */
export const drivenHookMs = 10_000;
/** 실행을 마치는 정리의 상한(vitest `teardownTimeout`). */
export const drivenTeardownMs = 10_000;
