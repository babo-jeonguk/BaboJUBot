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
      }[] = [];
      for await (const event of run({ files: [childFile], signal })) {
        if (event.type === "test:fail")
          seen.push({
            type: event.type,
            name: event.data.name,
            cause: crossed(event.data.details.error),
          });
        else if (event.type === "test:pass")
          seen.push({ type: event.type, name: event.data.name });
        else if (event.type === "test:stdout")
          seen.push({ type: event.type, message: event.data.message });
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
          stages: {
            waiting: [],
            inProgress: [
              { kind: "acquisition", stage: undefined, cancelled: false },
            ],
          },
        },
      },
      {
        type: "test:fail",
        name: "fails by itself after its tier",
        cause: { ...passed, stages: { waiting: [], inProgress: [] } },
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
