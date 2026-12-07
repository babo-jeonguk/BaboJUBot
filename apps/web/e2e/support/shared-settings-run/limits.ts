import { outerMarginMs } from "@babojubot/process/test-support";

// 전역 설정 정리 시험의 안쪽 실행(이 폴더)이 쓰는 시한. 설정(playwright.config.ts)·시험 파일과 바깥 시험(../shared-settings.spec.ts)이
// 같은 이름을 쓴다. 시험 파일(`*.check.*`)과 따로 두어, 바깥 시험이 불러도 안쪽 시험을 등록하지 않는다.

/** 안쪽 시험 하나의 시한(설정 `timeout`). 시험 본문의 화면 조작과 API 요청을 담는다. */
export const checkTimeoutMs = 60_000;

/**
 * 느린 연결 하나를 만들거나 닫는 상한, 그리고 늦은 저장의 PUT 하나의 상한(late-save.check.ts). 셀 수 없는 몫이라 시험이 정한다: 같은
 * 컴퓨터의 E2E 서버에 보내는 요청 하나다.
 */
export const slowRequestMs = 10_000;

/**
 * 늦은 저장 fixture(late-save.check.ts `lateSave`, 시한 없는 fixture)가 시험 시한 밖에서 쓰는 상한: 느린 연결 만들기, 정리에서 늦은 저장의
 * 끝 확인(`slowRequestMs + outerMarginMs`)과 느린 연결 닫기. 안쪽 시험 가운데 시한 밖 fixture가 가장 긴 것이다.
 */
export const lateSaveFixtureMs =
  slowRequestMs + (slowRequestMs + outerMarginMs) + slowRequestMs;
