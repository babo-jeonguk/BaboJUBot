import { expect, it } from "vitest";
import { failureOf } from "./failure-of-support.ts";
import {
  callSiteOf,
  StageTimeout,
  stagesOf,
  timedOutAt,
  type InProgress,
} from "./stage-timeout-support.ts";

const step = (what: string, elapsedMs: number): InProgress => ({
  kind: "step",
  what,
  stage: "RELEASE",
  capMs: 30_000,
  elapsedMs,
  cancelled: false,
});

// 글의 형식은 이 class의 계약이라 이 파일만 글 전체를 비교한다. 다른 시험은 구조 필드만 본다.
it("names a stage that did not end within its cap, what was running and its subject", () => {
  const failure = new StageTimeout({
    budget: "stage",
    stage: "FOLDER_REMOVE",
    subject: { folder: "/tmp/a" },
    ms: 10_000,
    what: "removing the run folder",
    waiting: [{ code: "RELEASE", what: "closing", doing: "flushing" }],
    inProgress: [
      {
        kind: "release",
        what: "a test server",
        stage: undefined,
        capMs: 30_000,
        elapsedMs: 12_000,
        cancelled: true,
      },
    ],
  });
  expect(failure).toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "FOLDER_REMOVE",
      subject: { folder: "/tmp/a" },
      tier: undefined,
      ms: 10_000,
    })
  );
  expect(failure.message).toBe(
    [
      "FOLDER_REMOVE (removing the run folder) did not end within 10000 ms",
      "waiting: RELEASE (closing): flushing",
      "in progress, longest first:",
      "- release a test server, cap 30000 ms, 12000 ms in, cancelled",
    ].join("\n")
  );
});

it("names the tier a test ran out of and lists at most twenty cut entries, longest first", () => {
  const entries = Array.from({ length: 21 }, (_, at) =>
    step(at === 20 ? "x".repeat(300) : `step ${at}`, 1_000 + at)
  );
  const failure = new StageTimeout({
    budget: "test",
    tier: "quick",
    ms: 60_000,
    waiting: [{ code: "RELEASE" }],
    inProgress: entries,
  });
  expect(failure).toEqual(
    failureOf(StageTimeout, {
      budget: "test",
      stage: undefined,
      subject: undefined,
      tier: "quick",
      ms: 60_000,
      inProgress: entries,
    })
  );
  const longest = `- step ${"x".repeat(300)} [RELEASE], cap 30000 ms, 1020 ms in`;
  expect(failure.message).toBe(
    [
      "the test did not end within its quick tier of 60000 ms",
      "waiting: RELEASE",
      "in progress, longest first:",
      longest.slice(0, 200),
      ...Array.from(
        { length: 19 },
        (_, at) =>
          `- step step ${19 - at} [RELEASE], cap 30000 ms, ${1_019 - at} ms in`
      ),
      "- and 1 more",
    ].join("\n")
  );
});

it("keeps the text out of the fields a test can compare", () => {
  const failure = new StageTimeout({
    budget: "stage",
    stage: "RELEASE",
    subject: {},
    ms: 1,
    what: "a release",
  });
  expect(failure).not.toEqual(
    // @ts-expect-error: 글(`what`)은 필드가 아니다.
    failureOf(StageTimeout, { what: "a release" })
  );
  expect(failure).not.toEqual(
    // @ts-expect-error: 글(`summary`)은 비교할 수 있는 필드가 아니다.
    failureOf(StageTimeout, { summary: "RELEASE (a release) did not end" })
  );
});

it("refuses a code the registry does not hold and a subject of another stage", () => {
  const unknown = () =>
    // @ts-expect-error: 등록하지 않은 code다.
    new StageTimeout({ budget: "stage", stage: "NOT_A_STAGE", ms: 1 });
  const mismatched = () =>
    new StageTimeout({
      budget: "stage",
      stage: "FOLDER_REMOVE",
      // @ts-expect-error: FOLDER_REMOVE의 구조 필드는 `folder`다.
      subject: {},
      ms: 1,
    });
  expect([unknown, mismatched].map((make) => make().budget)).toEqual([
    "stage",
    "stage",
  ]);
});

it("projects the waiting stages and the entries in progress without times or text", () => {
  const failure = new StageTimeout({
    budget: "test",
    tier: "process",
    ms: 300_000,
    waiting: [
      { code: "RELEASE", what: "closing", doing: "flushing" },
      { code: "JUDGEMENT", progressFailure: new Error("unreadable") },
      { code: "FOLDER_REMOVE" },
    ],
    inProgress: [
      step("first", 9),
      {
        kind: "acquisition",
        what: "a server",
        stage: undefined,
        capMs: 120_000,
        elapsedMs: 3,
        cancelled: true,
      },
    ],
  });
  expect(stagesOf(failure)).toEqual({
    waiting: [
      { code: "RELEASE", progress: "read" },
      { code: "JUDGEMENT", progress: "unread" },
      { code: "FOLDER_REMOVE", progress: "none" },
    ],
    inProgress: [
      { kind: "step", stage: "RELEASE", cancelled: false },
      { kind: "acquisition", stage: undefined, cancelled: true },
    ],
  });
});

it("keeps the timeout's own stack when the call site has no frames", () => {
  const failure = new StageTimeout({
    budget: "stage",
    stage: "RELEASE",
    subject: {},
    ms: 1_000,
  });
  const { stack } = failure;
  expect(timedOutAt(failure, {})).toBe(failure);
  // 부른 적 없는 입구를 넘기면 남는 프레임이 없다.
  expect(
    timedOutAt(
      failure,
      callSiteOf(() => undefined)
    )
  ).toBe(failure);
  expect(failure.stack).toBe(stack);
});
