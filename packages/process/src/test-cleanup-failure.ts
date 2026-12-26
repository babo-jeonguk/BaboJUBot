type TreeRunDetail =
  | { code: "NOT_STARTED"; what: string; reason: string }
  | {
      code: "STOPPED";
      what: string;
      stoppedBy: "limit" | "output" | "aborted";
      stderr: string;
    };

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
  }
}

/** 시험이 트리로 끝까지 돌린 실행(`ownedTreeRun`)이 시작하지 못했거나 상한으로 꺼졌다. */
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

type TestAcquireDetail =
  | { code: "RELEASED_BEFORE_CLOSE"; what: string }
  | { code: "CLOSED_BEFORE_CONNECT"; what: string }
  | { code: "RUN_FAILURE_UNTAKEN"; what: string }
  | { code: "RUN_NO_END_STEP"; what: string };

function testAcquireMessage(detail: TestAcquireDetail) {
  switch (detail.code) {
    case "RELEASED_BEFORE_CLOSE":
      return `${detail.what} was released before its close was heard`;
    case "CLOSED_BEFORE_CONNECT":
      return `${detail.what} closed before it connected`;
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
  constructor(detail: TestAcquireDetail, options?: ErrorOptions) {
    super(testAcquireMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}
