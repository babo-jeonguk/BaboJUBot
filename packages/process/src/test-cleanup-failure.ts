export type ProcessCheckDetail =
  | { code: "ALIVE_UNKNOWN"; pid: number }
  | { code: "SIGNAL_FAILED"; pid: number; signal: NodeJS.Signals }
  | { code: "STAT_UNREADABLE"; pid: number; file: string };

function processCheckMessage(detail: ProcessCheckDetail) {
  switch (detail.code) {
    case "ALIVE_UNKNOWN":
      return `프로세스 ${detail.pid}가 있는지 확인하지 못했다`;
    case "SIGNAL_FAILED":
      return `프로세스 ${detail.pid}에 ${detail.signal}을 보내지 못했다`;
    case "STAT_UNREADABLE":
      return `프로세스 ${detail.pid}의 상태(${detail.file})를 읽지 못했다`;
  }
}

/** 번호로 프로세스를 묻거나 신호를 보내지 못했다. 원인(`cause`)은 OS 오류다. */
export class ProcessCheckFailure extends Error {
  override readonly name = "ProcessCheckFailure";
  readonly code: ProcessCheckDetail["code"];
  readonly detail: ProcessCheckDetail;
  constructor(detail: ProcessCheckDetail, options?: ErrorOptions) {
    super(processCheckMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

export type TreeRunDetail =
  | { code: "NOT_STARTED"; what: string; reason: string }
  | {
      code: "STOPPED";
      what: string;
      stoppedBy: "limit" | "output" | "aborted";
      stderr: string;
    }
  | { code: "NOT_ENDED"; what: string; ms: number };

const stoppedBy = {
  limit: "at its limit",
  output: "at its output limit",
  aborted: "by its owner's cancel",
} as const;

function treeRunMessage(detail: TreeRunDetail) {
  switch (detail.code) {
    case "NOT_STARTED":
      return `${detail.what} did not start: ${detail.reason}`;
    case "STOPPED":
      return `${detail.what} was stopped ${stoppedBy[detail.stoppedBy]}: ${detail.stderr}`;
    case "NOT_ENDED":
      return `${detail.what} did not end within ${detail.ms} ms`;
  }
}

/** 시험이 트리로 끝까지 돌린 실행(`ownedTreeRun`)이 시작하지 못했거나 상한으로 꺼졌거나 시한 안에 끝나지 않았다. */
export class TreeRunFailure extends Error {
  override readonly name = "TreeRunFailure";
  readonly code: TreeRunDetail["code"];
  readonly detail: TreeRunDetail;
  constructor(detail: TreeRunDetail, options?: ErrorOptions) {
    super(treeRunMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

export type TestAcquireDetail =
  | { code: "LISTEN_TIMEOUT"; what: string; ms: number }
  | { code: "RELEASED_BEFORE_CLOSE"; what: string }
  | { code: "RUN_FAILURE_UNTAKEN"; what: string }
  | { code: "RUN_NO_END_STEP"; what: string };

function testAcquireMessage(detail: TestAcquireDetail) {
  switch (detail.code) {
    case "LISTEN_TIMEOUT":
      return `${detail.what} did not start listening within ${detail.ms} ms`;
    case "RELEASED_BEFORE_CLOSE":
      return `${detail.what} was released before its close was heard`;
    case "RUN_FAILURE_UNTAKEN":
      return `${detail.what} failed and the test did not take its failure`;
    case "RUN_NO_END_STEP":
      return `${detail.what} has no step that confirms its end`;
  }
}

/** 소유자에 맡기는 획득 도움(`acquireListener`·`acquireClosable`·`acquireRun`)의 실패. `what`은 획득에 준 이름이다. */
export class TestAcquireFailure extends Error {
  override readonly name = "TestAcquireFailure";
  readonly code: TestAcquireDetail["code"];
  readonly detail: TestAcquireDetail;
  constructor(detail: TestAcquireDetail) {
    super(testAcquireMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

export type FolderCleanupDetail =
  { code: "CLOSED" } | { code: "REMOVE_TIMEOUT"; folder: string; ms: number };

function folderCleanupMessage(detail: FolderCleanupDetail) {
  switch (detail.code) {
    case "CLOSED":
      return "폴더 정리가 시작된 뒤에는 멈출 것을 맡길 수 없다";
    case "REMOVE_TIMEOUT":
      return `removing ${detail.folder} did not finish within ${detail.ms} ms`;
  }
}

/** 폴더 정리(`folderCleanup`·`removeFolderWithin`)의 실패. */
export class FolderCleanupFailure extends Error {
  override readonly name = "FolderCleanupFailure";
  readonly code: FolderCleanupDetail["code"];
  readonly detail: FolderCleanupDetail;
  constructor(detail: FolderCleanupDetail) {
    super(folderCleanupMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}
