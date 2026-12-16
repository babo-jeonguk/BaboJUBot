// 실행 전체의 시한. 지나면 멈춤을 요청한 것과 같다. CI 실측 전체 소요(macOS 약 5초, Windows 약 13초)의 9배 이상이다.
export const runTimeoutMs = 120_000;

// 멈춤 요청 뒤 끝나기까지의 시한. 멈춤은 진행 중인 단계가 끝난 뒤에 받으므로 가장 긴 한 단계를 담는다:
// 남은 Postgres 정지(10초) + Postgres 시작(60초) + 닫을 때 정지(30초)와 정리(15초)에 여유를 더했다(packages/db/src/embedded.ts).
export const stopGraceMs = 150_000;

// 강제로 끝낸 서버가 끝나기까지의 상한. 결과 줄(SERVER_NOT_KILLED)에 실려 시험도 같은 값을 읽는다.
export const stopWaitMs = 10_000;

// 남은 내장 Postgres를 멈추기까지의 상한(pg_ctl과 그 뒤 확인). 결과 줄(POSTGRES_NOT_STOPPED)에 실린다.
export const cleanupTimeoutMs = 15_000;
