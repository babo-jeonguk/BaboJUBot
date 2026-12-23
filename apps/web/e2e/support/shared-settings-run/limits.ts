// 설정과 시험 파일이 같이 쓰는 시한.

/** 안쪽 시험 하나의 시한(설정 `timeout`). 시험 본문의 화면 조작과 API 요청을 담는다. */
export const checkTimeoutMs = 60_000;

/**
 * 느린 연결 하나를 만들거나 닫는 상한, 그리고 늦은 저장의 PUT 하나의 상한(late-save.check.ts). 셀 수 없는 몫이라 시험이 정한다: 같은
 * 컴퓨터의 E2E 서버에 보내는 요청 하나다.
 */
export const slowRequestMs = 10_000;
