import { run } from "node:test";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { failureOf } from "./failure-of-support.ts";
import { ownedTestOn } from "./owned-test-support.ts";
import { TestResourceMisuse } from "./resource-owner-failure.ts";
import { stagesOf, type StageTimeout } from "./stage-timeout.ts";
import { testFolders } from "./test-folders.ts";
import { manualClock } from "./test-support.ts";
import { stageTierMs } from "./test-tiers.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 자식 node:test 실행이 끝나기까지. */
    NODE_CHILD_RUN: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });

const childFile = fileURLToPath(
  new URL("./owned-test-run/past-tier.check.ts", import.meta.url)
);

/** 다른 프로세스에서 건너온 실패의 원인: class는 `Error`로 바뀌고 자기 필드는 남는다. */
type Crossed = Pick<
  StageTimeout,
  "name" | "budget" | "tier" | "ms" | "waiting" | "inProgress"
>;

/** 원인이 단계 진단을 담지 않으면 그 이름만 남긴다(자식이 시험 전에 실패한 경우 등). */
const crossed = (error: unknown) => {
  const { cause } = error as { cause?: Partial<Crossed> };
  if (cause?.waiting === undefined || cause.inProgress === undefined)
    return { name: cause?.name };
  const { name, budget, tier, ms, waiting, inProgress } = cause;
  return { name, budget, tier, ms, stages: stagesOf({ waiting, inProgress }) };
};

it("fails a node:test test past its tier after its cleanup ran, and sends a body failure after the tier to the late failures", async () => {
  const events = await owner.step(
    "NODE_CHILD_RUN",
    async (signal) => {
      const seen: {
        type: string;
        name?: string;
        message?: string;
        cause?: unknown;
        round?: unknown[];
      }[] = [];
      for await (const event of run({ files: [childFile], signal })) {
        if (event.type === "test:fail")
          seen.push({
            type: event.type,
            name: event.data.name,
            cause: crossed(event.data.details.error),
            round: [],
          });
        else if (event.type === "test:pass")
          seen.push({ type: event.type, name: event.data.name, round: [] });
        else if (event.type === "test:stdout")
          seen.push({ type: event.type, message: event.data.message });
        // 시험의 진단은 그 시험의 결과 바로 뒤에 온다. 실행 전체의 요약 진단은 시험 파일 위치가 없다.
        else if (
          event.type === "test:diagnostic" &&
          event.data.file !== undefined
        ) {
          const result = seen.findLast(({ round }) => round !== undefined);
          if (!result?.round)
            throw new Error("a test diagnostic came before any test result");
          result.round.push(JSON.parse(event.data.message));
        }
      }
      return seen;
    },
    { cancel: { endMs: stageTierMs.step } }
  );
  const passed = {
    name: "StageTimeout",
    budget: "test",
    tier: "quick",
    ms: 60_000,
  };
  const round = (waiting: { code: string; progress: string }[]) => [
    {
      tier: "quick",
      runnerMs: 365_000,
      budget: { ms: 60_000, stages: { waiting, inProgress: [] } },
      failures: [],
    },
  ];
  const inStage = [{ code: "NODE_NEVER_SIGNALLED", progress: "none" }];
  // 자식의 출력 줄은 결과 사건과 섞여 오는 차례가 정해져 있지 않아 갈래마다 본다.
  expect({
    output: events.filter(({ type }) => type === "test:stdout"),
    results: events.filter(({ type }) => type !== "test:stdout"),
  }).toEqual({
    output: [
      { type: "test:stdout", message: "released\n" },
      { type: "test:stdout", message: "late: LateStageFailure\n" },
    ],
    results: [
      {
        type: "test:fail",
        name: "stays outside any stage past its tier",
        cause: {
          ...passed,
          stages: { waiting: [], inProgress: [] },
        },
        round: round([]),
      },
      {
        type: "test:fail",
        name: "fails by itself after its tier",
        cause: { ...passed, stages: { waiting: [], inProgress: [] } },
        round: round([]),
      },
      {
        type: "test:fail",
        name: "waits in a stage past its tier",
        cause: { ...passed, stages: { waiting: inStage, inProgress: [] } },
        round: round(inStage),
      },
    ],
  });
});

it("refuses a tier the tier module does not have before declaring the node:test test", () => {
  expect(() =>
    ownedTestOn(
      manualClock(),
      "never declared",
      // @ts-expect-error 형을 우회한 티어 이름
      "unheard of",
      async () => undefined
    )
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: { code: "UNKNOWN_TIER", tier: "unheard of" },
    })
  );
});
