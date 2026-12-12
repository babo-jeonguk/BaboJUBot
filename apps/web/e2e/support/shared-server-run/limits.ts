// 설정과 바깥 시험(../shared-server.spec.ts)이 같이 쓰는 시한. 시험 파일(`*.check.*`)과 따로 두어 바깥 시험이 불러도 안쪽 시험을 등록하지 않는다.

/** 안쪽 시험 하나(공용 서버의 /api/health 조회)의 시한. 같은 컴퓨터의 서버에 보내는 요청 하나라 셀 수 없는 몫으로 시험이 정한다. */
export const serverCheckMs = 30_000;
