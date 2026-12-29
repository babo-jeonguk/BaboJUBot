import { randomUUID } from "node:crypto";
import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { createdOrganization } from "./organization-scene-support.ts";
import { listRuns } from "./run-views.ts";
import { acquireTestDatabase } from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB에 질의하는 단계. */
    DATABASE_QUERY: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

it("starts after the creation run has ended, and names the run that is missing when nothing wakes the Lead", async () => {
  const { db } = await acquireTestDatabase(owner);
  const scene = await createdOrganization({
    db,
    owner,
    source: { newId: randomUUID, now: () => new Date() },
    firstEnd: {
      stopReason: "completed",
      error: null,
      summary: "첫 끝",
      usage: null,
      nextSession: null,
    },
    choice: { provider: "chosen", model: "m1" },
  });
  const stored = await owner.step("DATABASE_QUERY", () =>
    listRuns(db, scene.organizationId)
  );
  expect(
    stored.map(({ id, agentId, status, summary, provider, model }) => ({
      id,
      agentId,
      status,
      summary,
      provider,
      model,
    }))
  ).toEqual([
    {
      id: scene.created.run.id,
      agentId: scene.lead.id,
      status: "completed",
      summary: "첫 끝",
      provider: "chosen",
      model: "m1",
    },
  ]);

  await expect(scene.claim()).rejects.toEqual(
    failureOf(TestEvidenceFailure, {
      detail: {
        code: "VALUE_MISSING",
        what: "the next run of the scene's Lead",
      },
    })
  );
});
