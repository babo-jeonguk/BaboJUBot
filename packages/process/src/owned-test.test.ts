import { run } from "node:test";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { failureOf } from "./failure-of-support.ts";
import { ownedTestOn } from "./owned-test-support.ts";
import { TestResourceMisuse } from "./resource-owner-failure.ts";
import { stagesOf, type StageTimeout } from "./stage-timeout.ts";
import { testFolders } from "./test-folders.ts";
import { manualClock } from "./test-support.ts";
import { nodeTestMs, stageTierMs, suiteContextVariable } from "./test-tiers.ts";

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
const suiteFile = fileURLToPath(
  new URL("./owned-test-run/suite-refusal.check.ts", import.meta.url)
);

/** 다른 프로세스에서 건너온 실패의 원인: class는 `Error`로 바뀌고 자기 필드는 남는다. */
type Crossed = Pick<
  StageTimeout,
  "name" | "budget" | "tier" | "ms" | "waiting" | "inProgress"
> & { code: string };

/** 원인이 단계 진단을 담지 않으면 그 이름만 남긴다(자식이 시험 전에 실패한 경우 등). */
const crossed = (error: unknown) => {
  const { cause } = error as { cause?: Partial<Crossed> };
  if (cause?.waiting === undefined || cause.inProgress === undefined)
    return { name: cause?.name, code: cause?.code };
  const { name, budget, tier, ms, waiting, inProgress } = cause;
  return { name, budget, tier, ms, stages: stagesOf({ waiting, inProgress }) };
};

/** 자식이 받는 환경: 바깥 환경에서 스위트 문맥 변수만 정한다(없으면 지운다). 물려받은 문맥으로 판정하지 않는다. */
const withSuite = (suite: string | undefined): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[suiteContextVariable];
  if (suite !== undefined) env[suiteContextVariable] = suite;
  return env;
};

type Seen = {
  type: string;
  name?: string;
  message?: string;
  skip?: string | boolean;
  cause?: unknown;
  round?: unknown[];
};

/** 자식 node:test 실행 하나의 결과·출력·기록. 시험의 진단은 그 시험의 결과 바로 뒤에 온다. 실행 전체의 요약 진단은 시험 파일 위치가 없다. */
const childEvents = (file: string, env: NodeJS.ProcessEnv) =>
  owner.step(
    "NODE_CHILD_RUN",
    async (signal) => {
      const seen: Seen[] = [];
      for await (const event of run({ files: [file], signal, env })) {
        if (event.type === "test:fail")
          seen.push({
            type: event.type,
            name: event.data.name,
            cause: crossed(event.data.details.error),
            round: [],
          });
        else if (event.type === "test:pass")
          seen.push({
            type: event.type,
            name: event.data.name,
            ...(event.data.skip === undefined ? {} : { skip: event.data.skip }),
            round: [],
          });
        else if (event.type === "test:stdout")
          seen.push({ type: event.type, message: event.data.message });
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

it("fails a node:test test past its tier after its cleanup ran, and sends a body failure after the tier to the late failures", async () => {
  const events = await childEvents(
    childFile,
    withSuite(
      JSON.stringify({
        name: "a quick suite",
        tier: "quick",
        owner: { test: true, suite: false },
      })
    )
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

it("refuses every node:test test of a file whose suite context is missing, unreadable (bad JSON, empty, not an object), ownerless or below the file's tier, before its body or skip", async () => {
  const suite = (tier: string, test: boolean) =>
    JSON.stringify({ name: "scripts", tier, owner: { test, suite: false } });
  const refused = (code: string) => {
    const result = (name: string) => ({
      type: "test:fail",
      name,
      cause: { name: "TestResourceMisuse", code },
      round: [
        {
          tier: "process",
          runnerMs: nodeTestMs("process"),
          failures: [code],
        },
      ],
    });
    return {
      output: [],
      results: [result("a process test"), result("a skipped process test")],
    };
  };
  const contexts = {
    missing: undefined,
    unreadable: "{",
    empty: "",
    "not an object": "null",
    ownerless: suite("process", false),
    "below the file": suite("quick", true),
    declared: suite("process", true),
  };
  // 자식의 출력 줄은 결과 사건과 섞여 오는 차례가 정해져 있지 않아 갈래마다 본다.
  const seen: Record<string, { output: Seen[]; results: Seen[] }> = {};
  for (const [context, value] of Object.entries(contexts)) {
    const events = await childEvents(suiteFile, withSuite(value));
    seen[context] = {
      output: events.filter(({ type }) => type === "test:stdout"),
      results: events.filter(({ type }) => type !== "test:stdout"),
    };
  }
  expect(seen).toEqual({
    missing: refused("SUITE_UNDECLARED"),
    unreadable: refused("SUITE_UNREADABLE"),
    empty: refused("SUITE_UNREADABLE"),
    "not an object": refused("SUITE_UNREADABLE"),
    ownerless: refused("SUITE_OWNERLESS"),
    "below the file": refused("SUITE_TIER"),
    declared: {
      output: [{ type: "test:stdout", message: "ran\n" }],
      results: [
        { type: "test:pass", name: "a process test", round: [] },
        {
          type: "test:pass",
          name: "a skipped process test",
          skip: "not on this system",
          round: [],
        },
      ],
    },
  });
});
