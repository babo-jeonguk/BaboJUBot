// chaos 하네스 시험(chaos-harness.test.mjs)의 단계 code. JavaScript 시험 파일은 선언 병합을 쓸 수 없어 이 파일에 모은다.
export {};

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험이 쓸 임시 폴더 만들기. */
    CHAOS_FOLDER: Record<string, never>;
    /** 남긴 장면 홈의 Postgres가 돌지 않음을 한 번 보기까지. */
    CHAOS_HOME_POSTGRES: Record<string, never>;
    /** chaos 실행 하나가 끝나기까지. */
    CHAOS_RUN: Record<string, never>;
    /** 장면 본문이 멈춤을 기다리기 시작하기까지. */
    CHAOS_SCENE_HELD: Record<string, never>;
    /** 장면 본문이 멈춤을 기다리기 전에 시작했음을 알리기까지. */
    CHAOS_SCENE_STARTED: Record<string, never>;
    /** 관문을 거치는 실행 하나가 끝나기까지. */
    CHAOS_GATE_RUN_ONE: Record<string, never>;
    /** 증거 파일 쓰기(`writeEvidence`)가 끝나기까지. */
    CHAOS_EVIDENCE_WRITE: Record<string, never>;
    /** 직접 얻은 장면 서버 만들기. */
    CHAOS_SCENE_SERVER: Record<string, never>;
    /** 장면 서버의 정리(`dispose`)가 끝나기까지. */
    CHAOS_SCENE_DISPOSE: Record<string, never>;
    /** 장면 서버의 정리가 폴더가 놓이기를 기다리며 다시 볼 때를 걸기까지. */
    CHAOS_RELEASE_AWAITED: Record<string, never>;
    /** 감독 실행기까지 그 폴더를 놓은 것이 보이기까지. */
    CHAOS_SUPERVISOR_LET_GO: Record<string, never>;
    /** 장면 서버의 시작이 끝나거나 거절되기까지. */
    CHAOS_SERVER_START: Record<string, never>;
    /** 장면 서버가 서버 프로그램을 띄우기까지. */
    CHAOS_SERVER_LAUNCHED: Record<string, never>;
    /** 장면 서버가 강제로 끝나기까지. */
    CHAOS_SERVER_KILLED: Record<string, never>;
    /** 남은 프로세스 시험의 그룹 대표가 끝나기까지. */
    CHAOS_LEADER_EXIT: Record<string, never>;
  }
}
