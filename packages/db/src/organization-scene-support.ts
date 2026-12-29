import { randomUUID } from "node:crypto";
import { only, present } from "@babojubot/contracts/testing";
import { planOrganizationCreation } from "@babojubot/core";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { expect } from "vitest";
import { insertOrganizationCreation } from "./organizations.ts";
import { claimNextRun, finishRun, type ClaimedRun } from "./runs.ts";
import type { OwnedTestDatabase } from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB에 질의하는 단계. */
    DATABASE_QUERY: Record<string, never>;
  }
}

/**
 * Lead 하나인 조직. 생성 깨우기는 첫 실행 시도가 받으므로, 그것을 `firstEnd`로 끝낸 뒤의 빈 대기열에서 시작한다.
 * `claim`은 시작될 실행 시도를 준다. 시작되지 않아야 하는 시험은 `claimNextRun`을 바로 부른다.
 */
export async function createdOrganization({
  db,
  owner,
  source,
  firstEnd,
  choice = { provider: "fake", model: null },
}: {
  db: OwnedTestDatabase["db"];
  owner: Pick<TieredOwner, "step">;
  source: Parameters<typeof planOrganizationCreation>[2];
  firstEnd: Parameters<typeof finishRun>[2];
  choice?: Parameters<typeof planOrganizationCreation>[0]["lead"];
}) {
  const creation = planOrganizationCreation(
    { name: "조직", goal: "목표", lead: choice },
    { files: [] },
    source
  );
  await owner.step("DATABASE_QUERY", () =>
    insertOrganizationCreation(db, creation)
  );
  const lead = only(creation.agents, "the Lead of the creation plan");
  const claim = async (tokenDigest = randomUUID()): Promise<ClaimedRun> =>
    present(
      await owner.step("DATABASE_QUERY", () =>
        claimNextRun(db, lead.id, { tokenDigest, source })
      ),
      "the next run of the scene's Lead"
    );
  const created = await claim();
  expect(created.wakeReasons.map((reason) => reason.kind)).toEqual([
    "organization_created",
  ]);
  expect(
    await owner.step("DATABASE_QUERY", () =>
      finishRun(db, created.run.id, firstEnd, source)
    )
  ).toMatchObject({ kind: "ok", value: "ended" });
  return {
    creation,
    lead,
    organizationId: lead.organizationId,
    defaultConversation: creation.defaultConversation,
    created,
    claim,
  };
}
