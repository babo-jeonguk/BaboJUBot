// scripts·.agents 시험의 단계 code. JavaScript 시험 파일은 선언 병합을 쓸 수 없어 이 파일 한 곳에 모은다.
// 모듈로 두어야 아래가 그 입구의 단계 code 목록에 더하는 보탬이 된다(가져오기 없이).
export {};

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험이 쓸 임시 폴더 만들기. */
    SCRIPT_TEST_FOLDER: Record<string, never>;
    /** 시험이 저장소의 소스 파일 하나를 읽기까지. */
    SCRIPT_SOURCE_READ: Record<string, never>;
    /** 시험이 띄운 자식 프로그램의 끝 관찰. */
    SCRIPT_CHILD_EXIT: Record<string, never>;
    /** 시험이 띄운 자식 프로그램이 떴는지 관찰. */
    SCRIPT_CHILD_SPAWN: Record<string, never>;
    /** 읽지 않고 끝난 자식에 쓴 입력이 실패하기까지. */
    SCRIPT_CHILD_INPUT_REFUSED: Record<string, never>;
    /** 장면이 명령의 연결을 듣기 시작할 때까지. */
    SCENE_COMMANDS_READY: Record<string, never>;
    /** 장면이 시킨 명령이 그 장면에 연결할 때까지. */
    SCENE_COMMAND_CONNECTED: Record<string, never>;
    /** 장면이 시킨 명령들을 한 번 볼 때까지. */
    SCENE_COMMANDS_LOOKED: Record<string, never>;
    /** 장면이 시킨 명령들의 끝을 확인하기까지. */
    SCENE_COMMANDS_ENDED: Record<string, never>;
    /** 장면 준비가 끝나기를 기다리는 단계. */
    CHAOS_RUN_SCENE_PREPARED: Record<string, never>;
    /** 장면 준비의 거절을 받기까지. */
    CHAOS_RUN_SCENE_PREPARE_REFUSED: Record<string, never>;
    /** 장면 정리가 끝나기를 기다리는 단계. */
    CHAOS_RUN_SCENE_CLEANED_UP: Record<string, never>;
    /** 끝을 확인한 장면 폴더를 지우기까지. */
    CHAOS_RUN_FOLDER_REMOVED: Record<string, never>;
    /** chaos 실행 하나가 끝나기까지. */
    CHAOS_RUN_ENDED: Record<string, never>;
    /** 예산 관문을 거친 실행이 끝나거나 거절되기까지. */
    CHAOS_GATE_RUN: Record<string, never>;
    /** record-cli가 첫 줄을 낼 때까지. */
    RECORD_CLI_FIRST_LINE: Record<string, never>;
    /** 기록 프록시 연결이 열릴 때까지. */
    RECORD_CLI_PROXY_CONNECT: Record<string, never>;
    /** 기록 프록시 연결이 닫힐 때까지. */
    RECORD_CLI_PROXY_CLOSED: Record<string, never>;
    /** 기록 프록시가 요청을 받아 들일 때까지. */
    RECORD_CLI_PROXY_TAKEN: Record<string, never>;
    /** 기록 프록시를 거친 요청 하나의 답까지. */
    RECORD_CLI_PROXY_FETCH: Record<string, never>;
    /** 확인용 서버 도구가 끝나지 않는 열기·닫기를 부를 때까지. */
    CHECK_SERVER_CALL: Record<string, never>;
    /** 확인용 서버 도구가 상한에서 거절하기까지. */
    CHECK_SERVER_REFUSED: Record<string, never>;
    /** 부팅 확인 흐름이 끝나기를 기다리는 단계. */
    BOOT_CHECK_FLOW: Record<string, never>;
    /** 가짜 흐름의 단계 기록이 남을 때까지. */
    BOOT_CHECK_FLOW_REACHED: Record<string, never>;
    /** 가짜 시계에 그 지연의 타이머가 걸릴 때까지. */
    FAKE_TIMER_SET: Record<string, never>;
    /** 가짜 서버 어댑터 호출을 기다리는 단계. */
    BOOT_CHECK_SERVER_CALL: Record<string, never>;
    /** 가짜 Postgres 어댑터 호출을 기다리는 단계. */
    BOOT_CHECK_POSTGRES_CALL: Record<string, never>;
    /** 띄우기 전 가짜 준비 호출이 닿을 때까지. */
    SERVER_LAUNCH_PREPARE_CALL: Record<string, never>;
    /** 지켜보는 가짜 출력 통로가 닫힐 때까지. */
    SERVER_OUTPUT_CLOSED: Record<string, never>;
    /** 시험이 쓴 출력이 `watchOutput`에 닿기까지. */
    SERVER_OUTPUT_RECEIVED: Record<string, never>;
    /** chaos 서버가 가짜 출력 통로를 지켜보기 시작할 때까지. */
    CHAOS_SERVER_OUTPUT_WATCHED: Record<string, never>;
    /** 실제 boot-check 트리의 시작 관찰. */
    BOOT_CHECK_START: Record<string, never>;
    /** 실제 boot-check 트리의 끝 관찰. */
    BOOT_CHECK_EXIT: Record<string, never>;
    /** 끝난 boot-check가 끄기 전에 남긴 폴더와 Postgres 한 번 보기. */
    BOOT_CHECK_LEFTOVERS: Record<string, never>;
    /** boot-check 트리 끄기(그 획득의 놓기). */
    BOOT_CHECK_TREE_STOP: Record<string, never>;
    /** boot-check 트리 놓기 안의 stdout 닫힘(그 획득의 놓기). */
    BOOT_CHECK_STDOUT_CLOSED: Record<string, never>;
    /** boot-check 트리 놓기 안의 stderr 닫힘(그 획득의 놓기). */
    BOOT_CHECK_STDERR_CLOSED: Record<string, never>;
    /** 옛 기본 port를 쥐는 listener의 듣기. */
    BOOT_CHECK_LISTENER: Record<string, never>;
    /** 옛 기본 port listener 닫기(그 획득의 놓기). */
    BOOT_CHECK_LISTENER_CLOSE: Record<string, never>;
  }
}
