import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { DrizzleQueryError, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { organizations } from "./schema.ts";
import { unusedDatabase } from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB에 질의하는 단계. */
    DATABASE_QUERY: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

it("names the use of a database that a test does not use, whichever way it is asked", async () => {
  const db = unusedDatabase();
  const { id } = organizations;
  const [transaction, ...queries] = await owner.step("DATABASE_QUERY", () =>
    Promise.allSettled([
      db.transaction(async () => "transaction"),
      db.select({ id }).from(organizations),
      db.delete(organizations),
      db.execute(sql`select 1`),
    ])
  );
  const refused = failureOf(TestEvidenceFailure, {
    detail: { code: "UNEXPECTED_CALL", what: "the database" },
  });
  expect(transaction).toEqual({ status: "rejected", reason: refused });
  expect(
    queries.map((end) =>
      end.status === "rejected" && end.reason instanceof DrizzleQueryError
        ? end.reason.cause
        : end
    )
  ).toEqual([refused, refused, refused]);
});
