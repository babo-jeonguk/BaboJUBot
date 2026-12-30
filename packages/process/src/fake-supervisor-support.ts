// 감독 실행기의 약속으로 답하는 가짜 실행기를 띄우는 쪽: 그 프로그램의 자리와 설정, 시험이 알아볼 값.
import { fileURLToPath } from "node:url";
import { supervisorProtocol } from "./supervised.ts";

/** `node <이 파일> <설정 JSON>`으로 띄우고, 넷째 핸들을 제어 통로로 준다. */
export const fakeSupervisorProgram = fileURLToPath(
  new URL("../test-fixtures/fake-supervisor.ts", import.meta.url)
);

/**
 * 답한 뒤의 끝. 스스로 끝나는 가짜는 서버가 강제로 끝내는 일과 경합하므로, 스스로 끝나는 것이 그 장면일 때만 고른다.
 * `when-stopped`는 끄기 요청에 답한 뒤에야 끝나고, `gate`가 있으면 그 생명선에 붙어 시험이 끝내라고 할 때까지 남는다. `stop-unanswered`는 그 요청에 답하지도 끝나지도 않는다.
 */
export type FakeEnding =
  | { kind: "after-answering" }
  | { kind: "stop-unanswered" }
  | {
      kind: "when-stopped";
      replies: readonly [string, ...string[]];
      exitCode: number;
      gate?: { port: number; name: string };
    };

export type FakeSupervisor = {
  /** 첫 메시지. 없으면 이 판의 인사다. */
  hello?: string;
  /** 시작 요청을 받으면 띄울 대표. 없으면 띄우지 않는다. */
  leader?: {
    command: readonly string[];
    /** 대표의 출력을 이 프로그램의 출력으로 물려주는지. */
    stdout: "ignore" | "inherit";
    /** 따로 된 그룹으로 띄우고 놓아 이 프로그램과 함께 끝나지 않게 하는지. */
    detached: boolean;
    /** 대표의 끝을 `exit`·`exit-signal`로 알리는지. */
    reportsExit: boolean;
  };
  /** 시작 요청을 다 읽은 뒤 쓰는 답. `PID`는 대표(없으면 이 프로그램)의 번호로 바뀐다. */
  answers: readonly string[];
  ending: FakeEnding;
  /** 받은 SIGTERM과 스스로 끝난 코드를 한 줄씩 남길 파일. 강제로 끝나면 끝난 코드가 없다. */
  endLog?: string;
};

/** 같은 약속 판이지만 첫 메시지에 시작 시각과 부팅의 칸이 없는 실행기. */
export const unnamedStart = {
  hello: `babojubot-supervisor ${supervisorProtocol}`,
  answers: [],
  ending: {
    kind: "when-stopped",
    replies: ["ended"],
    exitCode: 0,
  },
} satisfies FakeSupervisor;

/** 아는 요청 밖의 메시지를 받았다: 시험은 이 끝을 약속 위반으로 본다. */
export const protocolBreakExit = 86;
