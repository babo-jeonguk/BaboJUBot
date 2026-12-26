import type { TierName } from "./test-tiers.ts";
import type { StageCode } from "./within-support.ts";

export type TestResourceFailureDetail =
  | { code: "CLOSED" }
  | {
      code: "END_UNCONFIRMED";
      what: string;
      after: "start" | "release" | "cancel";
    }
  | { code: "USERS_UNCONFIRMED"; what: string; held: readonly string[] }
  | { code: "EARLIER_ROUND_HELD"; held: readonly string[] }
  | {
      code: "CHAIN_FOLDERS_CROSS";
      chain: string;
      folder: string;
      other: string;
      otherFolder: string;
    }
  | {
      code: "CHAIN_FOLDER_UNCHECKED";
      chain: string;
      folder: string;
      other: string;
      otherWhat: string;
    }
  | { code: "FAILED_AFTER_CLEANUP"; what: string }
  | { code: "UNRECEIVED_FAILURE"; what: string }
  | { code: "NO_OUTCOME"; what: string }
  | { code: "ACQUIRED_NOT_REFUSED"; what: string }
  | { code: "ENDED_BEFORE_ARRIVAL"; what: string };

type TestResourceFailureCode = TestResourceFailureDetail["code"];

export function testResourceMessage(detail: TestResourceFailureDetail) {
  switch (detail.code) {
    case "CLOSED":
      return "the test folders were already cleaned up";
    case "END_UNCONFIRMED":
      return unconfirmedEndMessage(detail.what, detail.after);
    case "USERS_UNCONFIRMED":
      return `${detail.what} did not confirm that it stopped using the test's resources after it was cancelled; ${detail.held.length} release(s) it may still use wait for its end`;
    case "EARLIER_ROUND_HELD":
      return `an earlier test still holds ${detail.held.length} release(s) that a call it could not confirm ended may still use (${detail.held.join(", ")}); this test did not start`;
    case "CHAIN_FOLDERS_CROSS":
      return `${detail.chain} kept its folder ${detail.folder}: ${detail.other} removes ${detail.otherFolder} at the same time and one lies inside the other`;
    case "CHAIN_FOLDER_UNCHECKED":
      return `${detail.chain} kept its folder ${detail.folder}: the folder of ${detail.otherWhat} in ${detail.other} was not known, so it could not be checked apart`;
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

/** 시험 자원 소유자(`testFolders`)의 실패. `what`은 획득에 준 이름이거나 부른 쪽이 준 기다림의 이름이다. */
export class TestResourceFailure extends Error {
  override readonly name = "TestResourceFailure";
  readonly code: TestResourceFailureCode;
  readonly detail: TestResourceFailureDetail;
  constructor(detail: TestResourceFailureDetail, options?: ErrorOptions) {
    super(testResourceMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

type TestResourceMisuseDetail =
  | { code: "NOT_ACQUISITION"; what: string }
  | { code: "END_NOT_ACQUISITION" }
  | { code: "NOT_FOLDER_PATH"; what: string; valueType: string }
  | { code: "NO_RELEASE"; what: string }
  | { code: "INVALID_SYNC_RESTORE_RESULT"; what: string; kind: string }
  | { code: "NESTED_TWICE" }
  | { code: "NOT_OBSERVATION"; stage: StageCode }
  | {
      code: "CAP_OVER_BUDGET";
      what: string;
      capMs: number;
      tier: TierName;
      budgetMs: number;
    }
  | { code: "UNCANCELLABLE_CAP"; what: string; capMs: number }
  | { code: "JUDGED_INDEPENDENT_START"; what: string }
  | { code: "CROSS_CHAIN"; what: string; chain: string; from: string }
  | { code: "SHARED_AFTER_SEPARATE"; what: string }
  | { code: "RUN_FOLDER_REAL_USER"; what: string; folder: string }
  | { code: "RESTORE_IN_SEPARATE"; what: string }
  | { code: "STAGED_IN_SEPARATE"; what: string }
  | { code: "SEPARATE_IN_SEPARATE"; what: string }
  | { code: "USERS_OVER_END"; what: string; usersMs: number; endMs: number }
  | {
      code: "CLEANUP_OVER_LIMIT";
      what: string;
      wMs: number;
      chain: readonly CleanupTerm[];
    }
  | { code: "RUNNER_STATE"; state: "status" | "round"; actual: string }
  | {
      code: "RUNNER_STATE";
      state: "timeout";
      expectedMs: number;
      actual: string;
    }
  | { code: "UNKNOWN_TIER"; tier: string }
  | { code: "HOLDER_MISMATCH"; name: string }
  | { code: "LIFELINE_NAME_TAKEN"; name: string }
  | { code: "LIFELINE_NAME_NUMBERED"; name: string }
  | { code: "SUITE_UNDECLARED" }
  | { code: "SUITE_UNREADABLE"; value: string }
  | { code: "SUITE_OWNERLESS"; suite: string }
  | { code: "SUITE_TIER"; suite: string; tier: TierName; suiteTier: TierName }
  | {
      code: "LIMIT_NOT_DURATION";
      limit:
        | "cap"
        | "releaseCap"
        | "judgementCap"
        | "endMs"
        | "usersMs"
        | "suiteSetupMs";
      value: string;
    };

/** 정리 시한의 합을 이루는 항 하나: 어느 획득(`what`)의 어느 단계(`term`)가 몇 ms(`ms`)인지. */
export type CleanupTerm = {
  what: string;
  term:
    | "end confirmation"
    | "users' end"
    | "end confirmation beside the releases"
    | "release"
    | "release or judgement"
    | "independent release"
    | "judgement"
    | "release after the end"
    | "folder removal"
    | "nested round"
    | "outer cleanup";
  ms: number;
};

type TestResourceMisuseCode = TestResourceMisuseDetail["code"];

function unconfirmedEndMessage(
  what: string,
  after: "start" | "release" | "cancel"
) {
  switch (after) {
    case "start":
    case "release":
      return `${what} did not confirm its end after its ${after} failed`;
    case "cancel":
      return `${what} did not confirm its end after it was cancelled`;
  }
}

function runnerStateMessage(
  detail: Extract<TestResourceMisuseDetail, { code: "RUNNER_STATE" }>
) {
  switch (detail.state) {
    case "timeout":
      return `the runner's timeout ${detail.actual} is not the ${detail.expectedMs} ms of the test tier`;
    case "status":
      return `the runner's body result ${detail.actual} is not one the owner knows`;
    case "round":
      return `the runner opened a test while its round was still ${detail.actual}`;
  }
}

function misuseMessage(detail: TestResourceMisuseDetail) {
  switch (detail.code) {
    case "NOT_ACQUISITION":
      return `${detail.what}: the awaited promise is not an acquisition of these test folders`;
    case "END_NOT_ACQUISITION":
      return "the value to end is not an acquisition of these test folders";
    case "NOT_FOLDER_PATH":
      return `${detail.what} was acquired as ${detail.valueType}, not a folder path; it is not removed`;
    case "NO_RELEASE":
      return `${detail.what} has no release to run before the cleanup; the cleanup ends it`;
    case "INVALID_SYNC_RESTORE_RESULT":
      return `${detail.what}: a restore gave back a ${detail.kind}; a restore runs to its end at once and gives back nothing`;
    case "NESTED_TWICE":
      return "a round under test cannot hold another round under test: the shared cleanup limit counts one level";
    case "NOT_OBSERVATION":
      return `${detail.stage}: the awaited value is not an observation made by this owner`;
    case "CAP_OVER_BUDGET":
      return `${detail.what}: its cap of ${detail.capMs} ms is longer than the ${detail.tier} tier of ${detail.budgetMs} ms`;
    case "UNCANCELLABLE_CAP":
      return `${detail.what}: a cap of ${detail.capMs} ms is longer than the boot stage; declare how it is cancelled`;
    case "JUDGED_INDEPENDENT_START":
      return `${detail.what}: a start judged on its refusal is released in the ordered releases, since its judgement runs after them`;
    case "CROSS_CHAIN":
      return `${detail.what} is cleaned with ${detail.chain}, beside ${detail.from}: a chain cleaned beside another cannot use what the other releases`;
    case "RUN_FOLDER_REAL_USER":
      return `${detail.what}: ${detail.folder} is under the test run folder, which is removed whole without confirming the end of what uses it; only doubles may use folders there`;
    case "SHARED_AFTER_SEPARATE":
      return `${detail.what}: what the test acquires after a chain cleaned on its own is released after every chain, so it cannot come later than them`;
    case "RESTORE_IN_SEPARATE":
      return `${detail.what}: a restore changes what every chain cleaned side by side sees, so it belongs outside the chains`;
    case "STAGED_IN_SEPARATE":
      return `${detail.what}: a staged call's users' end holds back only the releases of its own chain, so it belongs outside the chains`;
    case "SEPARATE_IN_SEPARATE":
      return `${detail.what}: a chain cleaned on its own cannot hold another one`;
    case "USERS_OVER_END":
      return `${detail.what}: its users' end limit of ${detail.usersMs} ms is longer than its end limit of ${detail.endMs} ms`;
    case "CLEANUP_OVER_LIMIT":
      return `${detail.what} would make the cleanup take up to ${detail.wMs} ms: ${detail.chain.map(({ what, term, ms }) => `${term} of ${what} ${ms} ms`).join(" + ")}`;
    case "RUNNER_STATE":
      return runnerStateMessage(detail);
    case "UNKNOWN_TIER":
      return `${detail.tier} is not a test tier`;
    case "LIFELINE_NAME_TAKEN":
      return `${detail.name}: a lifeline name is reserved once`;
    case "LIFELINE_NAME_NUMBERED":
      return `${detail.name}: a name ending in # and a number is only given to the programs of a name reserved for many`;
    case "HOLDER_MISMATCH":
      return `${detail.name}: the lifeline watch is not one acquireLifelines gave back`;
    case "SUITE_UNDECLARED":
      return "no suite context reached this test file; run it through its suite (the suite's Vitest config, or node scripts/run-node-tests.mjs for node:test) and declare the suite's tier and owner in scripts/test-suites.ts";
    case "SUITE_UNREADABLE":
      return `the suite context ${detail.value} is not a suite name, a test tier and an owner of two booleans`;
    case "SUITE_OWNERLESS":
      return `the suite ${detail.suite} declares no owner for its tests`;
    case "SUITE_TIER":
      return `a ${detail.tier} file runs in the ${detail.suite} suite of the ${detail.suiteTier} tier, whose CI step limit does not cover it`;
    case "LIMIT_NOT_DURATION":
      return `${detail.limit} of ${detail.value} is not a duration in milliseconds`;
  }
}

/** 시험이 넘긴 시간 값(소유자의 상한·놓기 상한·끝 확인, 설정이 준 스위트 준비 시한)은 0 이상의 유한한 ms만 받는다. */
export function refuseNonDuration(
  limit: Extract<
    TestResourceMisuseDetail,
    { code: "LIMIT_NOT_DURATION" }
  >["limit"],
  ms: unknown
): void {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0)
    throw new TestResourceMisuse({
      code: "LIMIT_NOT_DURATION",
      limit,
      value: String(ms),
    });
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
