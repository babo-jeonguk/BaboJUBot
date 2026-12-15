// scripts·.agents 시험의 단계 code. JavaScript 시험 파일은 선언 병합을 쓸 수 없어 이 파일 한 곳에 모은다.
// 모듈로 두어야 아래가 그 입구의 단계 code 목록에 더하는 보탬이 된다(가져오기 없이).
export {};

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험이 쓸 임시 폴더 만들기. */
    SCRIPT_TEST_FOLDER: Record<string, never>;
    /** 시험이 띄운 자식 프로그램의 끝 관찰. */
    SCRIPT_CHILD_EXIT: Record<string, never>;
  }
}
