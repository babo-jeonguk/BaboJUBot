// 실행 전체의 시한. 지나면 멈춤을 요청한 것과 같다. CI 실측 전체 소요(macOS 약 5초, Windows 약 13초)의 9배 이상이다.
export const runTimeoutMs = 120_000;

// 멈춤 요청 뒤 끝나기까지의 시한. 멈춤은 진행 중인 단계가 끝난 뒤에 받으므로 가장 긴 한 단계를 담는다:
// 남은 Postgres 정지(10초) + Postgres 시작(60초) + 닫을 때 정지(30초)와 정리(15초)에 여유를 더했다(packages/db/src/embedded.ts).
export const stopGraceMs = 150_000;
