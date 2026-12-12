import { stagesNamed, type WaitingStage } from "./within-support.ts";

/** 기한 하나를 단계들이 나눠 쓰는 정리 단계. 기한이 지나면 그때 기다리던 단계(`waiting`)를 함께 담는다. */
export type TestResourceDeadlineStage =
  "release" | "judgement" | "release after the end";

/** 시한 하나로 기다리는 단계. */
export type TestResourceLimitStage =
  | "acquisition"
  | "acquisition on the real clock"
  | "step"
  | "acquisition before its end";

type TimeoutDetail =
  | {
      code: "TIMEOUT";
      stage: TestResourceDeadlineStage;
      what: string;
      ms: number;
      waiting: readonly WaitingStage[];
    }
  | {
      code: "TIMEOUT";
      stage: TestResourceLimitStage;
      what: string;
      ms: number;
    };

export type TestResourceFailureDetail =
  | { code: "CLOSED" }
  | TimeoutDetail
  | { code: "END_UNCONFIRMED"; what: string; after: "start" | "release" }
  | { code: "FAILED_AFTER_CLEANUP"; what: string }
  | { code: "UNRECEIVED_FAILURE"; what: string }
  | { code: "NO_OUTCOME"; what: string }
  | { code: "ACQUIRED_NOT_REFUSED"; what: string }
  | { code: "ENDED_BEFORE_ARRIVAL"; what: string };

type TestResourceFailureCode = TestResourceFailureDetail["code"];

function deadlineSummary(
  stage: TestResourceDeadlineStage,
  what: string,
  ms: number
) {
  switch (stage) {
    case "release":
      return `${what} did not stop within ${ms} ms`;
    case "judgement":
      return `${what} did not confirm its end after its start failed within ${ms} ms`;
    case "release after the end":
      return `${what} was not released within ${ms} ms`;
  }
}

function timedOut(detail: TimeoutDetail) {
  const { what, ms } = detail;
  switch (detail.stage) {
    case "release":
    case "judgement":
    case "release after the end":
      return deadlineSummary(detail.stage, what, ms);
    case "acquisition":
      return `the acquisition of ${what} did not end within ${ms} ms`;
    case "acquisition on the real clock":
      return `the acquisition of ${what} did not end on the real clock within ${ms} ms`;
    case "step":
      return `${what} did not end within ${ms} ms`;
    case "acquisition before its end":
      return `${what} was not acquired before its end within ${ms} ms`;
  }
}

/** 실패의 글에서 기다리던 단계를 뺀 앞부분. 기다리던 단계를 담지 않는 실패는 글 전체다. */
function testResourceSummary(detail: TestResourceFailureDetail) {
  switch (detail.code) {
    case "CLOSED":
      return "the test folders were already cleaned up";
    case "TIMEOUT":
      return timedOut(detail);
    case "END_UNCONFIRMED":
      return `${detail.what} did not confirm its end after its ${detail.after} failed`;
    case "FAILED_AFTER_CLEANUP":
      return `${detail.what} failed after the cleanup stopped waiting for it`;
    case "UNRECEIVED_FAILURE":
      return `${detail.what} failed`;
    case "NO_OUTCOME":
      return `the acquisition of ${detail.what} ended without a recorded outcome`;
    case "ACQUIRED_NOT_REFUSED":
      return `${detail.what}: it was acquired`;
    case "ENDED_BEFORE_ARRIVAL":
      return `${detail.what}: the work ended before it arrived`;
  }
}

export function testResourceMessage(detail: TestResourceFailureDetail) {
  const summary = testResourceSummary(detail);
  return "waiting" in detail
    ? `${summary}${stagesNamed(detail.waiting)}`
    : summary;
}

/** 시험 자원 소유자(`testFolders`)의 실패. `what`은 획득에 준 이름이거나 부른 쪽이 준 기다림의 이름이다. */
export class TestResourceFailure extends Error {
  override readonly name = "TestResourceFailure";
  readonly code: TestResourceFailureCode;
  readonly detail: TestResourceFailureDetail;
  /** 글에서 기다리던 단계를 뺀 앞부분(기한이 지난 정리 단계가 아니면 글 전체). */
  readonly summary: string;
  constructor(detail: TestResourceFailureDetail, options?: ErrorOptions) {
    super(testResourceMessage(detail), options);
    this.summary = testResourceSummary(detail);
    this.code = detail.code;
    this.detail = detail;
  }
}

type TestResourceMisuseDetail =
  | { code: "NOT_ACQUISITION"; what: string }
  | { code: "END_NOT_ACQUISITION" }
  | {
      code: "WAITS_LONGER";
      what: string;
      acquisition: string;
      ms: number;
      startMs: number;
    }
  | { code: "NOT_FOLDER_PATH"; what: string; valueType: string }
  | { code: "NO_RELEASE"; what: string }
  | { code: "NOT_OWNER" };

type TestResourceMisuseCode = TestResourceMisuseDetail["code"];

function misuseMessage(detail: TestResourceMisuseDetail) {
  switch (detail.code) {
    case "NOT_ACQUISITION":
      return `${detail.what}: the awaited promise is not an acquisition of these test folders`;
    case "END_NOT_ACQUISITION":
      return "the value to end is not an acquisition of these test folders";
    case "WAITS_LONGER":
      return `${detail.what}: the test waits ${detail.ms} ms for ${detail.acquisition}, longer than its owner confirms its end (${detail.startMs} ms); give the acquisition the named limit the test waits with as its startMs`;
    case "NOT_FOLDER_PATH":
      return `${detail.what} was acquired as ${detail.valueType}, not a folder path; it is not removed`;
    case "NO_RELEASE":
      return `${detail.what} has no release to run before the cleanup; the cleanup ends it`;
    case "NOT_OWNER":
      return "the owner was not made by testFolders";
  }
}

/** 소유자의 입구를 잘못 쓴 것. 형이 막는 것을 우회했거나 형이 가리지 못하는 쓰임이다. */
export class TestResourceMisuse extends TypeError {
  override readonly name = "TestResourceMisuse";
  readonly code: TestResourceMisuseCode;
  readonly detail: TestResourceMisuseDetail;
  constructor(detail: TestResourceMisuseDetail) {
    super(misuseMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}
