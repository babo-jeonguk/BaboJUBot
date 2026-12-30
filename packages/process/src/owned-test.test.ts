import {
  isBoolean,
  isListOf,
  isMaybe,
  isNumber,
  isObjectOf,
  isText,
} from "./json-read-support.ts";
import { run } from "node:test";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { failureOf } from "./failure-of-support.ts";
import { ownedTestOn } from "./owned-test-support.ts";
import { TestResourceMisuse } from "./resource-owner-failure-support.ts";
import { stagesOf } from "./stage-timeout-support.ts";
import { testFolders } from "./test-folders.ts";
import { missingOn, skipText, testSystem } from "./test-needs-support.ts";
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
const bodyAndCleanupFile = fileURLToPath(
  new URL("./owned-test-run/body-and-cleanup.check.ts", import.meta.url)
);
const suiteFile = fileURLToPath(
  new URL("./owned-test-run/suite-refusal.check.ts", import.meta.url)
);

// 다른 프로세스에서 건너온 실패의 원인: class는 `Error`로 바뀌고 자기 필드는 남는다. 묶인 실패는 안쪽 필드를 잃고 이름만 남는다.
const isCombined = isObjectOf({
  name: isText,
  errors: isListOf(isObjectOf({ name: isText })),
});
const isStaged = isObjectOf({
  name: isText,
  budget: isText,
  tier: isMaybe(isText),
  ms: isNumber,
  waiting: isListOf(isObjectOf({ code: isText })),
  inProgress: isListOf(
    isObjectOf({ kind: isText, stage: isMaybe(isText), cancelled: isBoolean })
  ),
});
const isCoded = isObjectOf({ name: isText, code: isMaybe(isText) });

/** 원인이 단계 진단을 담지 않으면 그 이름과 code만 남긴다(자식이 시험 전에 실패한 경우 등). */
const crossed = ({ cause }: { cause?: unknown }) => {
  if (isCombined(cause))
    return { name: cause.name, errors: cause.errors.map((each) => each.name) };
  if (isStaged(cause)) {
    const { name, budget, tier, ms } = cause;
    return { name, budget, tier, ms, stages: stagesOf(cause) };
  }
  return isCoded(cause) ? { name: cause.name, code: cause.code } : { cause };
};

/** 자식이 받는 환경: 바깥 환경에서 스위트 문맥 변수만 정한다(없으면 지운다). 물려받은 문맥으로 판정하지 않는다. */
const withSuite = (suite: string | undefined): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[suiteContextVariable];
  if (suite !== undefined) env[suiteContextVariable] = suite;
  return env;
};

type Result = {
  type: "test:fail" | "test:pass";
  name: string;
  skip?: string | boolean;
  cause?: unknown;
};

/**
 * 자식 node:test 실행 하나의 결과·출력·진단을 서로 따로 받은 차례대로 모은다. 진단에는 시험 id가 없고 결과와의 차례도
 * 문서가 정하지 않아 결과에 붙이지 않는다. 실행 전체의 요약 진단은 시험 파일 위치가 없어 뺀다.
 */
const childEvents = (file: string, env: NodeJS.ProcessEnv) =>
  owner.step(
    "NODE_CHILD_RUN",
    async (signal) => {
      const results: Result[] = [];
      const output: string[] = [];
      const diagnostics: unknown[] = [];
      const events = run({ files: [file], signal, env })
        .on("test:fail", ({ name, details }) =>
          results.push({
            type: "test:fail",
            name,
            cause: crossed(details.error),
          })
        )
        .on("test:pass", ({ name, skip }) =>
          results.push({
            type: "test:pass",
            name,
            ...(skip === undefined ? {} : { skip }),
          })
        )
        .on("test:stdout", ({ message }) => output.push(message))
        .on("test:diagnostic", ({ file: from, message }) => {
          if (from !== undefined) diagnostics.push(JSON.parse(message));
        });
      await finished(events.resume());
      return { results, output, diagnostics };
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
  const record = (waiting: { code: string; progress: string }[]) => ({
    tier: "quick",
    runnerMs: 455_000,
    budget: { ms: 60_000, stages: { waiting, inProgress: [] } },
    failures: [],
  });
  const inStage = [{ code: "NODE_NEVER_SIGNALLED", progress: "none" }];
  expect(events).toEqual({
    results: [
      {
        type: "test:fail",
        name: "stays outside any stage past its tier",
        cause: {
          ...passed,
          stages: { waiting: [], inProgress: [] },
        },
      },
      {
        type: "test:fail",
        name: "fails by itself after its tier",
        cause: { ...passed, stages: { waiting: [], inProgress: [] } },
      },
      {
        type: "test:fail",
        name: "waits in a stage past its tier",
        cause: { ...passed, stages: { waiting: inStage, inProgress: [] } },
      },
    ],
    output: ["released\n", "late: LateStageFailure\n"],
    diagnostics: [record([]), record([]), record(inStage)],
  });
});

it("keeps a body failure as it is, or before the cleanup failure that followed it, and records the cleanup failure of the round", async () => {
  const events = await childEvents(
    bodyAndCleanupFile,
    withSuite(
      JSON.stringify({
        name: "a quick suite",
        tier: "quick",
        owner: { test: true, suite: false },
      })
    )
  );
  expect(events).toEqual({
    results: [
      {
        type: "test:fail",
        name: "fails in its body and in its cleanup",
        cause: { name: "AggregateError", errors: ["TypeError", "RangeError"] },
      },
      {
        type: "test:fail",
        name: "fails only in its body",
        cause: { name: "Error", code: "BODY_FAILED" },
      },
    ],
    output: [],
    diagnostics: [
      {
        tier: "quick",
        runnerMs: nodeTestMs("quick"),
        failures: ["RangeError"],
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
    });
    const record = {
      tier: "process",
      runnerMs: nodeTestMs("process"),
      failures: [code],
    };
    return {
      results: [result("a process test"), result("a skipped process test")],
      output: [],
      diagnostics: [record, record],
    };
  };
  const system = testSystem();
  const contexts = {
    missing: undefined,
    unreadable: "{",
    empty: "",
    "not an object": "null",
    ownerless: suite("process", false),
    "below the file": suite("quick", true),
    declared: suite("process", true),
  };
  const seen: Record<string, Awaited<ReturnType<typeof childEvents>>> = {};
  for (const [context, value] of Object.entries(contexts))
    seen[context] = await childEvents(suiteFile, withSuite(value));
  expect(seen).toEqual({
    missing: refused("SUITE_UNDECLARED"),
    unreadable: refused("SUITE_UNREADABLE"),
    empty: refused("SUITE_UNREADABLE"),
    "not an object": refused("SUITE_UNREADABLE"),
    ownerless: refused("SUITE_OWNERLESS"),
    "below the file": refused("SUITE_TIER"),
    declared: {
      results: [
        { type: "test:pass", name: "a process test" },
        {
          type: "test:pass",
          name: "a skipped process test",
          skip: skipText({
            need: missingOn("windows-job", system)
              ? "windows-job"
              : "posix-tree-cleanup",
            system,
          }),
        },
      ],
      output: ["ran\n"],
      diagnostics: [],
    },
  });
});
