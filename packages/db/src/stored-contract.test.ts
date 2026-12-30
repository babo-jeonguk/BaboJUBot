import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { only, present } from "@babojubot/contracts/testing";
import { planOrganizationCreation } from "@babojubot/core";
import { watchDiagnostics } from "@babojubot/process/test-support";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { insertOrganizationCreation } from "./organizations.ts";
import { updateProviderLimit } from "./providers.ts";
import { findRunDetail } from "./run-views.ts";
import { claimNextRun } from "./runs.ts";
import { StoredContractError } from "./stored-contract.ts";
import { acquireTestDatabase, setStoredJson } from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB에 질의하는 단계. */
    DATABASE_QUERY: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
const query = <T>(work: () => Promise<T>) => owner.step("DATABASE_QUERY", work);

it("says which row is broken without anything that was stored, not even the names of its fields", async () => {
  const { db } = await acquireTestDatabase(owner);
  const source = { newId: randomUUID, now: () => new Date() };
  const creation = planOrganizationCreation(
    { name: "조직", goal: "목표", lead: { provider: "fake", model: null } },
    { files: [] },
    source
  );
  await query(() => updateProviderLimit(db, "fake", 0));
  await query(() => insertOrganizationCreation(db, creation));
  const lead = only(creation.agents, "the Lead of the creation plan");
  const claimed = await query(() =>
    claimNextRun(db, lead.id, { tokenDigest: randomUUID(), source })
  );
  const { id, organizationId } = present(claimed, "the creation run").run;
  const storedName = "stored-only-name";
  await query(() =>
    setStoredJson(
      db,
      { table: "runs", id, column: "usage" },
      { inputTokens: 1, outputTokens: 1, [storedName]: 1 }
    )
  );
  const watched = watchDiagnostics(owner, "error");

  const failed = await owner.rejection(
    owner.acquire(
      () => findRunDetail(db, organizationId, id),
      "ends by itself",
      "reading a run whose usage is broken"
    ),
    "DATABASE_QUERY"
  );
  const site = { table: "runs", id, reading: "usage" };
  expect(failed).toEqual(
    failureOf(StoredContractError, { code: "STORED_CONTRACT_BROKEN", site })
  );
  expect(inspect(failed, { depth: null, showHidden: true })).not.toContain(
    storedName
  );
  expect(
    watched.seen().map(({ event, fields }) => ({ event, fields }))
  ).toEqual([{ event: "db.stored-contract-broken", fields: site }]);
  expect(watched.text()).not.toContain(storedName);
});
