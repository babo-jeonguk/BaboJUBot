import { expectTypeOf, it } from "vitest";
import type { Release, StagedRelease } from "./acquire-types.ts";
import type { ResourceOwner } from "./resource-owner-support.ts";
import { manualClock } from "./test-support.ts";
import { tieredRoundsOn } from "./tiered-owner-support.ts";
import type { Deadline, StageDeadline } from "./within-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 형 시험의 단계 기한이 받는 단계. */
    TIERED_SHAPE_STEP: Record<string, never>;
  }
}

it("keeps the old and the tiered shapes apart in their types", async () => {
  const rounds = tieredRoundsOn(manualClock(), "quick");
  rounds.open();
  const oldRelease = async (_value: string, deadline: Deadline) =>
    deadline.within(Promise.resolve(), "a stage");
  const stagedRelease = async (_value: string, deadline: StageDeadline) =>
    deadline.within(Promise.resolve(), "TIERED_SHAPE_STEP");
  expectTypeOf(oldRelease).not.toExtend<StagedRelease<string>>();
  expectTypeOf(stagedRelease).not.toExtend<Release<string>>();
  expectTypeOf(rounds.owner).not.toExtend<Pick<ResourceOwner, "within">>();
  await rounds.finish("passed");
});
