import type { RunResult, RuntimeAdapter } from "@babojubot/contracts";
import {
  TestResourceFailure,
  failureOf,
  testFolders,
} from "@babojubot/process/testing";
import {
  StageTimeout,
  manualClock,
  stageTierMs,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import { awaitedLater, neverAborted } from "@babojubot/process/test-cleanup";
import { expect, it } from "vitest";
import { fakeDeclarations } from "../testing.ts";
import {
  ProviderOwnershipFailure,
  providerOwnership,
  type CallLimits,
} from "./test-folders.ts";
import { request } from "./test-support.ts";
import { runEndMs } from "./end-limits-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 맡긴 제공자 호출의 끝 확인 시한이 걸리기까지. */
    PROVIDER_RUN_END_LIMIT: Record<string, never>;
    /** 시험 대상 회차를 닫은 뒤 그 회차의 획득이 끝나기까지. */
    PROVIDER_RUN_LATE_END: Record<string, never>;
  }
}

// 정리의 결과는 시험 대상 회차를 직접 닫아 받는다.
const owner = testFolders({ tier: "process" });

// 가짜 끼워 넣기는 곧 답하므로 본문의 단계 상한 하나를 준다.
const limits = {
  execute: runEndMs,
  checkReadiness: runEndMs,
  steer: stageTierMs.step,
} satisfies CallLimits;

const cancelled: RunResult = {
  stopReason: "cancelled",
  error: null,
  summary: null,
  usage: null,
  nextSession: null,
};

/** 멈춤 신호를 받으면 끝나는 실행, 또는 끝나지 않는 실행. 끝나지 않는 쪽은 시험이 끝을 따로 풀어 준다. */
function adapter({ endsOnStop }: { endsOnStop: boolean }) {
  const held = owner.gate();
  const execute: RuntimeAdapter["execute"] = (_request, { signal }) => {
    if (endsOnStop) signal.addEventListener("abort", () => held.open());
    return held.wait(neverAborted).then(() => cancelled);
  };
  return {
    adapter: { ...fakeDeclarations(), execute } satisfies RuntimeAdapter,
    letGo: () => held.open(),
  };
}

const runOptions = () => ({
  signal: new AbortController().signal,
  emit: async () => {},
});

it("stops a provider call left running and confirms its end before the round closes", async () => {
  const rounds = testedRoundsOn(owner, manualClock(), "process");
  const owned = providerOwnership(rounds.owner);
  const made = adapter({ endsOnStop: true });
  const run = owned
    .ownProvider(made, limits)
    .adapter.execute(request(), runOptions());
  expect(await rounds.settle()).toEqual([]);
  expect(
    await owner.wait(
      owner.observe(run, "the late end of the acquisition"),
      "PROVIDER_RUN_LATE_END"
    )
  ).toEqual(cancelled);
});

it("fails a provider call that does not end within its end limit after the stop", async () => {
  const clock = manualClock();
  const rounds = testedRoundsOn(owner, clock, "process");
  const owned = providerOwnership(rounds.owner);
  const made = adapter({ endsOnStop: false });
  const run = owned
    .ownProvider(made, limits)
    .adapter.execute(request(), runOptions());
  const settling = awaitedLater(rounds.settle());
  await owner.step("PROVIDER_RUN_END_LIMIT", () =>
    clock.whenScheduled(runEndMs)
  );
  clock.advance(runEndMs);
  expect(await settling).toEqual([
    failureOf(TestResourceFailure, {
      detail: {
        code: "END_UNCONFIRMED",
        what: "provider run",
        after: "cancel",
      },
      cause: failureOf(StageTimeout, {
        budget: "stage",
        stage: "ACQUISITION_END",
        ms: runEndMs,
      }),
    }),
  ]);
  made.letGo();
  expect(
    await owner.wait(
      owner.observe(run, "the late end of the acquisition"),
      "PROVIDER_RUN_LATE_END"
    )
  ).toEqual(cancelled);
});

it("fails the round when a run attempt it owns ends without confirming its programs ended", async () => {
  const rounds = testedRoundsOn(owner, manualClock(), "process");
  const owned = providerOwnership(rounds.owner);
  owned.ownRun(
    () => ({ end: () => {}, done: Promise.resolve({ broken: true }) }),
    runEndMs
  );
  expect(await rounds.settle()).toEqual([
    failureOf(ProviderOwnershipFailure, { detail: { code: "RUN_BROKEN" } }),
  ]);
});
